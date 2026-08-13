import { describe, expect, it, vi } from "vitest";

import { GARMIN_ENDPOINTS, GarminConnectClient } from "../src/garmin-client";
import { streamedBody } from "./helpers/streamed-body";

function html(value: string, init: ResponseInit = {}): Response {
  return new Response(value, {
    status: 200,
    ...init,
    headers: { "content-type": "text/html", ...init.headers },
  });
}

function sequence(responses: Response[]): typeof fetch {
  return vi.fn(async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected upstream request");
    return response;
  }) as unknown as typeof fetch;
}

const signinPage = html('<input name="_csrf" value="signin-csrf">');
const embedPage = html("embed", { headers: { "set-cookie": "GARMIN-SSO=jar-secret; Secure" } });

describe("Garmin protocol client safe failures", () => {
  it.each([
    [html("<title>Invalid credentials</title>"), "authentication_failed"],
    [html('<title>Account locked</title><script>var status="locked"</script>'), "account_locked"],
    [html("<title>Update Phone Number</title>"), "phone_update_required"],
    [html("<title>Something changed</title>"), "malformed_response"],
  ])("maps sign-in responses without exposing their bodies", async (loginResponse, code) => {
    const client = new GarminConnectClient({
      fetcher: sequence([embedPage.clone(), signinPage.clone(), loginResponse]),
    });
    const error = await client
      .beginLogin("person@example.com", "password-canary", "state")
      .catch((caught) => caught);
    expect(error).toMatchObject({ code });
    expect(String(error)).not.toContain("person@example.com");
    expect(String(error)).not.toContain("password-canary");
    expect(String(error)).not.toContain("Something changed");
  });

  it("maps Garmin 429/Cloudflare-limit responses to a bounded retry-safe error", async () => {
    const client = new GarminConnectClient({
      fetcher: sequence([new Response("cloudflare-1015-canary", { status: 429 })]),
    });
    const error = await client
      .beginLogin("person@example.com", "password-canary", "state")
      .catch((caught) => caught);
    expect(error).toMatchObject({
      code: "rate_limited",
      diagnosticCode: "GS-U-429",
      rateLimitSource: "upstream",
    });
    expect(String(error)).not.toContain("cloudflare-1015-canary");
  });

  it("distinguishes an SSO POST 403 from rejected credentials without exposing content", async () => {
    const client = new GarminConnectClient({
      fetcher: sequence([
        embedPage.clone(),
        signinPage.clone(),
        new Response("cloudflare-challenge-canary", { status: 403 }),
      ]),
    });
    const error = await client
      .beginLogin("person@example.com", "password-canary", "state")
      .catch((caught) => caught);
    expect(error).toMatchObject({
      code: "authentication_failed",
      diagnosticCode: "GS-S3-403",
    });
    expect(String(error)).not.toContain("cloudflare-challenge-canary");
  });

  it("stops and cancels oversized chunked Garmin protocol responses", async () => {
    const cancel = vi.fn();
    const oversized = new Response(
      streamedBody(
        [new Uint8Array(512 * 1_024), new Uint8Array(1), new Uint8Array(10_000)],
        cancel,
      ),
    );
    const client = new GarminConnectClient({ fetcher: sequence([oversized]) });

    await expect(
      client.beginLogin("person@example.com", "password-canary", "state"),
    ).rejects.toMatchObject({ code: "malformed_response" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("aborts an upstream request at the configured timeout", async () => {
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    ) as unknown as typeof fetch;
    const client = new GarminConnectClient({ fetcher, timeoutMs: 1 });
    await expect(
      client.beginLogin("person@example.com", "password", "state"),
    ).rejects.toMatchObject({
      code: "timeout",
    });
  });

  it("restricts authenticated GETs to Garmin's HTTPS API origin", async () => {
    const client = new GarminConnectClient({ fetcher: vi.fn() as unknown as typeof fetch });
    const record = {
      schema: 1 as const,
      owner: "owner" as const,
      createdAt: 1,
      updatedAt: 1,
      oauth1: { oauthToken: "one", oauthTokenSecret: "secret" },
      oauth2: {
        accessToken: "two",
        refreshToken: "refresh",
        tokenType: "Bearer" as const,
        scope: "all",
        expiresAt: Date.now() + 60_000,
        refreshExpiresAt: Date.now() + 120_000,
      },
    };
    await expect(
      client.authenticatedGet(record, "https://evil.example/data"),
    ).rejects.toMatchObject({
      code: "upstream_unavailable",
    });
    expect(GARMIN_ENDPOINTS.oauthPreauthorized).toContain("/oauth-service/oauth/preauthorized");
  });
});
