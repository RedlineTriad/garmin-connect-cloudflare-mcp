import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { FORM_LIMIT_BYTES } from "../src/auth";
import { saveGarminTokens, type GarminTokenRecord } from "../src/garmin-storage";
import worker, { type AppEnv } from "../src/index";
import { streamedBody } from "./helpers/streamed-body";

const BASE_URL = "https://example.com";
const MCP_URL = `${BASE_URL}/mcp`;
const PROTOCOL_VERSION = "2025-06-18";
const OWNER_PASSWORD = "test-owner-password";
const GARMIN_KEY = "v1:ERERERERERERERERERERERERERERERERERERERERERE";

function garminTokens(): GarminTokenRecord {
  const now = Date.now();
  return {
    schema: 1,
    owner: "owner",
    createdAt: now,
    updatedAt: now,
    oauth1: { oauthToken: "oauth-one", oauthTokenSecret: "oauth-secret" },
    oauth2: {
      accessToken: "garmin-access",
      refreshToken: "garmin-refresh",
      tokenType: "Bearer",
      scope: "connect:all",
      expiresAt: now + 60_000,
      refreshExpiresAt: now + 120_000,
    },
  };
}

interface JsonRpcResponse {
  id: number;
  jsonrpc: "2.0";
  result: Record<string, unknown>;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  scope: string;
  resource: string;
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

async function sha256Base64Url(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function registerPublicClient(): Promise<{ client_id: string; redirect_uri: string }> {
  const redirectUri = `https://client.example/callback/${crypto.randomUUID()}`;
  const response = await exports.default.fetch(
    new Request(`${BASE_URL}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Worker test client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "garmin:read offline_access travel:read travel:write",
      }),
    }),
  );
  expect(response.status).toBe(201);
  const client = (await response.json()) as { client_id: string };
  return { client_id: client.client_id, redirect_uri: redirectUri };
}

async function authorizeClient(
  options: {
    scopes?: string;
    tamperConsentCsrf?: boolean;
  } = {},
): Promise<{ clientId: string; code: string; redirectUri: string; verifier: string }> {
  const client = await registerPublicClient();
  const verifier = "test-verifier-that-is-at-least-forty-three-characters-long";
  const challenge = await sha256Base64Url(verifier);
  const authorize = new URL(`${BASE_URL}/authorize`);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", client.client_id);
  authorize.searchParams.set("redirect_uri", client.redirect_uri);
  authorize.searchParams.set("scope", options.scopes ?? "garmin:read offline_access");
  authorize.searchParams.set("state", "test-state");
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  authorize.searchParams.set("resource", MCP_URL);

  const loginPage = await exports.default.fetch(authorize.toString());
  expect(loginPage.status).toBe(200);
  const loginHtml = await loginPage.text();
  const loginCsrf = hidden(loginHtml, "csrf");
  const loginCookie = cookie(loginPage, "garmin_login_csrf");

  const login = await exports.default.fetch(
    new Request(authorize, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: loginCookie,
      },
      body: new URLSearchParams({
        action: "login",
        csrf: loginCsrf,
        password: OWNER_PASSWORD,
      }),
    }),
  );
  expect(login.status).toBe(303);
  expect(login.headers.get("location")).toBe(`${authorize.pathname}${authorize.search}`);
  const sessionCookie = cookie(login, "garmin_owner_session");

  const consentPage = await exports.default.fetch(
    new Request(authorize, { headers: { cookie: sessionCookie } }),
  );
  expect(consentPage.status).toBe(200);
  const consentHtml = await consentPage.text();
  expect(consentHtml).toContain("Authorize access");
  const consentCsrf = hidden(consentHtml, "csrf");

  const consent = await exports.default.fetch(
    new Request(authorize, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: sessionCookie,
      },
      body: new URLSearchParams({
        action: "consent",
        csrf: options.tamperConsentCsrf ? `${consentCsrf}x` : consentCsrf,
        decision: "approve",
      }),
    }),
  );

  if (options.tamperConsentCsrf) {
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("could not be processed");
    throw new Error("Consent intentionally stopped by CSRF test");
  }

  expect(consent.status).toBe(302);
  const callback = new URL(consent.headers.get("location") ?? "");
  expect(callback.origin + callback.pathname).toBe(client.redirect_uri);
  expect(callback.searchParams.get("state")).toBe("test-state");
  expect(callback.searchParams.get("iss")).toBe(BASE_URL);
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("Authorization callback omitted code");
  return {
    clientId: client.client_id,
    code,
    redirectUri: client.redirect_uri,
    verifier,
  };
}

async function exchangeCode(
  auth: Awaited<ReturnType<typeof authorizeClient>>,
): Promise<TokenResponse> {
  const response = await exports.default.fetch(
    new Request(`${BASE_URL}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: auth.clientId,
        code: auth.code,
        redirect_uri: auth.redirectUri,
        code_verifier: auth.verifier,
        resource: MCP_URL,
      }),
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as TokenResponse;
}

async function readJsonRpcResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type");
  if (contentType?.includes("application/json")) {
    return (await response.json()) as JsonRpcResponse;
  }
  expect(contentType).toContain("text/event-stream");
  const dataLine = (await response.text()).split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error("MCP SSE response did not contain a data event");
  return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
}

async function postMcp(
  accessToken: string,
  id: number,
  method: string,
  params: Record<string, unknown>,
): Promise<{ body: JsonRpcResponse; response: Response }> {
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        "mcp-protocol-version": PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );
  return { body: await readJsonRpcResponse(response), response };
}

