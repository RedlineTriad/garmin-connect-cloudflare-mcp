import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { boundedJson } from "./garmin-api";
import { ACTIVITY_ID_PATTERN } from "./garmin-contracts";
import { GarminSafeError } from "./garmin-errors";
import {
  garminAuthenticatedGet,
  garminAuthenticatedMutation,
  type GarminSessionEnv,
} from "./garmin-session";
import { safeCall } from "./garmin-tool-result";

const gearUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const activityIdSchema = z.string().regex(ACTIVITY_ID_PATTERN);
const text = z.string().max(256).nullish();
const gear = z.object({
  uuid: gearUuidSchema,
  name: text,
  brand: text,
  model: text,
  gearType: text,
  gearStatus: text,
  firstUseDate: text,
  usageType: text,
  maxUsageDistanceMeters: z.number().nullish(),
  maxUsageDurationSeconds: z.number().nullish(),
});

const gearDetails = gear.extend({ notes: z.string().max(2048).nullish() });

const gearPath = "/gear-service/gear";
const gearV2 = gearPath + "/v2";

async function readGear<T>(env: GarminSessionEnv, path: string, schema: z.ZodType<T>) {
  const parsed = schema.safeParse(await boundedJson(await garminAuthenticatedGet(env, path)));
  if (!parsed.success) throw new GarminSafeError("malformed_response");
  return parsed.data;
}

export function registerGearTools(server: McpServer, env: GarminSessionEnv, scopes: string[]) {
  const write = scopes.includes("gear:write");
  if (!write && !scopes.includes("gear:read")) return;

  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  server.registerTool(
    "list_gear",
    {
      description:
        "List a page of Garmin Connect equipment. Use the returned dashed uuid in gear tools.",
      inputSchema: z.strictObject({
        start: z.number().int().min(0).max(10_000).default(0),
        limit: z.number().int().min(1).max(20).default(10),
      }),
      annotations: read,
    },
    ({ start, limit }) =>
      safeCall(() =>
        readGear(env, `${gearV2}/list?start=${start}&limit=${limit}`, gear.array().max(limit)),
      ),
  );
  server.registerTool(
    "get_gear",
    {
      description: "Get one item of Garmin Connect equipment by its dashed UUID.",
      inputSchema: z.strictObject({ gearUuid: gearUuidSchema }),
      annotations: read,
    },
    ({ gearUuid }) => safeCall(() => readGear(env, `${gearV2}/${gearUuid}`, gearDetails)),
  );
  server.registerTool(
    "get_activity_gear",
    {
      description: "List the Garmin Connect equipment attached to an activity.",
      inputSchema: z.strictObject({ activityId: activityIdSchema }),
      annotations: read,
    },
    ({ activityId }) =>
      safeCall(() =>
        readGear(env, `/gear-service/activity/v2/${activityId}`, gear.array().max(20)),
      ),
  );
  if (!write) return;

  for (const action of ["link", "unlink"] as const) {
    const linking = action === "link";
    server.registerTool(
      linking ? "assign_activity_gear" : "unassign_activity_gear",
      {
        description: linking
          ? "Attach existing equipment to an activity."
          : "Detach equipment from an activity.",
        inputSchema: z.strictObject({ gearUuid: gearUuidSchema, activityId: activityIdSchema }),
        annotations: { ...read, readOnlyHint: false, destructiveHint: !linking },
      },
      ({ gearUuid, activityId }) =>
        safeCall(async () => {
          // Garmin's legacy link API uses the compact UUID from the legacy gear list.
          const compactUuid = gearUuid.replaceAll("-", "");
          await garminAuthenticatedMutation(
            env,
            `${gearPath}/${action}/${compactUuid}/activity/${activityId}`,
            "PUT",
          );
          return { gearUuid, activityId, assigned: linking };
        }),
    );
  }
}
