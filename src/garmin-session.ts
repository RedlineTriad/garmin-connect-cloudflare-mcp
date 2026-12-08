import { GarminConnectClient } from "./garmin-client";
import { GarminSafeError, withGarminDiagnosticStage } from "./garmin-errors";
import { loadGarminTokens, saveGarminTokens, type GarminTokenRecord } from "./garmin-storage";

export interface GarminSessionEnv {
  GARMIN_KV: KVNamespace;
  GARMIN_TOKEN_ENCRYPTION_KEY: string;
}

function ensureEncryptionSecret(env: GarminSessionEnv): void {
  if (typeof env.GARMIN_TOKEN_ENCRYPTION_KEY !== "string") {
    throw new GarminSafeError("invalid_configuration");
  }
}

export async function loadVerifiedGarminSession(env: GarminSessionEnv): Promise<GarminTokenRecord> {
  ensureEncryptionSecret(env);
  const tokens = await withGarminDiagnosticStage("session read", () =>
    loadGarminTokens(env.GARMIN_KV, env.GARMIN_TOKEN_ENCRYPTION_KEY),
  );
  if (!tokens) throw new GarminSafeError("not_linked");
  return tokens;
}

async function refreshAndPersist(
  env: GarminSessionEnv,
  client: GarminConnectClient,
  tokens: GarminTokenRecord,
): Promise<GarminTokenRecord> {
  const refreshed = await withGarminDiagnosticStage("token refresh", () => client.refresh(tokens));
  await withGarminDiagnosticStage("session save", () =>
    saveGarminTokens(env.GARMIN_KV, env.GARMIN_TOKEN_ENCRYPTION_KEY, refreshed),
  );
  return refreshed;
}

function mapApiStatus(response: Response): never {
  const diagnostic = { stage: "API request", httpStatus: response.status } as const;
  if (response.status === 401 || response.status === 403) {
    throw new GarminSafeError("reauth_required", diagnostic);
  }
  if (response.status === 429 || response.status === 1015) {
    const retryAfter = Number(response.headers.get("retry-after") ?? 0);
    throw new GarminSafeError("rate_limited", {
      ...diagnostic,
      retryAfterSeconds: Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : 3600,
    });
  }
  if (response.status === 404) throw new GarminSafeError("not_found", diagnostic);
  if (response.status >= 500) throw new GarminSafeError("upstream_unavailable", diagnostic);
  throw new GarminSafeError("malformed_response", diagnostic);
}

export async function garminAuthenticatedGet(
  env: GarminSessionEnv,
  path: string,
  client = new GarminConnectClient(),
): Promise<Response> {
  let tokens = await loadVerifiedGarminSession(env);
  let refreshed = false;
  if (tokens.oauth2.expiresAt <= Date.now() + 30_000) {
    tokens = await refreshAndPersist(env, client, tokens);
    refreshed = true;
  }
  let response = await client.authenticatedGet(tokens, path);
  if (response.status === 401 && !refreshed) {
    tokens = await refreshAndPersist(env, client, tokens);
    response = await client.authenticatedGet(tokens, path);
  }
  if (!response.ok) mapApiStatus(response);
  return response;
}

export async function garminAuthenticatedMutation(
  env: GarminSessionEnv,
  path: string,
  method: "POST" | "PUT" | "DELETE",
  body?: object,
): Promise<Response> {
  const client = new GarminConnectClient();
  let tokens = await loadVerifiedGarminSession(env);
  if (tokens.oauth2.expiresAt <= Date.now() + 30_000)
    tokens = await refreshAndPersist(env, client, tokens);
  // A failed or interrupted write may already have applied. Leave retries to the caller.
  const response = await client.authenticatedRequest(tokens, path, method, body);
  if (response.status === 400 || response.status === 409) {
    throw new GarminSafeError("invalid_input", {
      stage: "API request",
      httpStatus: response.status,
    });
  }
  if (!response.ok) mapApiStatus(response);
  return response;
}
