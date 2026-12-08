import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { prefInput, travelInstant, tripInput, type TravelStore } from "./travel";

export function registerTravelTools(
  server: McpServer,
  store: DurableObjectStub<TravelStore>,
  write: boolean,
) {
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const change = { ...read, readOnlyHint: false, destructiveHint: true };
  async function call(action: Parameters<TravelStore["run"]>[0]) {
    try {
      const result = await store.run(action);
      if ("data" in result)
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result.data) }],
          structuredContent: { data: result.data },
        };
      return { isError: true, content: [{ type: "text" as const, text: result.error }] };
    } catch {
      return {
        isError: true,
        content: [{ type: "text" as const, text: "Travel storage is unavailable." }],
      };
    }
  }
  const tripIdInput = z.strictObject({ id: z.uuid() });
  server.registerTool(
    "list_trips",
    {
      description: "List saved trips in departure order.",
      inputSchema: z.strictObject({}),
      annotations: read,
    },
    () => call({ op: "list" }),
  );
  server.registerTool(
    "get_trip",
    {
      description: "Read a saved trip, including intermediate arrivals.",
      inputSchema: tripIdInput,
      annotations: read,
    },
    ({ id }) => call({ op: "get", id }),
  );
  server.registerTool(
    "get_travel_context",
    {
      description:
        "For travel, sleep or daily planning, look up the active trip, local clock and optional personal reminders. General planning only. Defaults to now.",
      inputSchema: z.strictObject({ at: travelInstant.optional() }),
      annotations: read,
    },
    ({ at }) => call({ op: "context", at: at ?? new Date().toISOString() }),
  );
  if (!write) return;
  server.registerTool(
    "create_trip",
    {
      description:
        "Save a trip with explicit time zones and offset-qualified timestamps. Zone changes at each arrival. End is exclusive.",
      inputSchema: tripInput,
      annotations: { ...change, destructiveHint: false, idempotentHint: false },
    },
    (trip) => call({ op: "save", trip }),
  );
  server.registerTool(
    "update_trip",
    {
      description: "Replace an existing itinerary by ID. Supply the complete itinerary.",
      inputSchema: z.strictObject({ id: z.uuid(), trip: tripInput }),
      annotations: change,
    },
    ({ id, trip }) => call({ op: "save", id, trip }),
  );
  server.registerTool(
    "delete_trip",
    { description: "Delete a saved trip by ID.", inputSchema: tripIdInput, annotations: change },
    ({ id }) => call({ op: "delete", id }),
  );
  server.registerTool(
    "set_travel_preferences",
    {
      description:
        "Set a personal caffeine or melatonin reminder to a chosen local HH:mm, off, or unset. Omitted settings are preserved. Reminder times are user choices, not medical advice.",
      inputSchema: prefInput,
      annotations: change,
    },
    (patch) => call({ op: "preferences", patch }),
  );
}
