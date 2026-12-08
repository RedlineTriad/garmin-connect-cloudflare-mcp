/*
 * Garmin endpoint knowledge and the OAuth exchange sequence are adapted from
 * the MIT-licensed garth and garmin-connect projects. See NOTICE.md.
 */
import { readBoundedResponseBytes } from "./bounded-response";
import { GarminSafeError, withGarminDiagnosticStage } from "./garmin-errors";
import type {
  GarminMfaContinuation,
  GarminOAuth1Token,
  GarminOAuth2Token,
  GarminTokenRecord,
} from "./garmin-storage";

const SSO_ORIGIN = "https://sso.garmin.com";
const SSO_BASE = `${SSO_ORIGIN}/sso`;
const SSO_EMBED = `${SSO_BASE}/embed`;
const SSO_SIGNIN = `${SSO_BASE}/signin`;
const MFA_VERIFY = `${SSO_BASE}/verifyMFA/loginEnterMfaCode`;
const MFA_REQUEST_CODE = `${SSO_BASE}/verifyMFA/mfaCode`;
const OAUTH_BASE = "https://connectapi.garmin.com/oauth-service/oauth";
const OAUTH_CONSUMER_URL = "https://thegarth.s3.amazonaws.com/oauth_consumer.json";
const DI_TOKEN_URL = "https://diauth.garmin.com/di-oauth2-service/oauth/token";
const DI_GRANT_TYPE = "https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket";
const DI_CLIENT_IDS = [
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI",
  "GARMIN_CONNECT_MOBILE_IOS_DI",
] as const;
type DiClientId = (typeof DI_CLIENT_IDS)[number];
const PROFILE_URL = "https://connectapi.garmin.com/userprofile-service/socialProfile";
const API_ORIGIN = "https://connectapi.garmin.com";
const USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const OAUTH_USER_AGENT = "com.garmin.android.apps.connectmobile";
const NATIVE_API_USER_AGENT = "GCM-Android-5.23";
const NATIVE_X_GARMIN_USER_AGENT =
  "com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0";
const MAX_UPSTREAM_BODY_BYTES = 512 * 1_024;
const DEFAULT_TIMEOUT_MS = 15_000;

type Fetcher = typeof fetch;

interface OAuthConsumer {
  key: string;
  secret: string;
}

function nativeHeaders(extra: HeadersInit = {}): Headers {
  const headers = new Headers({
    "user-agent": NATIVE_API_USER_AGENT,
    "x-garmin-user-agent": NATIVE_X_GARMIN_USER_AGENT,
    "x-garmin-paired-app-version": "10861",
    "x-garmin-client-platform": "Android",
    "x-app-ver": "10861",
    "x-lang": "en",
    "x-gcexperience": "GC5",
    "accept-language": "en-US,en;q=0.9",
  });
  for (const [name, value] of new Headers(extra)) headers.set(name, value);
  return headers;
}

function jwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1]) return null;
  try {
    const header = JSON.parse(
      atob(
        parts[0]
          .replaceAll("-", "+")
          .replaceAll("_", "/")
          .padEnd(Math.ceil(parts[0].length / 4) * 4, "="),
      ),
    ) as Record<string, unknown>;
    if (header.alg === "none") return null;
    return JSON.parse(
      atob(
        parts[1]
          .replaceAll("-", "+")
          .replaceAll("_", "/")
          .padEnd(Math.ceil(parts[1].length / 4) * 4, "="),
      ),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function resolveDiClientId(accessToken: string, fallback: DiClientId): DiClientId {
  const candidate = jwtPayload(accessToken)?.client_id;
  return typeof candidate === "string" && DI_CLIENT_IDS.includes(candidate as DiClientId)
    ? (candidate as DiClientId)
    : fallback;
}

export interface GarminClientOptions {
  fetcher?: Fetcher;
  now?: () => number;
  nonce?: () => string;
  timeoutMs?: number;
}

export type GarminLoginResult =
  | { kind: "linked"; tokens: GarminTokenRecord }
  | { kind: "mfa"; continuation: GarminMfaContinuation };

class CookieJar {
  readonly values: Record<string, string>;

  constructor(values: Record<string, string> = {}) {
    this.values = { ...values };
  }

  capture(headers: Headers): void {
    const extended = headers as Headers & { getSetCookie?: () => string[] };
    const values = extended.getSetCookie?.() ?? splitSetCookie(headers.get("set-cookie"));
    for (const header of values) {
      const [pair, ...attributes] = header.split(";");
      const separator = pair?.indexOf("=") ?? -1;
      if (!pair || separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      const remove = attributes.some((attribute) => /^\s*max-age\s*=\s*0\s*$/i.test(attribute));
      if (remove) delete this.values[name];
      else this.values[name] = value;
    }
  }

  header(): string {
    return Object.entries(this.values)
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

function splitSetCookie(value: string | null): string[] {
  return value ? value.split(/,(?=\s*[^;,=]+=[^;,]+)/) : [];
}

function percentEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function normalizedParameters(url: URL, oauth: Record<string, string>, body?: URLSearchParams) {
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams) pairs.push([key, value]);
  for (const [key, value] of body ?? []) pairs.push([key, value]);
  for (const [key, value] of Object.entries(oauth)) pairs.push([key, value]);
  return pairs
    .map(([key, value]) => [percentEncode(key), percentEncode(value)] as const)
    .toSorted(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey),
    )
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

async function oauthAuthorization(
  method: "GET" | "POST",
  url: URL,
  consumer: OAuthConsumer,
  token?: GarminOAuth1Token,
  body?: URLSearchParams,
  timestamp = Math.floor(Date.now() / 1_000),
  nonce = crypto.randomUUID().replaceAll("-", ""),
): Promise<string> {
  const oauth: Record<string, string> = {
    oauth_consumer_key: consumer.key,
    oauth_nonce: nonce,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: `${timestamp}`,
    oauth_version: "1.0",
  };
  if (token) oauth.oauth_token = token.oauthToken;
  const baseUrl = `${url.origin}${url.pathname}`;
  const signatureBase = [
    method,
    percentEncode(baseUrl),
    percentEncode(normalizedParameters(url, oauth, body)),
  ].join("&");
  const signingKey = `${percentEncode(consumer.secret)}&${percentEncode(token?.oauthTokenSecret ?? "")}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signatureBase)),
      ),
    ),
  );
  return `OAuth ${Object.entries({ ...oauth, oauth_signature: signature })
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `${percentEncode(name)}="${percentEncode(value)}"`)
    .join(", ")}`;
}

async function boundedText(response: Response): Promise<string> {
  const bytes = await readBoundedResponseBytes(response, MAX_UPSTREAM_BODY_BYTES);
  if (!bytes) throw new GarminSafeError("malformed_response");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new GarminSafeError("malformed_response");
  }
}

function htmlValue(html: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    html.match(new RegExp(`name=["']${escaped}["'][^>]*value=["']([^"']+)["']`, "i"))?.[1] ??
    html.match(new RegExp(`value=["']([^"']+)["'][^>]*name=["']${escaped}["']`, "i"))?.[1] ??
    null
  );
}

function pageTitle(html: string): string {
  return html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim() ?? "";
}

function serviceTicket(html: string): string | null {
  return html.match(/[?&]ticket=(ST-[^"&\s<]+)/i)?.[1] ?? null;
}

function jsValue(html: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return html.match(new RegExp(`(?:var\\s+)?${escaped}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1] ?? "";
}

function classifySignin(html: string): "success" | "mfa" {
  const title = pageTitle(html).toLowerCase();
  const body = html.toLowerCase();
  if (title === "success") return "success";
  if (title.includes("update phone number")) throw new GarminSafeError("phone_update_required");
  if (title.includes("locked") || /status\s*=\s*["']locked/i.test(html)) {
    throw new GarminSafeError("account_locked");
  }
  if (
    title.includes("mfa") ||
    title.includes("multi-factor") ||
    body.includes("loginentermfacode") ||
    jsValue(html, "mfaMethod")
  ) {
    return "mfa";
  }
  if (
    title.includes("invalid") ||
    title.includes("incorrect") ||
    body.includes("invalid credentials")
  ) {
    throw new GarminSafeError("authentication_failed");
  }
  if (body.includes("unable to sign in")) {
    throw new GarminSafeError("account_action_required");
  }
  throw new GarminSafeError("malformed_response");
}

function validOAuth2(value: unknown, now: number): GarminOAuth2Token {
  if (!value || typeof value !== "object") throw new GarminSafeError("malformed_response");
  const token = value as Record<string, unknown>;
  const expiresIn = Number(token.expires_in);
  const refreshExpiresIn = Number(token.refresh_token_expires_in);
  if (
    typeof token.access_token !== "string" ||
    typeof token.refresh_token !== "string" ||
    typeof token.scope !== "string" ||
    (token.token_type !== "Bearer" && token.token_type !== "bearer") ||
    !Number.isSafeInteger(expiresIn) ||
    expiresIn <= 0 ||
    !Number.isSafeInteger(refreshExpiresIn) ||
    refreshExpiresIn <= 0
  ) {
    throw new GarminSafeError("malformed_response");
  }
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    tokenType: "Bearer",
    scope: token.scope,
    expiresAt: now + expiresIn * 1_000,
    refreshExpiresAt: now + refreshExpiresIn * 1_000,
  };
}

function validDiOAuth2(
  value: unknown,
  now: number,
  previousRefreshToken?: string,
): GarminOAuth2Token {
  if (!value || typeof value !== "object") throw new GarminSafeError("malformed_response");
  const token = value as Record<string, unknown>;
  const accessToken = typeof token.access_token === "string" ? token.access_token : "";
  const refreshToken =
    typeof token.refresh_token === "string" ? token.refresh_token : (previousRefreshToken ?? "");
  const payload = jwtPayload(accessToken);
  const expiresIn = Number(token.expires_in);
  const jwtExpiresAt = Number(payload?.exp) * 1_000;
  const expiresAt =
    Number.isSafeInteger(expiresIn) && expiresIn > 0
      ? now + expiresIn * 1_000
      : Number.isSafeInteger(jwtExpiresAt) && jwtExpiresAt > now
        ? jwtExpiresAt
        : 0;
  const refreshExpiresIn = Number(token.refresh_token_expires_in);
  if (
    !accessToken ||
    !refreshToken ||
    (token.token_type !== undefined && `${token.token_type}`.toLowerCase() !== "bearer") ||
    !expiresAt
  ) {
    throw new GarminSafeError("malformed_response");
  }
  return {
    accessToken,
    refreshToken,
    tokenType: "Bearer",
    scope: typeof token.scope === "string" ? token.scope : "",
    expiresAt,
    refreshExpiresAt:
      Number.isSafeInteger(refreshExpiresIn) && refreshExpiresIn > 0
        ? now + refreshExpiresIn * 1_000
        : Number.MAX_SAFE_INTEGER,
  };
}

export class GarminConnectClient {
  readonly fetcher: Fetcher;
  readonly now: () => number;
  readonly nonce: () => string;
  readonly timeoutMs: number;

  constructor(options: GarminClientOptions = {}) {
    this.fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.nonce = options.nonce ?? (() => crypto.randomUUID().replaceAll("-", ""));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async request(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(input, { ...init, signal: controller.signal });
      if (response.status === 429 || response.status === 1015) {
        const retryAfter = Number(response.headers.get("retry-after") ?? 0);
        throw new GarminSafeError("rate_limited", {
          retryAfterSeconds: Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : 3600,
          rateLimitSource: "upstream",
          httpStatus: response.status,
        });
      }
      if (response.status === 408) throw new GarminSafeError("timeout", { httpStatus: 408 });
      if (response.status >= 500) {
        throw new GarminSafeError("upstream_unavailable", { httpStatus: response.status });
      }
      return response;
    } catch (error) {
      if (error instanceof GarminSafeError) throw error;
      if (controller.signal.aborted) throw new GarminSafeError("timeout");
      throw new GarminSafeError("upstream_unavailable", { reason: "fetch failed" });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async browserRequest(
    url: URL,
    jar: CookieJar,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
    headers.set("accept-language", "en-US,en;q=0.9");
    headers.set("user-agent", USER_AGENT);
    const cookie = jar.header();
    if (cookie) headers.set("cookie", cookie);
    const response = await this.request(url, { ...init, headers, redirect: "manual" });
    jar.capture(response.headers);
    return response;
  }

  async beginLogin(email: string, password: string, state: string): Promise<GarminLoginResult> {
    const jar = new CookieJar();
    const embed = new URL(SSO_EMBED);
    embed.search = new URLSearchParams({
      id: "gauth-widget",
      embedWidget: "true",
      gauthHost: SSO_BASE,
    }).toString();
    const embedResponse = await this.browserRequest(embed, jar);
    if (!embedResponse.ok) throw new GarminSafeError("upstream_unavailable");
    await boundedText(embedResponse);

    const signin = new URL(SSO_SIGNIN);
    signin.search = new URLSearchParams({
      id: "gauth-widget",
      embedWidget: "true",
      gauthHost: SSO_EMBED,
      service: SSO_EMBED,
      source: SSO_EMBED,
      redirectAfterAccountLoginUrl: SSO_EMBED,
      redirectAfterAccountCreationUrl: SSO_EMBED,
    }).toString();
    const signinPage = await this.browserRequest(signin, jar, {
      headers: { referer: SSO_EMBED },
    });
    if (!signinPage.ok) throw new GarminSafeError("upstream_unavailable");
    const signinHtml = await boundedText(signinPage);
    const csrf = htmlValue(signinHtml, "_csrf");
    if (!csrf) throw new GarminSafeError("malformed_response");

    const form = new URLSearchParams({
      username: email,
      password,
      embed: "true",
      _csrf: csrf,
    });
    const resultResponse = await this.browserRequest(signin, jar, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: SSO_ORIGIN,
        referer: signin.toString(),
      },
      body: form,
    });
    if (!resultResponse.ok) {
      if (resultResponse.status === 403) throw new GarminSafeError("challenge_required");
      if (resultResponse.status === 401) throw new GarminSafeError("authentication_failed");
      throw new GarminSafeError("upstream_unavailable");
    }
    const resultHtml = await boundedText(resultResponse);
    if (classifySignin(resultHtml) === "mfa") {
      const mfaCsrf = htmlValue(resultHtml, "_csrf");
      if (!mfaCsrf) throw new GarminSafeError("malformed_response");
      await this.requestMfaCode(resultHtml, resultResponse.url || signin.toString(), jar);
      const now = this.now();
      return {
        kind: "mfa",
        continuation: {
          schema: 1,
          owner: "owner",
          state,
          createdAt: now,
          expiresAt: now + 10 * 60 * 1_000,
          cookies: jar.values,
          csrf: mfaCsrf,
          signinUrl: signin.toString(),
          referer: resultResponse.url || signin.toString(),
        },
      };
    }
    const ticket = serviceTicket(resultHtml);
    if (!ticket) throw new GarminSafeError("malformed_response");
    return { kind: "linked", tokens: await this.completeLogin(ticket) };
  }

  async completeMfa(continuation: GarminMfaContinuation, code: string): Promise<GarminTokenRecord> {
    const jar = new CookieJar(continuation.cookies);
    const signin = new URL(continuation.signinUrl);
    if (signin.origin !== SSO_ORIGIN || signin.pathname !== new URL(SSO_SIGNIN).pathname) {
      throw new GarminSafeError("mfa_failed");
    }
    const verifyUrl = new URL(MFA_VERIFY);
    verifyUrl.search = signin.search;
    const response = await this.browserRequest(verifyUrl, jar, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: SSO_ORIGIN,
        referer: continuation.referer,
      },
      body: new URLSearchParams({
        "mfa-code": code,
        embed: "true",
        _csrf: continuation.csrf,
        fromPage: "setupEnterMfaCode",
      }),
    });
    if (!response.ok) {
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new GarminSafeError("mfa_failed");
      }
      throw new GarminSafeError("upstream_unavailable");
    }
    const html = await boundedText(response);
    if (pageTitle(html).toLowerCase() !== "success") throw new GarminSafeError("mfa_failed");
    const ticket = serviceTicket(html);
    if (!ticket) throw new GarminSafeError("mfa_failed");
    return this.completeLogin(ticket);
  }

  private async requestMfaCode(html: string, referer: string, jar: CookieJar): Promise<void> {
    const method = jsValue(html, "mfaMethod").toLowerCase();
    if ((method !== "email" && method !== "sms") || jsValue(html, "codeSentTo")) return;
    const customerGuid = jsValue(html, "customerGuid");
    const locale = jsValue(html, "locale");
    if (!customerGuid || !locale) throw new GarminSafeError("malformed_response");
    const url = new URL(MFA_REQUEST_CODE);
    const clientId = jsValue(html, "clientId");
    if (clientId) url.searchParams.set("clientId", clientId);
    const headers = new Headers({
      accept: "application/json, text/plain, */*",
      "content-type": "application/json",
      referer,
      "user-agent": USER_AGENT,
    });
    const cookie = jar.header();
    if (cookie) headers.set("cookie", cookie);
    const response = await this.request(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ customerGuid, mfaMethod: jsValue(html, "mfaMethod"), locale }),
    });
    jar.capture(response.headers);
    if (!response.ok) throw new GarminSafeError("upstream_unavailable");
    await boundedText(response);
  }

  private async exchangeServiceTicket(
    ticket: string,
    serviceUrl: string,
  ): Promise<{ diClientId: string; oauth2: GarminOAuth2Token }> {
    for (const clientId of DI_CLIENT_IDS) {
      const response = await this.request(DI_TOKEN_URL, {
        method: "POST",
        headers: nativeHeaders({
          authorization: `Basic ${btoa(`${clientId}:`)}`,
          accept: "application/json,text/html;q=0.9,*/*;q=0.8",
          "content-type": "application/x-www-form-urlencoded",
          "cache-control": "no-cache",
        }),
        body: new URLSearchParams({
          client_id: clientId,
          service_ticket: ticket,
          grant_type: DI_GRANT_TYPE,
          service_url: serviceUrl,
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(await boundedText(response));
      } catch (error) {
        if (error instanceof GarminSafeError && error.code !== "malformed_response") throw error;
        continue;
      }
      try {
        const oauth2 = validDiOAuth2(value, this.now());
        const diClientId = resolveDiClientId(oauth2.accessToken, clientId);
        return { diClientId, oauth2 };
      } catch (error) {
        if (error instanceof GarminSafeError && error.code !== "malformed_response") throw error;
      }
    }
    throw new GarminSafeError("protocol_changed");
  }

  private async refreshDi(record: GarminTokenRecord): Promise<GarminTokenRecord> {
    const clientId = record.diClientId;
    if (!clientId || !DI_CLIENT_IDS.includes(clientId as DiClientId)) {
      throw new GarminSafeError("reauth_required");
    }
    const response = await this.request(DI_TOKEN_URL, {
      method: "POST",
      headers: nativeHeaders({
        authorization: `Basic ${btoa(`${clientId}:`)}`,
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "cache-control": "no-cache",
      }),
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: record.oauth2.refreshToken,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new GarminSafeError("reauth_required");
      }
      throw new GarminSafeError("upstream_unavailable", { httpStatus: response.status });
    }
    let value: unknown;
    try {
      value = JSON.parse(await boundedText(response));
    } catch (error) {
      if (error instanceof GarminSafeError) throw error;
      throw new GarminSafeError("malformed_response");
    }
    const oauth2 = validDiOAuth2(value, this.now(), record.oauth2.refreshToken);
    const diClientId = resolveDiClientId(oauth2.accessToken, clientId as DiClientId);
    return { ...record, updatedAt: this.now(), diClientId, oauth2 };
  }

  private async consumer(): Promise<OAuthConsumer> {
    const response = await this.request(OAUTH_CONSUMER_URL, {
      headers: { accept: "application/json", "user-agent": OAUTH_USER_AGENT },
    });
    if (!response.ok) throw new GarminSafeError("upstream_unavailable");
    let value: unknown;
    try {
      value = JSON.parse(await boundedText(response));
    } catch (error) {
      if (error instanceof GarminSafeError) throw error;
      throw new GarminSafeError("malformed_response");
    }
    if (
      !value ||
      typeof value !== "object" ||
      typeof (value as Record<string, unknown>).consumer_key !== "string" ||
      typeof (value as Record<string, unknown>).consumer_secret !== "string"
    ) {
      throw new GarminSafeError("malformed_response");
    }
    const object = value as Record<string, unknown>;
    return { key: object.consumer_key as string, secret: object.consumer_secret as string };
  }

  private async exchange(
    oauth1: GarminOAuth1Token,
    consumer: OAuthConsumer,
    login: boolean,
  ): Promise<GarminOAuth2Token> {
    const url = new URL(`${OAUTH_BASE}/exchange/user/2.0`);
    const body = new URLSearchParams();
    if (login) body.set("audience", "GARMIN_CONNECT_MOBILE_ANDROID_DI");
    if (oauth1.mfaToken) body.set("mfa_token", oauth1.mfaToken);
    const authorization = await oauthAuthorization(
      "POST",
      url,
      consumer,
      oauth1,
      body,
      Math.floor(this.now() / 1_000),
      this.nonce(),
    );
    const response = await this.request(url, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": OAUTH_USER_AGENT,
      },
      body,
    });
    if (!response.ok) {
      throw new GarminSafeError("reauth_required");
    }
    try {
      return validOAuth2(JSON.parse(await boundedText(response)), this.now());
    } catch (error) {
      if (error instanceof GarminSafeError) throw error;
      throw new GarminSafeError("malformed_response");
    }
  }

  private async verify(oauth2: GarminOAuth2Token, mode: "di" | "legacy" = "legacy"): Promise<void> {
    const isDi = mode === "di";
    const response = await this.request(PROFILE_URL, {
      headers: isDi
        ? nativeHeaders({
            authorization: `Bearer ${oauth2.accessToken}`,
            accept: "application/json",
          })
        : { authorization: `Bearer ${oauth2.accessToken}`, accept: "application/json" },
    });
    if (!response.ok) {
      throw new GarminSafeError(
        isDi && (response.status === 401 || response.status === 403)
          ? "protocol_changed"
          : "reauth_required",
      );
    }
    try {
      const profile = JSON.parse(await boundedText(response)) as unknown;
      if (!profile || typeof profile !== "object") throw new GarminSafeError("malformed_response");
    } catch (error) {
      if (error instanceof GarminSafeError) throw error;
      throw new GarminSafeError("malformed_response");
    }
  }

  private async completeLogin(ticket: string): Promise<GarminTokenRecord> {
    const { diClientId, oauth2 } = await this.exchangeServiceTicket(ticket, SSO_EMBED);
    await this.verify(oauth2, "di");
    const now = this.now();
    return { schema: 1, owner: "owner", createdAt: now, updatedAt: now, diClientId, oauth2 };
  }

  async refresh(record: GarminTokenRecord): Promise<GarminTokenRecord> {
    if (record.diClientId) {
      const refreshed = await this.refreshDi(record);
      await this.verify(refreshed.oauth2, "di");
      return refreshed;
    }
    if (!record.oauth1) throw new GarminSafeError("reauth_required");
    const consumer = await this.consumer();
    const oauth2 = await this.exchange(record.oauth1, consumer, false);
    await this.verify(oauth2);
    return { ...record, updatedAt: this.now(), oauth2 };
  }

  async authenticatedGet(record: GarminTokenRecord, path: string): Promise<Response> {
    return this.authenticatedRequest(record, path);
  }

  async authenticatedRequest(
    record: GarminTokenRecord,
    path: string,
    method = "GET",
    body?: object,
  ): Promise<Response> {
    const url = new URL(path, API_ORIGIN);
    if (url.origin !== API_ORIGIN || url.protocol !== "https:") {
      throw new GarminSafeError("upstream_unavailable");
    }
    const headers = {
      authorization: `Bearer ${record.oauth2.accessToken}`,
      accept: "application/json",
      ...(body ? { "content-type": "application/json" } : {}),
    };
    return withGarminDiagnosticStage("API request", async () => {
      const response = await this.request(url, {
        method,
        ...(body ? { body: JSON.stringify(body) } : {}),
        headers: record.diClientId ? nativeHeaders(headers) : headers,
        redirect: "manual",
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        throw new GarminSafeError("upstream_unavailable", {
          reason: "redirect rejected",
          httpStatus: response.status,
        });
      }
      return response;
    });
  }
}

export const GARMIN_ENDPOINTS = {
  ssoEmbed: SSO_EMBED,
  ssoSignin: SSO_SIGNIN,
  mfaVerify: MFA_VERIFY,
  mfaRequestCode: MFA_REQUEST_CODE,
  consumer: OAUTH_CONSUMER_URL,
  oauthExchange: `${OAUTH_BASE}/exchange/user/2.0`,
  diToken: DI_TOKEN_URL,
  profile: PROFILE_URL,
} as const;
