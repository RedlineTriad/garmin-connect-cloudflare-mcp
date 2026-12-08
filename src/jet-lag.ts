import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { boundedJson } from "./garmin-api";
import { localDateSchema } from "./garmin-contracts";
import {
  asGarminSafeError,
  garminErrorDiagnostic,
  garminReadErrorText,
  GarminSafeError,
} from "./garmin-errors";
import {
  garminAuthenticatedGet,
  garminAuthenticatedMutation,
  type GarminSessionEnv,
} from "./garmin-session";

const tripPath = "/jetlag-service/jetlag/trip";
const id = z.number().int().positive();
const offset = z
  .string()
  .regex(/^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/)
  .describe("UTC offset at the airport on the travel date, e.g. +05:30");
const timestamp = z.iso
  .datetime({ local: true })
  .refine((value) => !value.endsWith("Z"), "Use the airport's local timestamp without an offset.");
const location = z.string().trim().min(1).max(160);
const flight = z.object({
  originLocation: location,
  originTimezone: offset,
  originTimestamp: timestamp,
  destinationLocation: location,
  destinationTimezone: offset,
  destinationTimestamp: timestamp,
});
const addFraction = (value: string) => value.replace(/(T\d{2}:\d{2}:\d{2})$/, "$1.00");
function serializeFlight<T extends z.infer<typeof flight>>(leg: T): T {
  return {
    ...leg,
    originTimestamp: addFraction(leg.originTimestamp),
    destinationTimestamp: addFraction(leg.destinationTimestamp),
  };
}

const dates = { startDate: localDateSchema, endDate: localDateSchema };
const flights = flight.strict().array().min(1).max(24);
const create = z
  .strictObject({ ...dates, flights })
  .refine((trip) => trip.startDate <= trip.endDate, "End date must be on or after start date.");
const replace = z
  .strictObject({
    ...dates,
    tripId: id,
    flights: flight.extend({ flightId: id.optional() }).strict().array().min(1).max(24),
  })
  .refine((trip) => trip.startDate <= trip.endDate, "End date must be on or after start date.");
const nativeTrip = z.object({
  ...dates,
  tripId: id,
  flights: flight.extend({ flightId: id.optional() }).array().max(64),
});

async function parseWriteJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  stage: "profile lookup" | "write response",
): Promise<T> {
  try {
    const parsed = schema.safeParse(await boundedJson(response));
    if (parsed.success) return parsed.data;
  } catch {
    // Keep only the status when Garmin returns an unreadable response.
  }
  throw new GarminSafeError("malformed_response", { stage, httpStatus: response.status });
}

function tripErrorText(error: GarminSafeError, mutation: boolean): string {
  if (error.stage === "profile lookup") {
    return `Garmin profile lookup failed before sending the trip change. ${error.message}`;
  }
  if (error.code === "invalid_input") {
    return "Garmin rejected the trip. Check its dates and flights, and list trips to check for an overlap.";
  }
  const unclearWrite = [
    "timeout",
    "upstream_unavailable",
    "malformed_response",
    "response_too_large",
  ];
  if (mutation && unclearWrite.includes(error.code)) {
    return "Garmin did not confirm the change. List Jet Lag Adviser trips before retrying.";
  }
  return garminReadErrorText(error);
}

const result = async (operation: () => Promise<unknown>, mutation = false) => {
  try {
    const data = await operation();
    const text = JSON.stringify(data);
    if (new TextEncoder().encode(text).byteLength > 24_000)
      throw new GarminSafeError("response_too_large");
    return { content: [{ type: "text" as const, text }], structuredContent: { data } };
  } catch (error) {
    const safe = asGarminSafeError(error);
    const text = tripErrorText(safe, mutation);
    const diagnostic = mutation ? garminErrorDiagnostic(safe, true) : "";
    return {
      isError: true,
      content: [{ type: "text" as const, text: diagnostic ? `${text} ${diagnostic}` : text }],
    };
  }
};
export function registerJetLagTools(server: McpServer, env: GarminSessionEnv, scopes: string[]) {
  const write = scopes.includes("travel:write");
  if (!write && !scopes.includes("travel:read")) return;
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  const change = { ...read, readOnlyHint: false, destructiveHint: true };
  async function userId() {
    const response = await garminAuthenticatedGet(env, "/userprofile-service/socialProfile").catch(
      (error: unknown) => {
        const safe = asGarminSafeError(error);
        throw new GarminSafeError(safe.code, {
          stage: "profile lookup",
          reason: safe.reason,
          httpStatus: safe.httpStatus,
        });
      },
    );
    const profile = await parseWriteJson(response, z.object({ profileId: id }), "profile lookup");
    return profile.profileId;
  }
  server.registerTool(
    "list_jet_lag_trips",
    {
      description: "List native Garmin Connect Jet Lag Adviser trips and flights.",
      inputSchema: z.strictObject({}),
      annotations: read,
    },
    () =>
      result(async () => {
        const parsed = nativeTrip
          .array()
          .max(64)
          .safeParse(await boundedJson(await garminAuthenticatedGet(env, tripPath + "/all")));
        if (!parsed.success) throw new GarminSafeError("malformed_response");
        return parsed.data;
      }),
  );
  if (!write) return;
  server.registerTool(
    "create_jet_lag_trip",
    {
      description:
        "Create a native Garmin Connect Jet Lag Adviser trip. Use airport-local timestamps and the UTC offset at each airport on that date. Whole seconds are sent with a .00 suffix.",
      inputSchema: create,
      annotations: { ...change, destructiveHint: false, idempotentHint: false },
    },
    (trip) =>
      result(async () => {
        const response = await garminAuthenticatedMutation(env, tripPath, "POST", {
          ...trip,
          flights: trip.flights.map(serializeFlight),
          userId: await userId(),
        });
        return parseWriteJson(response, z.object({ tripId: id }), "write response");
      }, true),
  );
  server.registerTool(
    "replace_jet_lag_trip",
    {
      description:
        "Replace a native Jet Lag Adviser trip. Send every flight and preserve each existing flightId. Whole seconds in local timestamps are sent with a .00 suffix.",
      inputSchema: replace,
      annotations: change,
    },
    ({ tripId, flights: legs, ...tripDates }) =>
      result(async () => {
        await garminAuthenticatedMutation(env, tripPath, "PUT", {
          ...tripDates,
          tripId,
          userId: await userId(),
          flights: legs.map((leg) => ({ ...serializeFlight(leg), tripId })),
        });
        return { tripId };
      }, true),
  );
  server.registerTool(
    "delete_jet_lag_trip",
    {
      description: "Delete a native Garmin Connect Jet Lag Adviser trip by tripId.",
      inputSchema: z.strictObject({ tripId: id }),
      annotations: change,
    },
    ({ tripId }) =>
      result(async () => {
        await garminAuthenticatedMutation(env, tripPath + "/" + tripId, "DELETE");
        return { tripId };
      }, true),
  );
}
