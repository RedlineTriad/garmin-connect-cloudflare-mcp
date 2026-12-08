import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  fetchActivities,
  fetchActivity,
  fetchDailyHealth,
  fetchHrv,
  fetchProfile,
  fetchSleep,
  fetchTrainingReadiness,
  fetchTrainingStatus,
  fetchVo2Max,
} from "./garmin-api";
import {
  ACTIVITY_ID_PATTERN,
  activitiesOutputSchema,
  activityOutputSchema,
  dailyHealthOutputSchema,
  hrvOutputSchema,
  localDateInputSchema,
  MAX_ACTIVITY_PAGE_SIZE,
  MAX_ACTIVITY_START,
  profileOutputSchema,
  sleepOutputSchema,
  trainingReadinessOutputSchema,
  trainingStatusOutputSchema,
  vo2MaxOutputSchema,
} from "./garmin-contracts";
import { asGarminSafeError, GarminSafeError } from "./garmin-errors";
import type { GarminSessionEnv } from "./garmin-session";
import type { TravelStore } from "./travel";
import { registerTravelTools } from "./travel-tools";

const SERVER_NAME = "garmin-cloud-mcp";
const SERVER_VERSION = "0.1.0";
const MAX_TOOL_RESPONSE_BYTES = 64 * 1_024;

export const SERVER_INSTRUCTIONS =
  "Link the owner's Garmin account at /garmin before calling tools. Dates are ISO YYYY-MM-DD local calendar dates in the owner's Garmin timezone. Use get_training_readiness for recovery score and factors, get_training_status for training load and status, get_hrv for overnight variability and baseline, and get_vo2_max for aerobic-capacity estimates. Use get_daily_health for daytime wellness, get_sleep for sleep, list_activities for recent summaries, and get_activity for one activity. Garmin data comes from unofficial private endpoints and may be incomplete or change without notice. All tools are read-only; bulky GPS, chart, and sample arrays are omitted.";

const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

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
      return error.message;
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

async function safeCall(operation: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return successfulResult(await operation());
  } catch (error) {
    const safe = asGarminSafeError(error);
    return {
      isError: true,
      content: [{ type: "text", text: errorText(safe) }],
    };
  }
}

export function createGarminMcpServer(
  env: GarminSessionEnv,
  travel?: { store: DurableObjectStub<TravelStore>; write: boolean },
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: travel
        ? SERVER_INSTRUCTIONS.replace(
            "before calling tools",
            "before calling Garmin data tools",
          ).replace("All tools are read-only", "Garmin data tools are read-only") +
          " Call get_travel_context for local travel, sleep and daily planning. Only change trips and reminders when requested."
        : SERVER_INSTRUCTIONS,
    },
  );

  server.registerTool(
    "get_profile",
    {
      description: "Get the linked owner's concise Garmin profile",
      inputSchema: z.object({}),
      outputSchema: profileOutputSchema,
      annotations,
    },
    () => safeCall(() => fetchProfile(env)),
  );

  server.registerTool(
    "list_activities",
    {
      description:
        "List a bounded page of the owner's most recent Garmin activity summaries, newest first",
      inputSchema: z.object({
        start: z
          .number()
          .int()
          .min(0)
          .max(MAX_ACTIVITY_START)
          .default(0)
          .describe("Zero-based activity offset; defaults to 0"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_ACTIVITY_PAGE_SIZE)
          .default(20)
          .describe("Page size from 1 to 50; defaults to 20"),
      }),
      outputSchema: activitiesOutputSchema,
      annotations,
    },
    ({ start, limit }) => safeCall(() => fetchActivities(env, { start, limit })),
  );

  server.registerTool(
    "get_activity",
    {
      description:
        "Get one Garmin activity summary with bounded basic splits and no GPS or chart samples",
      inputSchema: z.object({
        activityId: z
          .string()
          .regex(ACTIVITY_ID_PATTERN)
          .describe("Positive Garmin activity ID as a decimal string (up to 20 digits)"),
      }),
      outputSchema: activityOutputSchema,
      annotations,
    },
    ({ activityId }) => safeCall(() => fetchActivity(env, activityId)),
  );

  server.registerTool(
    "get_daily_health",
    {
      description:
        "Get available steps, heart-rate, stress, body-battery, intensity, and respiration totals for one Garmin local date",
      inputSchema: localDateInputSchema,
      outputSchema: dailyHealthOutputSchema,
      annotations,
    },
    ({ date: localDate }) => safeCall(() => fetchDailyHealth(env, localDate)),
  );

  server.registerTool(
    "get_sleep",
    {
      description:
        "Get a bounded sleep summary, stage durations, scores, SpO2, stress, and respiration for one Garmin local date",
      inputSchema: localDateInputSchema,
      outputSchema: sleepOutputSchema,
      annotations,
    },
    ({ date: localDate }) => safeCall(() => fetchSleep(env, localDate)),
  );

  server.registerTool(
    "get_training_readiness",
    {
      description:
        "Get capped Garmin training-readiness snapshots with recovery, sleep, load, HRV, and stress factors for one local date",
      inputSchema: localDateInputSchema,
      outputSchema: trainingReadinessOutputSchema,
      annotations,
    },
    ({ date }) => safeCall(() => fetchTrainingReadiness(env, date)),
  );

  server.registerTool(
    "get_training_status",
    {
      description:
        "Get Garmin training status, acute/chronic load, workload ratio, and load focus for one local date",
      inputSchema: localDateInputSchema,
      outputSchema: trainingStatusOutputSchema,
      annotations,
    },
    ({ date }) => safeCall(() => fetchTrainingStatus(env, date)),
  );

  server.registerTool(
    "get_hrv",
    {
      description:
        "Get Garmin overnight HRV summary, status, and personal baseline without raw samples for one local date",
      inputSchema: localDateInputSchema,
      outputSchema: hrvOutputSchema,
      annotations,
    },
    ({ date }) => safeCall(() => fetchHrv(env, date)),
  );

  server.registerTool(
    "get_vo2_max",
    {
      description:
        "Get available generic and cycling Garmin VO2 max and fitness-age estimates for one local date",
      inputSchema: localDateInputSchema,
      outputSchema: vo2MaxOutputSchema,
      annotations,
    },
    ({ date }) => safeCall(() => fetchVo2Max(env, date)),
  );

  if (travel) registerTravelTools(server, travel.store, travel.write);
  return server;
}
