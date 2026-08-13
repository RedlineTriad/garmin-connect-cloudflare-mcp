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
  it("exchanges a widget service ticket through DI OAuth instead of retired OAuth1", async () => {
    const accessToken = [
      btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replaceAll("=", ""),
      btoa(
        JSON.stringify({
          client_id: "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
          exp: 2_000_000_000,
        }),
      ).replaceAll("=", ""),
      "signature",
    ].join(".");
    const calls: Array<[RequestInfo | URL, RequestInit | undefined]> = [];
    const responses = [
      embedPage.clone(),
      signinPage.clone(),
      html('<title>Success</title><a href="/sso/embed?ticket=ST-current-flow"></a>'),
      Response.json({
        access_token: accessToken,
        refresh_token: "di-refresh-token",
        token_type: "Bearer",
        expires_in: 3600,
      }),
      Response.json({ displayName: "owner" }),
    ];
    const client = new GarminConnectClient({
      fetcher: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push([input, init]);
        const response = responses.shift();
        if (!response) throw new Error("Unexpected request");
        return response;
      }) as unknown as typeof fetch,
      now: () => 1_700_000_000_000,
    });

    await expect(
      client.beginLogin("person@example.com", "password-canary", "state"),
    ).resolves.toMatchObject({
      kind: "linked",
      tokens: {
        diClientId: "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
        oauth2: { accessToken, refreshToken: "di-refresh-token" },
      },
    });
    expect(String(calls[3]?.[0])).toBe("https://diauth.garmin.com/di-oauth2-service/oauth/token");
    const body = new URLSearchParams(String(calls[3]?.[1]?.body));
    expect(body.get("service_ticket")).toBe("ST-current-flow");
    expect(body.get("service_url")).toBe("https://sso.garmin.com/sso/embed");
    expect(body.get("grant_type")).toBe(
      "https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket",
    );
    expect(
      calls.some(([input]) => String(input).includes("/oauth-service/oauth/preauthorized")),
    ).toBe(false);
  });

  it.each([
    [html("<title>Invalid credentials</title>"), "authentication_failed"],
    [html('<title>Account locked</title><script>var status="locked"</script>'), "account_locked"],
    [html("<title>Update Phone Number</title>"), "phone_update_required"],
    [html("<title>Unable to sign in</title>"), "account_action_required"],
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
      rateLimitSource: "upstream",
    });
    expect(String(error)).not.toContain("cloudflare-1015-canary");
  });

  it("maps DI contract rejection separately from credentials and transient timeouts", async () => {
    const signinSuccess = html(
      '<title>Success</title><a href="/sso/embed?ticket=ST-current-flow"></a>',
    );
    const rejected = new GarminConnectClient({
      fetcher: sequence([
        embedPage.clone(),
        signinPage.clone(),
        signinSuccess.clone(),
        ...Array.from({ length: 4 }, () => new Response(null, { status: 400 })),
      ]),
    });
    await expect(
      rejected.beginLogin("person@example.com", "password-canary", "state"),
    ).rejects.toMatchObject({ code: "protocol_changed" });

    const timedOut = new GarminConnectClient({
      fetcher: sequence([
        embedPage.clone(),
        signinPage.clone(),
        signinSuccess.clone(),
        new Response(null, { status: 408 }),
      ]),
    });
    await expect(
      timedOut.beginLogin("person@example.com", "password-canary", "state"),
    ).rejects.toMatchObject({ code: "timeout" });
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
      code: "challenge_required",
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
    expect(GARMIN_ENDPOINTS.diToken).toContain("/di-oauth2-service/oauth/token");
  });
});
