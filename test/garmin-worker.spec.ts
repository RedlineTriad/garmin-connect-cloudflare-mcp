import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GarminConnectClient } from "../src/garmin-client";
import { handleGarminRoutes, type GarminRouteEnv } from "../src/garmin-routes";
import { GARMIN_STORAGE_KEYS } from "../src/garmin-storage";

const BASE_URL = "https://example.com";
const OWNER_PASSWORD = "test-owner-password";
const EMAIL = "owner@example.com";
const GARMIN_PASSWORD = "garmin-password-canary";
const MFA_CODE = "654321";
const ENCRYPTION_KEY = "v1:ERERERERERERERERERERERERERERERERERERERERERE";

function routeEnv(): GarminRouteEnv {
  return {
    OWNER_PASSWORD,
    GARMIN_TOKEN_ENCRYPTION_KEY: ENCRYPTION_KEY,
    GARMIN_KV: env.GARMIN_KV,
    GARMIN_MFA_COORDINATOR: env.GARMIN_MFA_COORDINATOR,
  };
}

function cookie(response: Response, name: string): string {
  const match = response.headers.get("set-cookie")?.match(new RegExp(`${name}=([^;,]+)`));
  if (!match?.[1]) throw new Error(`Response did not set ${name}`);
  return `${name}=${match[1]}`;
}

function hidden(html: string, name: string): string {
  const match = html.match(new RegExp(`name="${name}" value="([^"]+)"`));
  if (!match?.[1]) throw new Error(`Page did not contain hidden field ${name}`);
  return match[1];
}

async function ownerSession(): Promise<string> {
  const page = await exports.default.fetch(`${BASE_URL}/garmin`);
  const html = await page.text();
  const response = await exports.default.fetch(
    new Request(`${BASE_URL}/garmin`, {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie: cookie(page, "garmin_login_csrf"),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        action: "owner-login",
        csrf: hidden(html, "csrf"),
        password: OWNER_PASSWORD,
      }),
    }),
  );
  expect(response.status).toBe(303);
  return cookie(response, "garmin_owner_session");
}

async function statusForm(session: string): Promise<{ csrf: string; html: string }> {
  const response = await exports.default.fetch(
    new Request(`${BASE_URL}/garmin`, { headers: { cookie: session } }),
  );
  const html = await response.text();
  return { csrf: hidden(html, "csrf"), html };
}

function upstreamHtml(body: string, setCookie?: string): Response {
  const headers = new Headers({ "content-type": "text/html" });
  if (setCookie) headers.append("set-cookie", setCookie);
  return new Response(body, { headers });
}

function tokenExchangeResponses(loginHtml: string): Response[] {
  return [
    upstreamHtml("embed", "GARMIN-SSO=initial-cookie-secret; Secure"),
    upstreamHtml(
      '<input name="_csrf" value="garmin-signin-csrf">',
      "SESSION=session-cookie-secret; Secure",
    ),
    upstreamHtml(loginHtml, "MFA=mfa-cookie-secret; Secure"),
    Response.json({ consumer_key: "consumer-key", consumer_secret: "consumer-secret-canary" }),
    new Response("oauth_token=oauth-one-canary&oauth_token_secret=oauth-one-secret-canary"),
    Response.json({
      scope: "connect:all",
      jti: "jti",
      token_type: "Bearer",
      access_token: "access-token-canary",
      refresh_token: "refresh-token-canary",
      expires_in: 3600,
      refresh_token_expires_in: 7_776_000,
    }),
    Response.json({ displayName: "owner" }),
  ];
}

function mockUpstream(responses: Response[]): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error(`Unexpected request to ${String(input)}`);
    return response;
  });
}

async function submitLink(
  session: string,
  csrf: string,
  client?: GarminConnectClient,
): Promise<Response> {
  const request = new Request(`${BASE_URL}/garmin`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      action: "link",
      csrf,
      email: EMAIL,
      password: GARMIN_PASSWORD,
    }),
  });
  return client ? handleGarminRoutes(request, routeEnv(), client) : exports.default.fetch(request);
}

