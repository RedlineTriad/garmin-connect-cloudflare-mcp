import {
  cookies,
  createOwnerLoginRedirect,
  escapeHtml,
  hasValidOwnerSession,
  ownerLoginIsValid,
  randomToken,
  readBoundedForm,
  renderOwnerLoginForm,
  securePage,
  SESSION_COOKIE,
  sign,
  timingSafeEqual,
} from "./auth";
import { GarminConnectClient } from "./garmin-client";
import { asGarminSafeError, GarminSafeError } from "./garmin-errors";
import {
  armMfaContinuation,
  claimMfaContinuation,
  resetMfaContinuation,
} from "./garmin-mfa-coordinator";
import {
  clearGarminRateLimit,
  clearGarminState,
  deleteMfaContinuation,
  loadMfaContinuation,
  loadGarminTokens,
  loadRateLimit,
  saveGarminTokens,
  saveMfaContinuation,
  saveRateLimit,
  type GarminRateLimitState,
} from "./garmin-storage";

const RATE_WINDOW_MS = 15 * 60 * 1_000;
const RATE_FAILURE_DELAYS_MS = [5_000, 30_000, 2 * 60 * 1_000] as const;

export interface GarminRouteEnv {
  OWNER_PASSWORD: string;
  GARMIN_KV: KVNamespace;
  GARMIN_MFA_COORDINATOR: DurableObjectNamespace;
  GARMIN_TOKEN_ENCRYPTION_KEY: string;
}

