import { describe, expect, it, vi } from "vitest";

import { GarminConnectClient } from "../src/garmin-client";
import { garminAuthenticatedGet } from "../src/garmin-session";
import { loadGarminTokens, saveGarminTokens, type GarminTokenRecord } from "../src/garmin-storage";
import { MemoryKv } from "./helpers/memory-kv";

const KEY = "v1:ERERERERERERERERERERERERERERERERERERERERERE";

function tokens(accessToken: string, expiresAt = Date.now() + 60_000): GarminTokenRecord {
  const now = Date.now();
  return {
    schema: 1,
    owner: "owner",
    createdAt: now,
    updatedAt: now,
    oauth1: { oauthToken: "oauth-one", oauthTokenSecret: "oauth-secret" },
    oauth2: {
      accessToken,
      refreshToken: "refresh",
      tokenType: "Bearer",
      scope: "connect:all",
      expiresAt,
      refreshExpiresAt: now + 120_000,
    },
  };
}

function diAccessToken(expiresAt: number): string {
  return [
    btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replaceAll("=", ""),
    btoa(
      JSON.stringify({
        client_id: "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
        exp: Math.floor(expiresAt / 1_000),
      }),
    ).replaceAll("=", ""),
    "signature",
  ].join(".");
}

function diTokens(accessToken: string, expiresAt: number): GarminTokenRecord {
  const record = tokens(accessToken, expiresAt);
  delete record.oauth1;
  record.diClientId = "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2";
  return record;
}