describe("owner Garmin linking surface", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(Object.values(GARMIN_STORAGE_KEYS).map((key) => env.GARMIN_KV.delete(key)));
  });

  it("requires the existing owner session and CSRF and sends security headers", async () => {
    const page = await exports.default.fetch(`${BASE_URL}/garmin`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Owner sign in");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-frame-options")).toBe("DENY");

    const upstream = vi.spyOn(globalThis, "fetch");
    const unauthenticated = await exports.default.fetch(
      new Request(`${BASE_URL}/garmin`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "unlink", csrf: "invalid" }),
      }),
    );
    expect(unauthenticated.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();

    const session = await ownerSession();
    const badCsrf = await exports.default.fetch(
      new Request(`${BASE_URL}/garmin`, {
        method: "POST",
        headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          action: "link",
          csrf: "invalid",
          email: EMAIL,
          password: GARMIN_PASSWORD,
        }),
      }),
    );
    expect(badCsrf.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("links and verifies a non-MFA account without durable plaintext secrets", async () => {
    const session = await ownerSession();
    const { csrf } = await statusForm(session);
    const fetchMock = mockUpstream(
      tokenExchangeResponses(
        '<title>Success</title><a href="/sso/embed?ticket=ST-ticket-canary"></a>',
      ),
    );
    const client = new GarminConnectClient({
      fetcher: fetchMock as unknown as typeof fetch,
      now: () => 1_700_000_000_000,
      nonce: () => "fixed-nonce",
    });

    const response = await submitLink(session, csrf, client);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/garmin");
    expect(fetchMock).toHaveBeenCalledTimes(7);
    const signinBody = String(fetchMock.mock.calls[2]?.[1]?.body);
    expect(signinBody).toContain(`username=${encodeURIComponent(EMAIL)}`);
    expect(signinBody).toContain(`password=${encodeURIComponent(GARMIN_PASSWORD)}`);
    const preauthorized = new URL(String(fetchMock.mock.calls[4]?.[0]));
    expect(preauthorized.searchParams.get("ticket")).toBe("ST-ticket-canary");
    expect(preauthorized.searchParams.get("login-url")).toBe(
      "https://mobile.integration.garmin.com/gcm/android",
    );
    expect(preauthorized.searchParams.get("accepts-mfa-tokens")).toBe("true");
    expect(new Headers(fetchMock.mock.calls[4]?.[1]?.headers).get("authorization")).toBe(
      'OAuth oauth_consumer_key="consumer-key", oauth_nonce="fixed-nonce", oauth_signature="Xig3zwTEoroVRMPO8qjY6uJJGO0%3D", oauth_signature_method="HMAC-SHA1", oauth_timestamp="1700000000", oauth_version="1.0"',
    );
    expect(String(fetchMock.mock.calls[5]?.[1]?.body)).toContain(
      "audience=GARMIN_CONNECT_MOBILE_ANDROID_DI",
    );
    expect(new Headers(fetchMock.mock.calls[5]?.[1]?.headers).get("authorization")).toBe(
      'OAuth oauth_consumer_key="consumer-key", oauth_nonce="fixed-nonce", oauth_signature="hngmqciC0bxD5EQoqcmLE%2F3uhNQ%3D", oauth_signature_method="HMAC-SHA1", oauth_timestamp="1700000000", oauth_token="oauth-one-canary", oauth_version="1.0"',
    );

    const raw = (await env.GARMIN_KV.get(GARMIN_STORAGE_KEYS.tokens)) ?? "";
    for (const secret of [
      EMAIL,
      GARMIN_PASSWORD,
      "ST-ticket-canary",
      "consumer-secret-canary",
      "oauth-one-canary",
      "oauth-one-secret-canary",
      "access-token-canary",
      "refresh-token-canary",
    ]) {
      expect(raw).not.toContain(secret);
    }
    const linked = await exports.default.fetch(
      new Request(`${BASE_URL}/garmin`, { headers: { cookie: session } }),
    );
    expect(await linked.text()).toContain("Tokens were verified with Garmin");
  });

  it("continues MFA once without storing the password, email, or MFA code", async () => {
    const session = await ownerSession();
    const { csrf } = await statusForm(session);
    const firstResponses = tokenExchangeResponses(
      '<title>Enter MFA code</title><input name="_csrf" value="garmin-mfa-csrf"><script>var mfaMethod="email"; var customerGuid="customer-guid"; var locale="en-US"; var clientId="GarminConnect"; var codeSentTo="";</script>',
    );
    firstResponses.splice(3);
    firstResponses.push(Response.json({ sent: true }));
    const firstClient = new GarminConnectClient({
      fetcher: mockUpstream(firstResponses) as unknown as typeof fetch,
    });

    const challenge = await submitLink(session, csrf, firstClient);
    expect(challenge.status).toBe(200);
    const challengeHtml = await challenge.text();
    const state = hidden(challengeHtml, "state");
    const mfaCsrf = hidden(challengeHtml, "csrf");
    const rawContinuation = (await env.GARMIN_KV.get(GARMIN_STORAGE_KEYS.mfa)) ?? "";
    for (const secret of [EMAIL, GARMIN_PASSWORD, "garmin-mfa-csrf", "session-cookie-secret"]) {
      expect(rawContinuation).not.toContain(secret);
    }

    const completionResponses = tokenExchangeResponses("");
    completionResponses.splice(
      0,
      3,
      upstreamHtml('<title>Success</title><a href="/sso/embed?ticket=ST-mfa-ticket"></a>'),
    );
    const completionClient = new GarminConnectClient({
      fetcher: mockUpstream(completionResponses) as unknown as typeof fetch,
    });
    const complete = await handleGarminRoutes(
      new Request(`${BASE_URL}/garmin`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "mfa", csrf: mfaCsrf, state, code: MFA_CODE }),
      }),
      routeEnv(),
      completionClient,
    );
    expect(complete.status).toBe(303);
    expect(await env.GARMIN_KV.get(GARMIN_STORAGE_KEYS.mfa)).toBeNull();
    const rawTokens = (await env.GARMIN_KV.get(GARMIN_STORAGE_KEYS.tokens)) ?? "";
    expect(rawTokens).not.toContain(MFA_CODE);

    const replay = await handleGarminRoutes(
      new Request(`${BASE_URL}/garmin`, {
        method: "POST",
        headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "mfa", csrf: mfaCsrf, state, code: MFA_CODE }),
      }),
      routeEnv(),
      completionClient,
    );
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("could not verify");
  });

  it("allows only one concurrent MFA submission to reach Garmin", async () => {
    const session = await ownerSession();
    const { csrf } = await statusForm(session);
    const challengeResponses = tokenExchangeResponses(
      '<title>Enter MFA code</title><input name="_csrf" value="mfa-csrf"><script>var mfaMethod="totp";</script>',
    );
    challengeResponses.splice(3);
    const challenge = await submitLink(
      session,
      csrf,
      new GarminConnectClient({
        fetcher: mockUpstream(challengeResponses) as unknown as typeof fetch,
      }),
    );
    const challengeHtml = await challenge.text();
    const state = hidden(challengeHtml, "state");
    const ownerCsrf = hidden(challengeHtml, "csrf");
    const completionClient = new GarminConnectClient({
      fetcher: vi.fn() as unknown as typeof fetch,
    });
    const now = Date.now();
    const completeMfa = vi.spyOn(completionClient, "completeMfa").mockResolvedValue({
      schema: 1,
      owner: "owner",
      createdAt: now,
      updatedAt: now,
      oauth1: { oauthToken: "one", oauthTokenSecret: "secret" },
      oauth2: {
        accessToken: "access",
        refreshToken: "refresh",
        tokenType: "Bearer",
        scope: "connect:all",
        expiresAt: now + 60_000,
        refreshExpiresAt: now + 120_000,
      },
    });
    const submit = () =>
      handleGarminRoutes(
        new Request(`${BASE_URL}/garmin`, {
          method: "POST",
          headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ action: "mfa", csrf: ownerCsrf, state, code: MFA_CODE }),
        }),
        routeEnv(),
        completionClient,
      );
    const responses = await Promise.all([submit(), submit()]);
    expect(responses.filter((response) => response.status === 303)).toHaveLength(1);
    expect(completeMfa).toHaveBeenCalledTimes(1);
  });

  it("uses generic bad-credential and rate-limit errors without logging credentials", async () => {
    const session = await ownerSession();
    const { csrf } = await statusForm(session);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const badClient = new GarminConnectClient({
      fetcher: mockUpstream([
        upstreamHtml("embed"),
        upstreamHtml('<input name="_csrf" value="csrf">'),
        upstreamHtml("<title>Invalid credentials</title><p>upstream-body-canary</p>"),
      ]) as unknown as typeof fetch,
    });
    const bad = await submitLink(session, csrf, badClient);
    const badHtml = await bad.text();
    expect(bad.status).toBe(400);
    expect(badHtml).toContain("Garmin sign-in was not accepted");
    expect(badHtml).toContain("Reference GS-S3-I");
    expect(badHtml).not.toContain("upstream-body-canary");
    expect(badHtml).not.toContain(GARMIN_PASSWORD);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledWith(
      "[DEBUG-garmin-signin] code=GS-S3-I class=authentication_failed",
    );

    await env.GARMIN_KV.delete(GARMIN_STORAGE_KEYS.rateLimit);
    const limitedClient = new GarminConnectClient({
      fetcher: mockUpstream([
        new Response("cloudflare-canary", { status: 429, headers: { "retry-after": "60" } }),
      ]) as unknown as typeof fetch,
    });
    const limited = await submitLink(session, csrf, limitedClient);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await limited.text()).not.toContain("cloudflare-canary");
  });

  it("preserves accumulated backoff after a bad MFA attempt", async () => {
    const session = await ownerSession();
    const { csrf } = await statusForm(session);
    const challengeResponses = tokenExchangeResponses(
      '<title>Enter MFA code</title><input name="_csrf" value="mfa-csrf"><script>var mfaMethod="totp";</script>',
    );
    challengeResponses.splice(3);
    const challenge = await submitLink(
      session,
      csrf,
      new GarminConnectClient({
        fetcher: mockUpstream(challengeResponses) as unknown as typeof fetch,
      }),
    );
    const challengeHtml = await challenge.text();
    const state = hidden(challengeHtml, "state");
    const ownerCsrf = hidden(challengeHtml, "csrf");
    const badMfaClient = new GarminConnectClient({
      fetcher: mockUpstream([
        upstreamHtml("<title>Incorrect code</title>"),
      ]) as unknown as typeof fetch,
    });
    const badMfa = await handleGarminRoutes(
      new Request(`${BASE_URL}/garmin`, {
        method: "POST",
        headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "mfa", csrf: ownerCsrf, state, code: "111111" }),
      }),
      routeEnv(),
      badMfaClient,
    );
    expect(badMfa.status).toBe(400);

    const retried = await submitLink(session, ownerCsrf, badMfaClient);
    expect(retried.status).toBe(429);
    expect(await retried.text()).toContain("temporarily limited");
    expect(badMfaClient.fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not extend an active local cooldown when a submission is rejected locally", async () => {
    const now = Date.now();
    const state = {
      schema: 1,
      owner: "owner",
      failures: 2,
      windowStartedAt: now - 60_000,
      blockedUntil: now + 60_000,
    };
    await env.GARMIN_KV.put(GARMIN_STORAGE_KEYS.rateLimit, JSON.stringify(state));
    const session = await ownerSession();
    const { csrf } = await statusForm(session);
    const client = new GarminConnectClient({ fetcher: vi.fn() as unknown as typeof fetch });

    const rejected = await submitLink(session, csrf, client);

    expect(rejected.status).toBe(429);
    expect(await rejected.text()).toContain("Reference GS-L");
    expect(await env.GARMIN_KV.get(GARMIN_STORAGE_KEYS.rateLimit, "json")).toEqual(state);
    expect(client.fetcher).not.toHaveBeenCalled();
  });

  it("unlinks all Garmin token, continuation, and rate-limit state", async () => {
    const session = await ownerSession();
    const { csrf } = await statusForm(session);
    await Promise.all(
      Object.values(GARMIN_STORAGE_KEYS).map((key) => env.GARMIN_KV.put(key, "placeholder")),
    );
    const response = await exports.default.fetch(
      new Request(`${BASE_URL}/garmin`, {
        method: "POST",
        redirect: "manual",
        headers: { cookie: session, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "unlink", csrf }),
      }),
    );
    expect(response.status).toBe(303);
    await expect(
      Promise.all(Object.values(GARMIN_STORAGE_KEYS).map((key) => env.GARMIN_KV.get(key))),
    ).resolves.toEqual([null, null, null]);
  });
});
