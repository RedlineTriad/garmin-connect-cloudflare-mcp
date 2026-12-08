import type { CallToolResult } from "@modelcontextprotocol/server";

import { asGarminSafeError, garminReadErrorText, GarminSafeError } from "./garmin-errors";

const MAX_TOOL_RESPONSE_BYTES = 64 * 1_024;

function errorText(error: GarminSafeError): string {
  switch (error.code) {
    case "not_linked":
      return "No Garmin account is linked. Open /garmin, sign in as the owner, and link the account.";
    case "authentication_failed":
    case "reauth_required":
      return "Garmin authorization is no longer valid. Open /garmin and relink the account.";
    case "rate_limited":
      return `Garmin is rate limiting requests. Try again after ${error.retryAfterSeconds ?? 3600} seconds.`;
    case "invalid_input":
      return "The tool input is invalid. Check the activity ID, date, offset, and page-size constraints.";
    case "not_found":
      return "Garmin could not find the requested activity or date.";
    case "malformed_response":
      return "Garmin returned an unexpected response. Try again later; relink at /garmin if it persists.";
    case "timeout":
      return "Garmin did not respond in time. Try again later.";
    case "response_too_large":
      return "The normalized Garmin response exceeded the safe output limit. For activities, request a smaller page; for a single-date tool, try another date or a more concise tool.";
    default:
      return garminReadErrorText(error);
  }
}

function successfulResult(data: unknown): CallToolResult {
  const structuredContent = { data };
  const text = JSON.stringify(data, null, 2);
  const result = {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  if (bytes > MAX_TOOL_RESPONSE_BYTES) throw new GarminSafeError("response_too_large");
  return result;
}

export async function safeCall(
  operation: () => Promise<unknown>,
  unconfirmedWrite?: string,
): Promise<CallToolResult> {
  try {
    return successfulResult(await operation());
  } catch (error) {
    const safe = asGarminSafeError(error);
    const uncertain = ["timeout", "upstream_unavailable", "malformed_response"].includes(safe.code);
    return {
      isError: true,
      content: [
        { type: "text", text: uncertain && unconfirmedWrite ? unconfirmedWrite : errorText(safe) },
      ],
    };
  }
}