function redirectToGarmin(): Response {
  return new Response(null, {
    status: 303,
    headers: { location: "/garmin", "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

async function ownerCsrf(request: Request, secret: string): Promise<string> {
  return sign(`garmin:${cookies(request).get(SESSION_COOKIE) ?? ""}`, secret);
}

async function validOwnerCsrf(request: Request, secret: string, value: string): Promise<boolean> {
  return timingSafeEqual(value, await ownerCsrf(request, secret));
}

function renderOwnerLogin(error = false): Response {
  const response = renderOwnerLoginForm(
    "/garmin",
    "<p>Sign in to manage the personal Garmin account link.</p>",
    error,
  );
  return error ? new Response(response.body, { status: 401, headers: response.headers }) : response;
}

async function renderStatus(request: Request, env: GarminRouteEnv, notice = "") {
  let tokens;
  try {
    tokens = await loadGarminTokens(env.GARMIN_KV, env.GARMIN_TOKEN_ENCRYPTION_KEY);
  } catch {
    const csrf = await ownerCsrf(request, env.OWNER_PASSWORD);
    return securePage(
      "Garmin account unavailable",
      `<p>Garmin account state could not be read safely. Restore the previous encryption key or unlink and link again.</p><form method="post" action="/garmin"><input type="hidden" name="action" value="unlink"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit">Discard unreadable Garmin state</button></form>`,
      503,
    );
  }
  const csrf = await ownerCsrf(request, env.OWNER_PASSWORD);
  const status = tokens
    ? `<p><strong>Linked.</strong> Tokens were verified with Garmin.</p><dl><dt>Linked</dt><dd>${escapeHtml(new Date(tokens.createdAt).toISOString())}</dd><dt>Last refreshed</dt><dd>${escapeHtml(new Date(tokens.updatedAt).toISOString())}</dd></dl><form method="post" action="/garmin"><input type="hidden" name="action" value="unlink"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit">Unlink Garmin</button></form>`
    : `<p><strong>Not linked.</strong></p><form method="post" action="/garmin"><input type="hidden" name="action" value="link"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label>Garmin email <input name="email" type="email" autocomplete="username" required maxlength="320"></label><label>Garmin password <input name="password" type="password" autocomplete="current-password" required maxlength="512"></label><button type="submit">Link Garmin</button></form>`;
  return securePage(
    "Garmin account",
    `${notice ? `<p role="status">${escapeHtml(notice)}</p>` : ""}${status}<p>This integration uses Garmin's unofficial private API and may stop working without notice.</p>`,
  );
}

function renderMfa(request: Request, state: string, secret: string): Promise<Response> {
  return ownerCsrf(request, secret).then((csrf) =>
    securePage(
      "Garmin verification",
      `<p>Enter the multi-factor code Garmin sent or generated. This continuation expires in ten minutes and can be used once.</p><form method="post" action="/garmin"><input type="hidden" name="action" value="mfa"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="state" value="${escapeHtml(state)}"><label>Verification code <input name="code" inputmode="numeric" autocomplete="one-time-code" required minlength="4" maxlength="12"></label><button type="submit">Verify and link</button></form>`,
    ),
  );
}

async function requireRateAllowance(kv: KVNamespace, now: number): Promise<void> {
  const state = await loadRateLimit(kv);
  if (state && state.blockedUntil > now) {
    throw new GarminSafeError("rate_limited", {
      retryAfterSeconds: Math.max(1, Math.ceil((state.blockedUntil - now) / 1_000)),
      diagnosticCode: "GS-L",
      rateLimitSource: "local",
    });
  }
}

async function recordFailure(kv: KVNamespace, error: GarminSafeError, now: number): Promise<void> {
  const previous = await loadRateLimit(kv);
  const inWindow = previous && now - previous.windowStartedAt <= RATE_WINDOW_MS;
  const failures = inWindow ? previous.failures + 1 : 1;
  const delay =
    error.code === "rate_limited"
      ? Math.max(60 * 60 * 1_000, (error.retryAfterSeconds ?? 0) * 1_000)
      : failures >= 3
        ? RATE_WINDOW_MS
        : (RATE_FAILURE_DELAYS_MS[Math.min(failures - 1, RATE_FAILURE_DELAYS_MS.length - 1)] ??
          RATE_WINDOW_MS);
  const state: GarminRateLimitState = {
    schema: 1,
    owner: "owner",
    failures,
    windowStartedAt: inWindow ? previous.windowStartedAt : now,
    blockedUntil: now + delay,
  };
  await saveRateLimit(kv, state);
}

async function handleOwnerLogin(
  request: Request,
  env: GarminRouteEnv,
  form: URLSearchParams,
): Promise<Response> {
  if (!(await ownerLoginIsValid(request, form, env.OWNER_PASSWORD))) return renderOwnerLogin(true);
  return createOwnerLoginRedirect("/garmin", env.OWNER_PASSWORD);
}

function configurationReady(env: GarminRouteEnv): boolean {
  return (
    typeof env.OWNER_PASSWORD === "string" &&
    env.OWNER_PASSWORD.length >= 16 &&
    typeof env.GARMIN_TOKEN_ENCRYPTION_KEY === "string" &&
    env.GARMIN_TOKEN_ENCRYPTION_KEY.startsWith("v1:")
  );
}

function errorResponse(request: Request, env: GarminRouteEnv, error: unknown): Promise<Response> {
  const safe = asGarminSafeError(error);
  const notice = `${safe.message}${safe.diagnosticCode ? ` Reference ${safe.diagnosticCode}.` : ""}`;
  return renderStatus(request, env, notice).then((response) => {
    const status = safe.code === "rate_limited" ? 429 : 400;
    const body = response.body;
    const result = new Response(body, { status, headers: response.headers });
    if (safe.retryAfterSeconds) result.headers.set("retry-after", `${safe.retryAfterSeconds}`);
    return result;
  });
}

async function handleGarminRoutesInternal(
  request: Request,
  env: GarminRouteEnv,
  client = new GarminConnectClient(),
): Promise<Response> {
  if (!configurationReady(env)) {
    return securePage(
      "Garmin linking unavailable",
      "<p>Garmin account linking is not configured.</p>",
      503,
    );
  }
  if (new URL(request.url).protocol !== "https:") {
    return securePage("HTTPS required", "<p>Garmin account linking requires HTTPS.</p>", 400);
  }

  const signedIn = await hasValidOwnerSession(request, env.OWNER_PASSWORD);
  if (request.method === "GET") return signedIn ? renderStatus(request, env) : renderOwnerLogin();
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const form = await readBoundedForm(request);
  if (!form) return securePage("Garmin account", "<p>The request could not be processed.</p>", 400);
  if (form.get("action") === "owner-login") return handleOwnerLogin(request, env, form);
  if (!signedIn) return renderOwnerLogin(true);
  if (!(await validOwnerCsrf(request, env.OWNER_PASSWORD, form.get("csrf") ?? ""))) {
    return securePage("Garmin account", "<p>The request could not be processed.</p>", 400);
  }

  const action = form.get("action");
  if (action === "unlink") {
    await clearGarminState(env.GARMIN_KV);
    await resetMfaContinuation(env.GARMIN_MFA_COORDINATOR).catch(() => undefined);
    return redirectToGarmin();
  }

  const now = Date.now();
  try {
    await requireRateAllowance(env.GARMIN_KV, now);
    if (action === "link") {
      const email = form.get("email") ?? "";
      const password = form.get("password") ?? "";
      if (email.length < 3 || email.length > 320 || password.length < 1 || password.length > 512) {
        throw new GarminSafeError("authentication_failed");
      }
      const state = randomToken();
      const result = await client.beginLogin(email, password, state);
      if (result.kind === "mfa") {
        await saveMfaContinuation(
          env.GARMIN_KV,
          env.GARMIN_TOKEN_ENCRYPTION_KEY,
          result.continuation,
        );
        await armMfaContinuation(env.GARMIN_MFA_COORDINATOR, state, result.continuation.expiresAt);
        return renderMfa(request, state, env.OWNER_PASSWORD);
      }
      await saveGarminTokens(env.GARMIN_KV, env.GARMIN_TOKEN_ENCRYPTION_KEY, result.tokens);
      await deleteMfaContinuation(env.GARMIN_KV);
      await resetMfaContinuation(env.GARMIN_MFA_COORDINATOR).catch(() => undefined);
      await clearGarminRateLimit(env.GARMIN_KV);
      return redirectToGarmin();
    }
    if (action === "mfa") {
      const code = form.get("code") ?? "";
      const state = form.get("state") ?? "";
      if (!/^[A-Za-z0-9]{4,12}$/.test(code) || state.length < 32 || state.length > 64) {
        throw new GarminSafeError("mfa_failed");
      }
      const continuation = await loadMfaContinuation(
        env.GARMIN_KV,
        env.GARMIN_TOKEN_ENCRYPTION_KEY,
        state,
        now,
      );
      if (
        !(await claimMfaContinuation(env.GARMIN_MFA_COORDINATOR, state, continuation.expiresAt))
      ) {
        throw new GarminSafeError("mfa_failed");
      }
      await deleteMfaContinuation(env.GARMIN_KV);
      const tokens = await client.completeMfa(continuation, code);
      await saveGarminTokens(env.GARMIN_KV, env.GARMIN_TOKEN_ENCRYPTION_KEY, tokens);
      await resetMfaContinuation(env.GARMIN_MFA_COORDINATOR).catch(() => undefined);
      await clearGarminRateLimit(env.GARMIN_KV);
      return redirectToGarmin();
    }
    return securePage("Garmin account", "<p>The request could not be processed.</p>", 400);
  } catch (error) {
    const safe = asGarminSafeError(error);
    if (safe.diagnosticCode) {
      console.warn(`[DEBUG-garmin-signin] code=${safe.diagnosticCode} class=${safe.code}`);
    }
    if (
      safe.code === "authentication_failed" ||
      safe.code === "mfa_failed" ||
      (safe.code === "rate_limited" && safe.rateLimitSource !== "local")
    ) {
      await recordFailure(env.GARMIN_KV, safe, now);
    }
    return errorResponse(request, env, safe);
  }
}

export async function handleGarminRoutes(
  request: Request,
  env: GarminRouteEnv,
  client = new GarminConnectClient(),
): Promise<Response> {
  const response = await handleGarminRoutesInternal(request, env, client);
  response.headers.set("cache-control", "no-store");
  response.headers.set(
    "content-security-policy",
    "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  response.headers.set("referrer-policy", "no-referrer");
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("x-frame-options", "DENY");
  return response;
}