describe("verified Garmin session facade", () => {
  it("refreshes once after a 401 and atomically persists the replacement pair", async () => {
    const memory = new MemoryKv();
    const namespace = memory.namespace();
    await saveGarminTokens(namespace, KEY, tokens("old-access"));
    const client = new GarminConnectClient({ fetcher: vi.fn() as unknown as typeof fetch });
    const refreshed = tokens("new-access");
    refreshed.updatedAt += 1;
    const get = vi
      .spyOn(client, "authenticatedGet")
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const refresh = vi.spyOn(client, "refresh").mockResolvedValue(refreshed);

    const response = await garminAuthenticatedGet(
      { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
      "/userprofile-service/socialProfile",
      client,
    );
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(memory.puts).toBe(2);
    await expect(loadGarminTokens(namespace, KEY)).resolves.toEqual(refreshed);
  });

  it("does not loop when the retried request is still unauthorized", async () => {
    const memory = new MemoryKv();
    const namespace = memory.namespace();
    await saveGarminTokens(namespace, KEY, tokens("old-access"));
    const client = new GarminConnectClient({ fetcher: vi.fn() as unknown as typeof fetch });
    vi.spyOn(client, "authenticatedGet").mockResolvedValue(new Response(null, { status: 401 }));
    vi.spyOn(client, "refresh").mockResolvedValue(tokens("new-access"));
    await expect(
      garminAuthenticatedGet(
        { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
        "/userprofile-service/socialProfile",
        client,
      ),
    ).rejects.toMatchObject({ code: "reauth_required" });
    expect(client.authenticatedGet).toHaveBeenCalledTimes(2);
    expect(client.refresh).toHaveBeenCalledTimes(1);
  });

  it("uses only one pre-expiry refresh and does not refresh again after a 401", async () => {
    const memory = new MemoryKv();
    const namespace = memory.namespace();
    await saveGarminTokens(namespace, KEY, tokens("expired-access", Date.now() - 1));
    const client = new GarminConnectClient({ fetcher: vi.fn() as unknown as typeof fetch });
    vi.spyOn(client, "authenticatedGet").mockResolvedValue(new Response(null, { status: 401 }));
    vi.spyOn(client, "refresh").mockResolvedValue(tokens("new-access"));
    await expect(
      garminAuthenticatedGet(
        { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
        "/userprofile-service/socialProfile",
        client,
      ),
    ).rejects.toMatchObject({ code: "reauth_required" });
    expect(client.authenticatedGet).toHaveBeenCalledTimes(1);
    expect(client.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps an OAuth1-linked record usable after the OAuth2 refresh-token metadata expires", async () => {
    const memory = new MemoryKv();
    const namespace = memory.namespace();
    const record = tokens("access");
    record.oauth2.refreshExpiresAt = Date.now() - 1;
    await saveGarminTokens(namespace, KEY, record);
    const client = new GarminConnectClient({ fetcher: vi.fn() as unknown as typeof fetch });
    await expect(
      garminAuthenticatedGet(
        { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
        "/userprofile-service/socialProfile",
        client,
      ),
    ).rejects.toMatchObject({ code: "upstream_unavailable" });
  });

  it.each([
    [new Response(null, { status: 404 }), { code: "not_found" }],
    [
      new Response(null, { status: 429, headers: { "retry-after": "90" } }),
      { code: "rate_limited", retryAfterSeconds: 90 },
    ],
    [new Response(null, { status: 502 }), { code: "upstream_unavailable" }],
  ])("maps safe actionable upstream API statuses", async (upstream, expected) => {
    const memory = new MemoryKv();
    const namespace = memory.namespace();
    await saveGarminTokens(namespace, KEY, tokens("access"));
    const client = new GarminConnectClient({ fetcher: vi.fn() as unknown as typeof fetch });
    vi.spyOn(client, "authenticatedGet").mockResolvedValue(upstream);
    await expect(
      garminAuthenticatedGet(
        { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
        "/activity-service/activity/42",
        client,
      ),
    ).rejects.toMatchObject(expected);
  });

  it("runs the real signed refresh, verifies it, then atomically stores it", async () => {
    const memory = new MemoryKv();
    const namespace = memory.namespace();
    await saveGarminTokens(namespace, KEY, tokens("expired-access", Date.now() - 1));
    const responses = [
      Response.json({ consumer_key: "consumer-key", consumer_secret: "consumer-secret" }),
      Response.json({
        scope: "connect:all",
        jti: "jti",
        token_type: "Bearer",
        access_token: "real-refreshed-access",
        refresh_token: "real-refreshed-refresh",
        expires_in: 3600,
        refresh_token_expires_in: 7200,
      }),
      Response.json({ displayName: "owner" }),
      Response.json({ value: "api-result" }),
    ];
    const calls: Array<[RequestInfo | URL, RequestInit | undefined]> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push([input, init]);
      const response = responses.shift();
      if (!response) throw new Error("Unexpected request");
      return response;
    }) as unknown as typeof fetch;
    const response = await garminAuthenticatedGet(
      { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
      "/userprofile-service/socialProfile",
      new GarminConnectClient({ fetcher }),
    );
    await expect(response.json()).resolves.toEqual({ value: "api-result" });
    expect(String(calls[1]?.[0])).toContain("/oauth-service/oauth/exchange/user/2.0");
    expect(String(calls[1]?.[1]?.body)).not.toContain("audience=");
    expect(new Headers(calls[1]?.[1]?.headers).get("authorization")).toMatch(
      /^OAuth .*oauth_signature=.*oauth_token=/,
    );
    expect(String(calls[2]?.[0])).toContain("/userprofile-service/socialProfile");
    expect(memory.puts).toBe(2);
    await expect(loadGarminTokens(namespace, KEY)).resolves.toMatchObject({
      oauth2: { accessToken: "real-refreshed-access", refreshToken: "real-refreshed-refresh" },
    });
  });

  it("refreshes DI tokens directly without the retired OAuth1 consumer exchange", async () => {
    const memory = new MemoryKv();
    const namespace = memory.namespace();
    await saveGarminTokens(
      namespace,
      KEY,
      diTokens(diAccessToken(Date.now() - 60_000), Date.now() - 60_000),
    );
    const refreshedAccess = diAccessToken(Date.now() + 60 * 60_000);
    const responses = [
      Response.json({
        access_token: refreshedAccess,
        refresh_token: "replacement-di-refresh",
        token_type: "Bearer",
        expires_in: 3600,
      }),
      Response.json({ displayName: "owner" }),
      Response.json({ value: "api-result" }),
    ];
    const calls: Array<[RequestInfo | URL, RequestInit | undefined]> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push([input, init]);
      const response = responses.shift();
      if (!response) throw new Error("Unexpected request");
      return response;
    }) as unknown as typeof fetch;

    const response = await garminAuthenticatedGet(
      { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
      "/userprofile-service/socialProfile",
      new GarminConnectClient({ fetcher }),
    );

    await expect(response.json()).resolves.toEqual({ value: "api-result" });
    expect(String(calls[0]?.[0])).toBe("https://diauth.garmin.com/di-oauth2-service/oauth/token");
    const refreshBody = new URLSearchParams(String(calls[0]?.[1]?.body));
    expect(refreshBody.get("grant_type")).toBe("refresh_token");
    expect(refreshBody.get("refresh_token")).toBe("refresh");
    expect(calls.some(([input]) => String(input).includes("oauth_consumer.json"))).toBe(false);
    expect(new Headers(calls[1]?.[1]?.headers).get("x-garmin-client-platform")).toBe("Android");
    await expect(loadGarminTokens(namespace, KEY)).resolves.toMatchObject({
      diClientId: "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
      oauth2: { accessToken: refreshedAccess, refreshToken: "replacement-di-refresh" },
    });
  });

  it("does not overwrite the stored pair when real refresh verification fails", async () => {
    const memory = new MemoryKv();
    const namespace = memory.namespace();
    await saveGarminTokens(namespace, KEY, tokens("old-access", Date.now() - 1));
    const original = memory.values.get("garmin:owner:tokens");
    const responses = [
      Response.json({ consumer_key: "consumer-key", consumer_secret: "consumer-secret" }),
      Response.json({
        scope: "connect:all",
        jti: "jti",
        token_type: "Bearer",
        access_token: "unverified-access",
        refresh_token: "unverified-refresh",
        expires_in: 3600,
        refresh_token_expires_in: 7200,
      }),
      new Response(null, { status: 401 }),
    ];
    const fetcher = vi.fn(
      async () => responses.shift() ?? Response.error(),
    ) as unknown as typeof fetch;
    await expect(
      garminAuthenticatedGet(
        { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
        "/userprofile-service/socialProfile",
        new GarminConnectClient({ fetcher }),
      ),
    ).rejects.toMatchObject({ code: "authentication_failed" });
    expect(memory.puts).toBe(1);
    expect(memory.values.get("garmin:owner:tokens")).toBe(original);
  });
});
