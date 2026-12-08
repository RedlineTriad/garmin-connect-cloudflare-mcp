import {
  AuthorizationError,
  type AuthRequest,
  CimdFetchError,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";

import { isSupportedScope, mcpResource, REQUIRED_MCP_SCOPE } from "./oauth-policy";

import { OWNER_PAGE_CSS } from "./owner-page.css";

export const FORM_LIMIT_BYTES = 8_192;
const OWNER_USER_ID = "owner";
export const SESSION_COOKIE = "garmin_owner_session";
export const LOGIN_CSRF_COOKIE = "garmin_login_csrf";
export const SESSION_TTL_SECONDS = 8 * 60 * 60;

export interface AuthEnv {
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_PASSWORD: string;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);

  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }

  return difference === 0;
}

export async function timingSafeEqual(left: string, right: string): Promise<boolean> {
  const [leftDigest, rightDigest] = await Promise.all([digest(left), digest(right)]);
  return equalBytes(leftDigest, rightDigest);
}

export async function sign(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return base64Url(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))),
  );
}

export function cookies(request: Request): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of request.headers.get("cookie")?.split(";") ?? []) {
    const separator = entry.indexOf("=");
    if (separator > 0) {
      result.set(entry.slice(0, separator).trim(), entry.slice(separator + 1).trim());
    }
  }
  return result;
}

export function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

export function clearCookie(name: string): string {
  return setCookie(name, "", 0);
}

export async function createOwnerSession(secret: string): Promise<string> {
  const payload = `${Math.floor(Date.now() / 1_000)}.${randomToken()}`;
  return `${payload}.${await sign(payload, secret)}`;
}

export async function hasValidOwnerSession(request: Request, secret: string): Promise<boolean> {
  const value = cookies(request).get(SESSION_COOKIE);
  if (!value) return false;

  const parts = value.split(".");
  if (parts.length !== 3) return false;
  const [issuedAtText, nonce, signature] = parts;
  if (!issuedAtText || !nonce || !signature) return false;

  const issuedAt = Number(issuedAtText);
  const now = Math.floor(Date.now() / 1_000);
  if (
    !Number.isSafeInteger(issuedAt) ||
    issuedAt > now + 60 ||
    now - issuedAt > SESSION_TTL_SECONDS
  ) {
    return false;
  }

  return timingSafeEqual(signature, await sign(`${issuedAtText}.${nonce}`, secret));
}

