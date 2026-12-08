export type GarminErrorCode =
  | "authentication_failed"
  | "account_locked"
  | "phone_update_required"
  | "account_action_required"
  | "challenge_required"
  | "mfa_required"
  | "mfa_failed"
  | "rate_limited"
  | "timeout"
  | "upstream_unavailable"
  | "protocol_changed"
  | "malformed_response"
  | "invalid_input"
  | "not_found"
  | "reauth_required"
  | "response_too_large"
  | "not_linked"
  | "storage_unavailable"
  | "invalid_configuration";

const SAFE_MESSAGES: Record<GarminErrorCode, string> = {
  authentication_failed: "Garmin sign-in was not accepted.",
  account_locked: "Garmin requires account recovery before linking can continue.",
  phone_update_required: "Garmin requires an account update before linking can continue.",
  account_action_required: "Garmin requires an account action before linking can continue.",
  challenge_required:
    "Garmin requires an interactive sign-in challenge before linking can continue.",
  mfa_required: "Garmin multi-factor authentication is required.",
  mfa_failed: "Garmin could not verify that code.",
  rate_limited: "Garmin sign-in is temporarily limited. Please wait before trying again.",
  timeout: "Garmin did not respond in time.",
  upstream_unavailable: "Garmin is temporarily unavailable.",
  protocol_changed: "Garmin sign-in protocol changed and this integration must be updated.",
  malformed_response: "Garmin returned an unexpected response.",
  invalid_input: "The Garmin tool input is invalid.",
  not_found: "Garmin could not find the requested data.",
  reauth_required: "Garmin authorization has expired. Relink the account at /garmin.",
  response_too_large: "The Garmin response exceeded the safe output limit.",
  not_linked: "No verified Garmin account is linked.",
  storage_unavailable: "Garmin account state could not be read safely.",
  invalid_configuration: "Garmin account linking is not configured.",
};

type GarminDiagnosticStage =
  | "session read"
  | "token refresh"
  | "session save"
  | "API request"
  | "profile lookup"
  | "write response";
type GarminDiagnosticReason = "fetch failed" | "redirect rejected";

export class GarminSafeError extends Error {
  readonly code: GarminErrorCode;
  readonly retryAfterSeconds?: number;
  readonly rateLimitSource?: "local" | "upstream";
  readonly stage: GarminDiagnosticStage | undefined;
  readonly reason: GarminDiagnosticReason | undefined;
  readonly httpStatus: number | undefined;

  constructor(
    code: GarminErrorCode,
    options: {
      retryAfterSeconds?: number;
      rateLimitSource?: "local" | "upstream";
      stage?: GarminDiagnosticStage;
      reason?: GarminDiagnosticReason | undefined;
      httpStatus?: number | undefined;
    } = {},
  ) {
    super(SAFE_MESSAGES[code]);
    this.name = "GarminSafeError";
    this.code = code;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
    if (options.rateLimitSource !== undefined) {
      this.rateLimitSource = options.rateLimitSource;
    }
    this.stage = options.stage;
    this.reason = options.reason;
    this.httpStatus = options.httpStatus;
  }
}

export function asGarminSafeError(error: unknown): GarminSafeError {
  return error instanceof GarminSafeError ? error : new GarminSafeError("upstream_unavailable");
}

export async function withGarminDiagnosticStage<T>(
  stage: GarminDiagnosticStage,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const safe = asGarminSafeError(error);
    if ((safe.code !== "upstream_unavailable" && safe.code !== "timeout") || safe.stage) throw safe;
    throw new GarminSafeError(safe.code, {
      stage,
      reason: safe.reason,
      httpStatus: safe.httpStatus,
    });
  }
}

export function garminReadErrorText(error: GarminSafeError): string {
  if (error.code !== "upstream_unavailable" || !error.stage) return error.message;
  return `${error.message} ${garminErrorDiagnostic(error)}`;
}

export function garminErrorDiagnostic(error: GarminSafeError, includeCode = false): string {
  const status = error.httpStatus;
  const http =
    status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
      ? `HTTP ${status}`
      : undefined;
  const details = [error.stage, includeCode && error.code, error.reason, http].filter(Boolean);
  return details.length ? `(${details.join(", ")})` : "";
}
