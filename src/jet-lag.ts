import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { boundedJson } from "./garmin-api";
import { localDateSchema } from "./garmin-contracts";
import { asGarminSafeError, garminReadErrorText, GarminSafeError } from "./garmin-errors";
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

const result = async (operation: () => Promise<unknown>, mutation = false) => {
  try {
    const data = await operation();
    const text = JSON.stringify(data);
    if (new TextEncoder().encode(text).byteLength > 24_000)
      throw new GarminSafeError("response_too_large");
    return { content: [{ type: "text" as const, text }], structuredContent: { data } };
  } catch (error) {
    const safe = asGarminSafeError(error);
    const { code } = safe;
    const text =
      code === "invalid_input"
        ? "Garmin rejected the trip. Check its dates and flights, and list trips to check for an overlap."
        : mutation &&
            [
              "timeout",
              "upstream_unavailable",
              "malformed_response",
              "response_too_large",
            ].includes(code)
          ? "Garmin did not confirm the change. List Jet Lag Adviser trips before retrying."
          : garminReadErrorText(safe);
    return { isError: true, content: [{ type: "text" as const, text }] };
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
    const profile = await boundedJson(
      await garminAuthenticatedGet(env, "/userprofile-service/socialProfile"),
    );
    const parsed = z.object({ profileId: id }).safeParse(profile);
    if (!parsed.success) throw new GarminSafeError("malformed_response");
    return parsed.data.profileId;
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
        "Create a native Garmin Connect Jet Lag Adviser trip. Use airport-local timestamps and the UTC offset at each airport on that date.",
      inputSchema: create,
      annotations: { ...change, destructiveHint: false, idempotentHint: false },
    },
    (trip) =>
      result(async () => {
        const response = await garminAuthenticatedMutation(env, tripPath, "POST", {
          ...trip,
          userId: await userId(),
        });
        const parsed = z.object({ tripId: id }).safeParse(await boundedJson(response));
        if (!parsed.success) throw new GarminSafeError("malformed_response");
        return parsed.data;
      }, true),
  );
  server.registerTool(
    "replace_jet_lag_trip",
    {
      description:
        "Replace a native Jet Lag Adviser trip. Send every flight and preserve each existing flightId.",
      inputSchema: replace,
      annotations: change,
    },
    ({ tripId, flights: legs, ...tripDates }) =>
      result(async () => {
        await garminAuthenticatedMutation(env, tripPath, "PUT", {
          ...tripDates,
          tripId,
          userId: await userId(),
          flights: legs.map((leg) => ({ ...leg, tripId })),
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