export function securePage(title: string, content: string, status = 200): Response {
  const nonce = randomToken();
  const safeTitle = escapeHtml(title);
  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex">
    <title>${safeTitle} · Garmin Cloud MCP</title>
    <style nonce="${nonce}">${OWNER_PAGE_CSS}</style>
  </head>
  <body>
    <main>
      <p class="service">Garmin Cloud MCP</p>
      <h1>${safeTitle}</h1>
      ${content}
    </main>
  </body>
</html>`,
    {
      status,
      headers: {
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    },
  );
}

function formAction(request: Request): string {
  const url = new URL(request.url);
  return `${url.pathname}${url.search}`;
}

export async function readBoundedForm(request: Request): Promise<URLSearchParams | null> {
  if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    return null;
  }

  const declaredLengthText = request.headers.get("content-length");
  if (declaredLengthText !== null) {
    const declaredLength = Number(declaredLengthText);
    if (
      !Number.isSafeInteger(declaredLength) ||
      declaredLength < 0 ||
      declaredLength > FORM_LIMIT_BYTES
    ) {
      return null;
    }
  }
  if (!request.body) return new URLSearchParams();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > FORM_LIMIT_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new URLSearchParams(new TextDecoder().decode(body));
}

function oauthErrorRedirect(
  redirectUri: string,
  code: string,
  description: string,
  state?: string,
  issuer?: string,
): Response {
  const redirect = new URL(redirectUri);
  redirect.searchParams.set("error", code);
  redirect.searchParams.set("error_description", description);
  if (state) redirect.searchParams.set("state", state);
  if (issuer) redirect.searchParams.set("iss", issuer);
  return Response.redirect(redirect.toString(), 302);
}

function requestErrorRedirect(
  authRequest: AuthRequest,
  code: string,
  description: string,
): Response {
  return oauthErrorRedirect(
    authRequest.redirectUri,
    code,
    description,
    authRequest.state,
    authRequest.issuer,
  );
}

function authorizationError(error: AuthorizationError): Response {
  if (!error.redirectUri)
    return securePage("Authorization failed", "<p>The authorization request is invalid.</p>");
  return oauthErrorRedirect(
    error.redirectUri,
    error.code,
    error.description,
    error.state,
    error.issuer,
  );
}

function validateAuthorizationRequest(request: Request, authRequest: AuthRequest): Response | null {
  if (
    authRequest.scope.length === 0 ||
    !authRequest.scope.includes(REQUIRED_MCP_SCOPE) ||
    authRequest.scope.some((scope) => !isSupportedScope(scope))
  ) {
    return requestErrorRedirect(
      authRequest,
      "invalid_scope",
      "The requested scope is not supported.",
    );
  }

  if (!authRequest.codeChallenge || authRequest.codeChallengeMethod !== "S256") {
    return requestErrorRedirect(authRequest, "invalid_request", "S256 PKCE is required.");
  }

  const expectedResource = mcpResource(new URL(request.url).origin);
  if (authRequest.resource !== expectedResource) {
    return requestErrorRedirect(
      authRequest,
      "invalid_target",
      "The requested resource is invalid.",
    );
  }

  return null;
}

export function renderOwnerLoginForm(action: string, lead = "", error = false): Response {
  const csrf = randomToken();
  const response = securePage(
    "Owner sign in",
    `${error ? '<p class="notice error" role="alert">Unable to sign in. Check the owner password and try again.</p>' : ""}${lead}<form method="post" action="${escapeHtml(action)}"><input type="hidden" name="action" value="owner-login"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label>Owner password<input name="password" type="password" autocomplete="current-password" required maxlength="512"></label><button type="submit">Sign in</button></form>`,
  );
  response.headers.append("set-cookie", setCookie(LOGIN_CSRF_COOKIE, csrf, 10 * 60));
  return response;
}

export async function ownerLoginIsValid(
  request: Request,
  form: URLSearchParams,
  secret: string,
): Promise<boolean> {
  const cookieCsrf = cookies(request).get(LOGIN_CSRF_COOKIE) ?? "";
  const csrfValid =
    cookieCsrf.length > 0 && (await timingSafeEqual(cookieCsrf, form.get("csrf") ?? ""));
  const passwordValid = await timingSafeEqual(form.get("password") ?? "", secret);
  return csrfValid && passwordValid;
}

export async function createOwnerLoginRedirect(
  location: string,
  secret: string,
): Promise<Response> {
  const response = new Response(null, {
    status: 303,
    headers: { location, "cache-control": "no-store" },
  });
  response.headers.append(
    "set-cookie",
    setCookie(SESSION_COOKIE, await createOwnerSession(secret), SESSION_TTL_SECONDS),
  );
  response.headers.append("set-cookie", clearCookie(LOGIN_CSRF_COOKIE));
  return response;
}

async function renderConsent(
  request: Request,
  authRequest: AuthRequest,
  helpers: OAuthHelpers,
  secret: string,
): Promise<Response> {
  const client = await helpers.lookupClient(authRequest.clientId);
  if (!client)
    return securePage("Authorization failed", "<p>The authorization request is invalid.</p>");
  const session = cookies(request).get(SESSION_COOKIE) ?? "";
  const csrf = await sign(`consent:${session}:${formAction(request)}`, secret);
  const scopeItems = authRequest.scope
    .map((scope) => `<li><code>${escapeHtml(scope)}</code></li>`)
    .join("");
  return securePage(
    "Authorize access",
    `<p><strong>${escapeHtml(client.clientName ?? "MCP client")}</strong> is requesting these scopes:</p><ul>${scopeItems}</ul><form method="post" action="${escapeHtml(formAction(request))}"><input type="hidden" name="action" value="consent"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="actions"><button name="decision" value="approve" type="submit">Authorize</button><button class="secondary" name="decision" value="deny" type="submit">Deny</button></div></form>`,
  );
}

export async function handleAuthorize(request: Request, env: AuthEnv): Promise<Response> {
  if (typeof env.OWNER_PASSWORD !== "string" || env.OWNER_PASSWORD.length < 16) {
    return securePage(
      "Authorization unavailable",
      "<p>Owner authentication is not configured.</p>",
      503,
    );
  }

  let authRequest: AuthRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (error) {
    if (error instanceof AuthorizationError) return authorizationError(error);
    if (error instanceof CimdFetchError) {
      return securePage("Authorization failed", "<p>The client registration is invalid.</p>", 400);
    }
    throw error;
  }

  const validationError = validateAuthorizationRequest(request, authRequest);
  if (validationError) return validationError;

  const signedIn = await hasValidOwnerSession(request, env.OWNER_PASSWORD);
  if (request.method === "GET") {
    return signedIn
      ? renderConsent(request, authRequest, env.OAUTH_PROVIDER, env.OWNER_PASSWORD)
      : renderOwnerLoginForm(formAction(request));
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const form = await readBoundedForm(request);
  if (!form)
    return securePage("Authorization failed", "<p>The request could not be processed.</p>");

  if (form.get("action") === "owner-login" || form.get("action") === "login") {
    if (!(await ownerLoginIsValid(request, form, env.OWNER_PASSWORD))) {
      return renderOwnerLoginForm(formAction(request), "", true);
    }
    return createOwnerLoginRedirect(formAction(request), env.OWNER_PASSWORD);
  }

  if (form.get("action") !== "consent" || !signedIn) {
    return securePage("Authorization failed", "<p>The request could not be processed.</p>");
  }

  const session = cookies(request).get(SESSION_COOKIE) ?? "";
  const expectedCsrf = await sign(`consent:${session}:${formAction(request)}`, env.OWNER_PASSWORD);
  if (!(await timingSafeEqual(form.get("csrf") ?? "", expectedCsrf))) {
    return securePage("Authorization failed", "<p>The request could not be processed.</p>");
  }

  if (form.get("decision") !== "approve") {
    return requestErrorRedirect(authRequest, "access_denied", "The owner denied the request.");
  }

  const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  if (!client)
    return securePage("Authorization failed", "<p>The authorization request is invalid.</p>");
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: OWNER_USER_ID,
    metadata: { clientName: client.clientName },
    scope: authRequest.scope,
    props: { owner: true },
  });
  return Response.redirect(redirectTo, 302);
}