describe("Garmin Cloud MCP worker", () => {
  it("calls native Jet Lag Adviser through /mcp with scoped OAuth", async () => {
    const writer = await exchangeCode(
      await authorizeClient({ scopes: "garmin:read travel:write" }),
    );
    const reader = await exchangeCode(await authorizeClient({ scopes: "garmin:read travel:read" }));
    await saveGarminTokens(env.GARMIN_KV, GARMIN_KEY, garminTokens());
    const flight = {
      originLocation: "New York",
      originTimezone: "-05:00",
      originTimestamp: "2026-12-20T18:30:00",
      destinationLocation: "Paris",
      destinationTimezone: "+01:00",
      destinationTimestamp: "2026-12-21T07:30:00.123",
    };
    const trip = { startDate: "2026-12-20", endDate: "2026-12-30", flights: [flight] };
    const serialized = { ...flight, originTimestamp: "2026-12-20T18:30:00.00" };
    const rows = [
      {
        ...trip,
        tripId: 9,
        flights: [{ ...flight, flightId: 10 }],
        userId: 55,
        dailyStatus: { private: "omitted" },
      },
    ];
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("/socialProfile")) return Response.json({ profileId: 55 });
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer garmin-access");
      if (pathname.endsWith("/all")) return Response.json(rows);
      if (init?.method === "POST") {
        expect(pathname).toBe("/jetlag-service/jetlag/trip");
        expect(JSON.parse(String(init.body))).toEqual({
          ...trip,
          flights: [serialized],
          userId: 55,
        });
        return Response.json({ tripId: 9 });
      }
      if (init?.method === "PUT") {
        expect(pathname).toBe("/jetlag-service/jetlag/trip");
        expect(JSON.parse(String(init.body))).toEqual({
          ...trip,
          tripId: 9,
          userId: 55,
          flights: [{ ...serialized, flightId: 10, tripId: 9 }],
        });
        return new Response(null, { status: 204 });
      }
      expect(init?.method).toBe("DELETE");
      expect(pathname).toBe("/jetlag-service/jetlag/trip/9");
      return new Response(null, { status: 204 });
    });
    const call = async (name: string, args: Record<string, unknown>, token = writer.access_token) =>
      (await postMcp(token, 1, "tools/call", { name, arguments: args })).body;
    try {
      expect(await call("create_jet_lag_trip", trip, reader.access_token)).toHaveProperty("error");
      expect(upstream).not.toHaveBeenCalled();
      expect((await call("create_jet_lag_trip", trip)).result.structuredContent).toEqual({
        data: { tripId: 9 },
      });
      expect(
        (await call("list_jet_lag_trips", {}, reader.access_token)).result.structuredContent,
      ).toEqual({ data: [{ ...trip, tripId: 9, flights: [{ ...flight, flightId: 10 }] }] });
      expect(
        (
          await call("replace_jet_lag_trip", {
            ...trip,
            tripId: 9,
            flights: [{ ...flight, flightId: 10 }],
          })
        ).result.structuredContent,
      ).toEqual({ data: { tripId: 9 } });
      expect((await call("delete_jet_lag_trip", { tripId: 9 })).result.structuredContent).toEqual({
        data: { tripId: 9 },
      });
      upstream.mockImplementationOnce(async () => Response.json({ unexpected: true }));
      expect((await call("list_jet_lag_trips", {})).result.isError).toBe(true);
      upstream
        .mockImplementationOnce(async () => Response.json({ profileId: 55 }))
        .mockResolvedValueOnce(new Response("private upstream error", { status: 400 }));
      expect((await call("create_jet_lag_trip", trip)).result).toMatchObject({
        isError: true,
        content: [
          {
            text: "Garmin rejected the trip. Check its dates and flights, and list trips to check for an overlap. (API request, invalid_input, HTTP 400)",
          },
        ],
      });

      const callsBeforeProfileFailure = upstream.mock.calls.length;
      upstream.mockImplementationOnce(async () =>
        Response.json({ displayName: "private profile" }),
      );
      expect((await call("create_jet_lag_trip", trip)).result).toMatchObject({
        isError: true,
        content: [
          {
            text: "Garmin profile lookup failed before sending the trip change. Garmin returned an unexpected response. (profile lookup, malformed_response, HTTP 200)",
          },
        ],
      });
      expect(upstream).toHaveBeenCalledTimes(callsBeforeProfileFailure + 1);

      upstream
        .mockImplementationOnce(async () => Response.json({ profileId: 55 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      expect((await call("create_jet_lag_trip", trip)).result).toMatchObject({
        isError: true,
        content: [
          {
            text: "Garmin did not confirm the change. List Jet Lag Adviser trips before retrying. (write response, malformed_response, HTTP 204)",
          },
        ],
      });

      upstream
        .mockImplementationOnce(async () => Response.json({ profileId: 55 }))
        .mockResolvedValueOnce(new Response("private upstream error", { status: 412 }));
      expect((await call("create_jet_lag_trip", trip)).result).toMatchObject({
        isError: true,
        content: [
          {
            text: "Garmin did not confirm the change. List Jet Lag Adviser trips before retrying. (API request, malformed_response, HTTP 412)",
          },
        ],
      });
    } finally {
      upstream.mockRestore();
    }
  });

  it("keeps health public", async () => {
    const response = await exports.default.fetch(`${BASE_URL}/health`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("reports bounded Garmin read diagnostics and never follows authenticated redirects", async () => {
    const { access_token: token } = await exchangeCode(
      await authorizeClient({ scopes: "garmin:read travel:read" }),
    );
    await saveGarminTokens(env.GARMIN_KV, GARMIN_KEY, garminTokens());
    const upstream = vi.spyOn(globalThis, "fetch");
    const call = async (name: string) =>
      (await postMcp(token, 1, "tools/call", { name, arguments: {} })).body.result;
    try {
      upstream.mockResolvedValueOnce(
        new Response("private redirect body", {
          status: 302,
          headers: { location: "https://other.example/private-location" },
        }),
      );
      expect(await call("get_profile")).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text: "Garmin is temporarily unavailable. (API request, redirect rejected, HTTP 302)",
          },
        ],
      });
      expect(upstream).toHaveBeenCalledExactlyOnceWith(
        new URL("https://connectapi.garmin.com/userprofile-service/socialProfile"),
        expect.objectContaining({ redirect: "manual" }),
      );

      upstream.mockResolvedValueOnce(new Response("private upstream error", { status: 502 }));
      expect(await call("list_jet_lag_trips")).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text: "Garmin is temporarily unavailable. (API request, HTTP 502)",
          },
        ],
      });

      upstream.mockRejectedValueOnce(new Error("private transport error"));
      expect(await call("get_profile")).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text: "Garmin is temporarily unavailable. (API request, fetch failed)",
          },
        ],
      });
      expect(upstream).toHaveBeenCalledTimes(3);
    } finally {
      upstream.mockRestore();
    }
  });

  it("reads equipment and changes activity assignments only with gear write scope", async () => {
    const reader = await exchangeCode(
      await authorizeClient({ scopes: "garmin:read gear:read courses:write" }),
    );
    const writer = await exchangeCode(await authorizeClient({ scopes: "garmin:read gear:write" }));
    await saveGarminTokens(env.GARMIN_KV, GARMIN_KEY, garminTokens());
    const gearUuid = "12345678-abcd-1234-abcd-123456789012";
    const compactUuid = gearUuid.replaceAll("-", "");
    const item = { uuid: gearUuid, name: "Test shoes", gearType: "SHOES" };
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://connectapi.garmin.com");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer garmin-access");
      if (url.pathname.endsWith("/list")) {
        expect(url.search).toBe("?start=2&limit=4");
        return Response.json([{ ...item, internal: "omitted" }]);
      }
      if (url.pathname === `/gear-service/gear/v2/${gearUuid}`) return Response.json(item);
      if (url.pathname === "/gear-service/activity/v2/42") return Response.json([item]);
      expect(init?.method).toBe("PUT");
      expect(init?.body).toBeUndefined();
      expect(url.pathname).toMatch(
        new RegExp(`^/gear-service/gear/(link|unlink)/${compactUuid}/activity/42$`),
      );
      return new Response(null, { status: 204 });
    });
    const call = async (name: string, args: object, token = reader.access_token) =>
      (await postMcp(token, 1, "tools/call", { name, arguments: args })).body;
    const assignment = { gearUuid, activityId: "42" };
    try {
      expect(await call("assign_activity_gear", assignment)).toHaveProperty("error");
      expect(
        await call(
          "assign_activity_gear",
          { ...assignment, gearUuid: "../invalid" },
          writer.access_token,
        ),
      ).toHaveProperty("result.isError", true);
      expect(upstream).not.toHaveBeenCalled();
      expect((await call("list_gear", { start: 2, limit: 4 })).result.structuredContent).toEqual({
        data: [item],
      });
      expect((await call("get_gear", { gearUuid })).result.structuredContent).toEqual({
        data: item,
      });
      expect(
        (await call("get_activity_gear", { activityId: "42" })).result.structuredContent,
      ).toEqual({ data: [item] });
      expect(
        (await call("assign_activity_gear", assignment, writer.access_token)).result
          .structuredContent,
      ).toEqual({ data: { ...assignment, assigned: true } });
      expect(
        (await call("unassign_activity_gear", assignment, writer.access_token)).result
          .structuredContent,
      ).toEqual({ data: { ...assignment, assigned: false } });
      const paths = upstream.mock.calls.slice(-2).map(([input]) => new URL(String(input)).pathname);
      expect(paths).toEqual(
        ["link", "unlink"].map(
          (action) => `/gear-service/gear/${action}/${compactUuid}/activity/42`,
        ),
      );
      upstream.mockResolvedValueOnce(new Response("private upstream text", { status: 404 }));
      const missing = (await call("get_gear", { gearUuid })).result;
      expect(missing.isError).toBe(true);
      expect(JSON.stringify(missing)).not.toContain("private upstream text");
    } finally {
      upstream.mockRestore();
    }
  });

  it("lists, reads and saves private Garmin courses through scoped MCP tools", async () => {
    const reader = await exchangeCode(
      await authorizeClient({ scopes: "garmin:read courses:read gear:write" }),
    );
    const writer = await exchangeCode(
      await authorizeClient({ scopes: "garmin:read offline_access courses:write" }),
    );
    expect(writer.refresh_token).toEqual(expect.any(String));
    await saveGarminTokens(env.GARMIN_KV, GARMIN_KEY, garminTokens());
    const points = [
      { latitude: 40.12, longitude: -74.25 },
      { latitude: 40.124, longitude: -74.252 },
    ];
    const geoPoints = points.map((point) => ({
      ...point,
      elevation: null,
      distance: null,
      timestamp: null,
    }));
    const saved = { courseId: 8, courseName: "Test course", distanceMeter: 500, rulePK: 2 };
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/web-gateway/course/owner/")
        return Response.json({ coursesForUser: [saved] });
      if (pathname === "/course-service/course/8")
        return Response.json({ ...saved, geoPoints, metadata: "omitted" });
      if (pathname === "/activity-service/activity/activityTypes") {
        return Response.json([{ typeId: 1, typeKey: "running", parentTypeId: 17, internal: true }]);
      }
      expect(pathname).toBe("/course-service/course");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        activityTypePk: 1,
        geoPoints,
        startPoint: geoPoints[0],
        coordinateSystem: "WGS84",
        courseName: "Test course",
        rulePK: 2,
        sourceTypeId: 3,
        courseLines: [],
        coursePoints: [],
      });
      return Response.json({ ...saved, geoPoints }, { status: 201 });
    });
    const call = async (name: string, args: object, token = reader.access_token) =>
      (await postMcp(token, 1, "tools/call", { name, arguments: args })).body;
    try {
      const patch = { name: "Test course", points };
      expect(await call("create_course", patch)).toHaveProperty("error");
      const badInput = await call(
        "create_course",
        { ...patch, points: [{ latitude: 91, longitude: 0 }, points[1]] },
        writer.access_token,
      );
      expect(badInput).toHaveProperty("result.isError", true);
      expect(upstream).not.toHaveBeenCalled();
      expect((await call("list_courses", {})).result.structuredContent).toEqual({
        data: { courses: [saved], total: 1 },
      });
      expect(
        (await call("get_course", { courseId: "8", start: 1, limit: 1 })).result.structuredContent,
      ).toEqual({ data: { ...saved, pointCount: 2, points: [{ ...points[1], elevation: null }] } });
      expect(
        (await call("create_course", patch, writer.access_token)).result.structuredContent,
      ).toEqual({ data: saved });
      expect((await call("list_course_activity_types", {})).result.structuredContent).toEqual({
        data: [{ typeId: 1, typeKey: "running", parentTypeId: 17 }],
      });
      upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
      expect((await call("create_course", patch, writer.access_token)).result).toMatchObject({
        isError: true,
        content: [{ text: "Garmin did not confirm the save. List courses before retrying." }],
      });
      expect(upstream).toHaveBeenCalledTimes(5);
    } finally {
      upstream.mockRestore();
    }
  });

  it("publishes protected-resource and authorization-server metadata with CIMD", async () => {
    const resource = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
    );
    await expect(resource.json()).resolves.toMatchObject({
      resource: MCP_URL,
      authorization_servers: [BASE_URL],
      scopes_supported: [
        "garmin:read",
        "travel:read",
        "travel:write",
        "gear:read",
        "gear:write",
        "courses:read",
        "courses:write",
      ],
      bearer_methods_supported: ["header"],
      resource_name: "Garmin Cloud MCP",
    });

    const server = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-authorization-server`,
    );
    await expect(server.json()).resolves.toMatchObject({
      issuer: BASE_URL,
      authorization_endpoint: `${BASE_URL}/authorize`,
      token_endpoint: `${BASE_URL}/token`,
      registration_endpoint: `${BASE_URL}/register`,
      scopes_supported: [
        "garmin:read",
        "offline_access",
        "travel:read",
        "travel:write",
        "gear:read",
        "gear:write",
        "courses:read",
        "courses:write",
      ],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
    });
  });

  it("accepts CIMD public clients with none and S256 and rejects invalid CIMD clients", async () => {
    const verifier = "cimd-verifier-that-is-at-least-forty-three-characters-long";
    const challenge = await sha256Base64Url(verifier);
    const clientId = "https://clients.example/chatgpt.json";
    const redirectUri = "https://chatgpt.com/connector/oauth/test-callback";
    const authorize = new URL(`${BASE_URL}/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", clientId);
    authorize.searchParams.set("redirect_uri", redirectUri);
    authorize.searchParams.set("scope", "garmin:read offline_access");
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("resource", MCP_URL);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const request = new Request(input);
      expect(request.url).toBe(clientId);
      return Response.json({
        client_id: clientId,
        client_name: "ChatGPT CIMD test",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    });

    const accepted = await exports.default.fetch(authorize.toString());
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toContain("Owner sign in");
    expect(fetchMock).toHaveBeenCalled();

    authorize.searchParams.delete("code_challenge");
    authorize.searchParams.delete("code_challenge_method");
    const missingPkce = await exports.default.fetch(new Request(authorize, { redirect: "manual" }));
    expect(missingPkce.status).toBe(302);
    expect(new URL(missingPkce.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "invalid_request",
    );

    fetchMock.mockImplementation(async () =>
      Response.json({
        client_id: clientId,
        client_name: "Invalid confidential CIMD test",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    );
    const invalidAuthMethod = await exports.default.fetch(authorize.toString());
    expect(invalidAuthMethod.status).toBe(400);
    expect(await invalidAuthMethod.text()).toContain("client registration is invalid");
    fetchMock.mockRestore();
  });

  it("fails closed with an actionable error when the owner secret is missing or short", async () => {
    const client = await registerPublicClient();
    const verifier = "missing-secret-verifier-that-is-at-least-forty-three-characters";
    const authorize = new URL(`${BASE_URL}/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", client.client_id);
    authorize.searchParams.set("redirect_uri", client.redirect_uri);
    authorize.searchParams.set("scope", "garmin:read");
    authorize.searchParams.set("code_challenge", await sha256Base64Url(verifier));
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("resource", MCP_URL);

    for (const ownerPassword of ["", "too-short"]) {
      const response = await worker.fetch(
        new Request(authorize),
        { ...env, OWNER_PASSWORD: ownerPassword } as AppEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("Owner authentication is not configured");
    }
  });

  it("challenges every unauthenticated MCP operation with resource metadata", async () => {
    for (const [id, method, params] of [
      [1, "initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: {} }],
      [2, "tools/list", {}],
      [3, "tools/call", { name: "get_profile", arguments: {} }],
    ] as const) {
      const response = await exports.default.fetch(
        new Request(MCP_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }),
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(
        `Bearer realm="OAuth", resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp", scope="garmin:read travel:read travel:write gear:read gear:write courses:read courses:write"`,
      );
    }
  });

  it("keeps DCR as a constrained public-client compatibility fallback", async () => {
    const client = await registerPublicClient();
    expect(client.client_id).toBeTruthy();

    for (const metadata of [
      {
        redirect_uris: ["https://client.example/callback"],
        grant_types: ["implicit"],
        response_types: ["token"],
        token_endpoint_auth_method: "none",
      },
      {
        redirect_uris: ["http://not-loopback.example/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      {
        redirect_uris: ["https://client.example/callback#fragment"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      {
        redirect_uris: ["https://user:password@client.example/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    ] as const) {
      const response = await exports.default.fetch(
        new Request(`${BASE_URL}/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(metadata),
        }),
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_client_metadata" });
    }
  });

  it("rejects plain PKCE, excess scopes, and the wrong resource", async () => {
    const client = await registerPublicClient();
    const base = new URL(`${BASE_URL}/authorize`);
    base.searchParams.set("response_type", "code");
    base.searchParams.set("client_id", client.client_id);
    base.searchParams.set("redirect_uri", client.redirect_uri);
    base.searchParams.set("state", "state");
    base.searchParams.set("code_challenge", "plain-verifier");

    for (const [method, scope, resource, error] of [
      ["plain", "garmin:read", MCP_URL, "invalid_request"],
      ["S256", "garmin:read admin", MCP_URL, "invalid_scope"],
      ["S256", "garmin:read", `${BASE_URL}/other`, "invalid_target"],
    ] as const) {
      const authorize = new URL(base);
      authorize.searchParams.set("code_challenge_method", method);
      authorize.searchParams.set("scope", scope);
      authorize.searchParams.set("resource", resource);
      const response = await exports.default.fetch(new Request(authorize, { redirect: "manual" }));
      expect(response.status).toBe(302);
      expect(new URL(response.headers.get("location") ?? "").searchParams.get("error")).toBe(error);
    }

    const token = await exports.default.fetch(
      new Request(`${BASE_URL}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", scope: "garmin:read admin" }),
      }),
    );
    expect(token.status).toBe(400);
    await expect(token.json()).resolves.toMatchObject({ error: "invalid_scope" });
  });

  it("rejects oversized token forms before OAuth processing", async () => {
    const cancel = vi.fn();
    const response = await exports.default.fetch(
      new Request(`${BASE_URL}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: streamedBody(
          [new Uint8Array(FORM_LIMIT_BYTES), new Uint8Array(1), new Uint8Array(10_000)],
          cancel,
        ),
        // @ts-expect-error Node's Request requires duplex for streamed test bodies.
        duplex: "half",
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "invalid_request",
      error_description: "The token request body is invalid or too large.",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("uses generic login errors, protects CSRF, and never leaks the owner secret", async () => {
    const client = await registerPublicClient();
    const verifier = "another-verifier-that-is-at-least-forty-three-characters";
    const authorize = new URL(`${BASE_URL}/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", client.client_id);
    authorize.searchParams.set("redirect_uri", client.redirect_uri);
    authorize.searchParams.set("scope", "garmin:read offline_access");
    authorize.searchParams.set("code_challenge", await sha256Base64Url(verifier));
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("resource", MCP_URL);
    const loginPage = await exports.default.fetch(authorize.toString());
    const loginHtml = await loginPage.text();

    const badLogin = await exports.default.fetch(
      new Request(authorize, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: cookie(loginPage, "garmin_login_csrf"),
        },
        body: new URLSearchParams({
          action: "login",
          csrf: `${hidden(loginHtml, "csrf")}tampered`,
          password: OWNER_PASSWORD,
        }),
      }),
    );
    const badLoginHtml = await badLogin.text();
    expect(badLoginHtml).toContain("Unable to sign in.");
    expect(badLoginHtml).not.toContain(OWNER_PASSWORD);

    await expect(authorizeClient({ tamperConsentCsrf: true })).rejects.toThrow(
      "Consent intentionally stopped by CSRF test",
    );
  });

  it("issues and rotates refresh tokens and rejects a mismatched resource", async () => {
    const auth = await authorizeClient();
    const first = await exchangeCode(auth);
    expect(first.scope).toBe("garmin:read offline_access");
    expect(first.resource).toBe(MCP_URL);
    expect(first.refresh_token).toBeTruthy();

    const refresh = async (refreshToken: string, resource = MCP_URL): Promise<Response> =>
      exports.default.fetch(
        new Request(`${BASE_URL}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: auth.clientId,
            refresh_token: refreshToken,
            resource,
          }),
        }),
      );

    const rotatedResponse = await refresh(first.refresh_token);
    expect(rotatedResponse.status).toBe(200);
    const rotated = (await rotatedResponse.json()) as TokenResponse;
    expect(rotated.refresh_token).not.toBe(first.refresh_token);
    expect(rotated.access_token).not.toBe(first.access_token);

    const secondRotationResponse = await refresh(rotated.refresh_token);
    expect(secondRotationResponse.status).toBe(200);
    const secondRotation = (await secondRotationResponse.json()) as TokenResponse;
    expect(secondRotation.refresh_token).not.toBe(rotated.refresh_token);

    const wrongResource = await refresh(secondRotation.refresh_token, `${BASE_URL}/other`);
    expect(wrongResource.status).toBe(400);
    await expect(wrongResource.json()).resolves.toMatchObject({ error: "invalid_target" });
  });

  it("serves the nine annotated Garmin read tools across independent stateless requests", async () => {
    const token = await exchangeCode(await authorizeClient());
    const initialized = await postMcp(token.access_token, 1, "initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "worker-test", version: "1.0.0" },
    });
    expect(initialized.response.status).toBe(200);
    expect(initialized.response.headers.get("mcp-session-id")).toBeNull();
    expect(initialized.body).toMatchObject({
      result: {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: { name: "garmin-cloud-mcp", version: "0.1.0" },
        instructions: expect.stringMatching(/\/garmin.*local.*training_readiness.*unofficial/is),
      },
    });
    const instructions = initialized.body.result.instructions as string;
    expect(instructions.slice(0, 512)).toMatch(
      /get_training_readiness.*get_training_status.*get_hrv.*get_vo2_max/is,
    );

    const list = await postMcp(token.access_token, 2, "tools/list", {});
    expect(list.response.headers.get("mcp-session-id")).toBeNull();
    const tools = list.body.result.tools as Array<Record<string, unknown>>;
    expect(tools.map((tool) => tool.name)).toEqual([
      "get_profile",
      "list_activities",
      "get_activity",
      "get_daily_health",
      "get_sleep",
      "get_training_readiness",
      "get_training_status",
      "get_hrv",
      "get_vo2_max",
    ]);
    for (const tool of tools) {
      expect(tool).toMatchObject({
        description: expect.any(String),
        inputSchema: expect.any(Object),
        outputSchema: expect.any(Object),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      });
    }
    const schemaContract = Object.fromEntries(
      tools.map((tool) => [
        tool.name,
        { inputSchema: tool.inputSchema, outputSchema: tool.outputSchema },
      ]),
    );
    expect(schemaContract).toMatchSnapshot();

    await saveGarminTokens(env.GARMIN_KV, GARMIN_KEY, garminTokens());
    const upstream: unknown[] = [
      { displayName: "owner", fullName: "Owner" },
      [{ activityId: 41, activityName: "Run" }],
      { activityId: 42, activityName: "Ride" },
      { displayName: "owner" },
      { calendarDate: "2026-08-12", totalSteps: 10_000 },
      { displayName: "owner" },
      { dailySleepDTO: { sleepTimeSeconds: 28_800 } },
      [{ calendarDate: "2026-08-12", score: 72 }],
      { mostRecentTrainingStatus: { latestTrainingStatusData: {} } },
      { hrvSummary: { calendarDate: "2026-08-12", weeklyAvg: 52 } },
      [{ generic: { calendarDate: "2026-08-12", vo2MaxValue: 53 } }],
    ];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (upstream.length === 0) throw new Error("Unexpected Garmin request");
      return Response.json(upstream.shift());
    });
    const calls = [
      ["get_profile", {}],
      ["list_activities", { start: 0, limit: 1 }],
      ["get_activity", { activityId: "42" }],
      ["get_daily_health", { date: "2026-08-12" }],
      ["get_sleep", { date: "2026-08-12" }],
      ["get_training_readiness", { date: "2026-08-12" }],
      ["get_training_status", { date: "2026-08-12" }],
      ["get_hrv", { date: "2026-08-12" }],
      ["get_vo2_max", { date: "2026-08-12" }],
    ] as const;
    for (const [index, [name, arguments_]] of calls.entries()) {
      const call = await postMcp(token.access_token, index + 3, "tools/call", {
        name,
        arguments: arguments_,
      });
      expect(call.response.status).toBe(200);
      expect(call.response.headers.get("mcp-session-id")).toBeNull();
      expect(
        call.body.result,
        `${name}: ${JSON.stringify(call.body.result)} fetches=${JSON.stringify(fetchMock.mock.calls.map((entry) => String(entry[0])))}`,
      ).toMatchObject({
        content: [{ type: "text", text: expect.any(String) }],
        structuredContent: expect.any(Object),
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(11);
    expect(upstream).toHaveLength(0);

    upstream.push([]);
    const defaultPage = await postMcp(token.access_token, 10, "tools/call", {
      name: "list_activities",
      arguments: {},
    });
    expect(defaultPage.body.result).toMatchObject({
      structuredContent: { data: { start: 0, limit: 20 } },
    });
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe(
      "https://connectapi.garmin.com/activitylist-service/activities/search/activities?start=0&limit=20",
    );
    const requestsBeforeInvalid = fetchMock.mock.calls.length;
    for (const [id, name, arguments_] of [
      [11, "list_activities", { start: -1 }],
      [12, "list_activities", { limit: 51 }],
      [13, "get_activity", { activityId: "0" }],
      [14, "get_daily_health", { date: "2026-02-30" }],
      [15, "get_training_readiness", { date: "2026-02-30" }],
    ] as const) {
      const invalidInput = await postMcp(token.access_token, id, "tools/call", {
        name,
        arguments: arguments_,
      });
      expect(invalidInput.body.result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("Input validation error") }],
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(requestsBeforeInvalid);

    upstream.push(
      Array.from({ length: 50 }, (_, index) => ({
        activityId: index + 1,
        activityName: "x".repeat(2_000),
      })),
    );
    const oversized = await postMcp(token.access_token, 20, "tools/call", {
      name: "list_activities",
      arguments: { limit: 50 },
    });
    expect(oversized.body.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("safe output limit") }],
    });

    upstream.push([{ feedbackShort: "x".repeat(100_000) }]);
    const oversizedReadiness = await postMcp(token.access_token, 21, "tools/call", {
      name: "get_training_readiness",
      arguments: { date: "2026-08-12" },
    });
    expect(oversizedReadiness.body.result).toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringMatching(/safe output limit.*another date/is),
        },
      ],
    });

    await env.GARMIN_KV.delete("garmin:owner:tokens");
    const notLinked = await postMcp(token.access_token, 22, "tools/call", {
      name: "get_profile",
      arguments: {},
    });
    expect(notLinked.body.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Open /garmin") }],
    });

    const invalid = await postMcp(token.access_token, 23, "tools/call", {
      name: "get_activity",
      arguments: { activityId: "../../token-canary" },
    });
    expect(JSON.stringify(invalid.body)).not.toContain("garmin-access");
    expect(fetchMock).toHaveBeenCalledTimes(14);
  });
});
