import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import { openGarminState, sealGarminState } from "./garmin-storage";

const instant = z.iso
  .datetime({ offset: true })
  .max(40)
  .refine(
    (s) => Number.isFinite(Date.parse(s)),
    "Use an ISO timestamp with Z or a numeric offset.",
  );
const zone = z
  .string()
  .max(80)
  .regex(/^[A-Za-z][A-Za-z0-9_+\-/]*$/)
  .refine((s) => {
    try {
      return Boolean(new Intl.DateTimeFormat("en", { timeZone: s }).resolvedOptions().timeZone);
    } catch {
      return false;
    }
  }, "Use a named IANA time zone.");
export const tripInput = z
  .strictObject({
    origin: zone,
    destination: zone,
    startsAt: instant,
    arrivesAt: instant,
    endsAt: instant,
    stops: z
      .array(z.strictObject({ arrivesAt: instant, zone }))
      .max(8)
      .default([]),
  })
  .refine((t) => {
    const times = [t.startsAt, ...t.stops.map((s) => s.arrivesAt), t.arrivesAt, t.endsAt].map(
      Date.parse,
    );
    return times.every((n, i) => i === 0 || times[i - 1]! < n);
  }, "Start, stop arrivals, destination arrival and end must be strictly chronological.");
const pref = z.union([
  z.literal("off"),
  z.literal("unset"),
  z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
]);
export const prefInput = z
  .strictObject({ caffeine: pref.optional(), melatonin: pref.optional() })
  .refine((p) => Object.keys(p).length > 0, "Set at least one preference.");
type Trip = z.infer<typeof tripInput> & { id: string };
type Prefs = { caffeine: string; melatonin: string };
type State = { trips: Trip[]; preferences: Prefs };
type Operation =
  | { op: "list" }
  | { op: "get"; id: string }
  | { op: "delete"; id: string }
  | { op: "save"; trip: z.infer<typeof tripInput>; id?: string }
  | { op: "preferences"; patch: z.infer<typeof prefInput> }
  | { op: "context"; at: string };

function context(state: State, at: string) {
  const now = Date.parse(at);
  const trip = state.trips.find((t) => Date.parse(t.startsAt) <= now && now < Date.parse(t.endsAt));
  if (!trip)
    return {
      at,
      tripId: null,
      timeZone: null,
      localTime: null,
      preferences: state.preferences,
      suggestions: [],
    };
  let timeZone = trip.origin;
  for (const arrival of [...trip.stops, { arrivesAt: trip.arrivesAt, zone: trip.destination }]) {
    if (Date.parse(arrival.arrivesAt) <= now) timeZone = arrival.zone;
  }
  const localTime = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).format(now);
  const suggestions = ["Use the local clock when planning meals and your sleep routine."];
  for (const [topic, time] of Object.entries(state.preferences)) {
    if (time !== "off" && time !== "unset")
      suggestions.push(`Your saved ${topic} reminder time is ${time} in ${timeZone}.`);
  }
  return { at, tripId: trip.id, timeZone, localTime, preferences: state.preferences, suggestions };
}

export class TravelStore extends DurableObject<Env & { GARMIN_TOKEN_ENCRYPTION_KEY: string }> {
  async run(action: Operation): Promise<{ data: unknown } | { error: string }> {
    // Serialize validation and commit, including the asynchronous encryption step.
    return this.ctx.blockConcurrencyWhile(async () => {
      const aad = "travel:" + this.ctx.id.toString();
      const secret = this.env.GARMIN_TOKEN_ENCRYPTION_KEY;
      const sealed =
        await this.ctx.storage.get<Awaited<ReturnType<typeof sealGarminState>>>("plan");
      const state: State = sealed
        ? await openGarminState(sealed, secret, aad)
        : { trips: [], preferences: { caffeine: "unset", melatonin: "unset" } };
      if (action.op === "context") return { data: context(state, action.at) };
      if (action.op === "list")
        return {
          data: state.trips.map(({ id, origin, destination, startsAt, endsAt }) => ({
            id,
            origin,
            destination,
            startsAt,
            endsAt,
          })),
        };
      if ("id" in action && !state.trips.some((t) => t.id === action.id))
        return { error: "Trip not found." };
      if (action.op === "get") return { data: state.trips.find((t) => t.id === action.id)! };
      let data;
      if (action.op === "preferences") {
        Object.assign(state.preferences, action.patch);
        data = state.preferences;
      } else if (action.op === "delete") {
        state.trips = state.trips.filter((t) => t.id !== action.id);
        data = { deleted: action.id };
      } else {
        if (!action.id && state.trips.length >= 32)
          return { error: "The maximum is 32 saved trips." };
        const trip = { ...action.trip, id: action.id ?? crypto.randomUUID() };
        if (
          state.trips.some(
            (t) =>
              t.id !== trip.id &&
              Date.parse(t.startsAt) < Date.parse(trip.endsAt) &&
              Date.parse(trip.startsAt) < Date.parse(t.endsAt),
          )
        )
          return { error: "Trip overlaps another saved trip." };
        state.trips = state.trips
          .filter((t) => t.id !== trip.id)
          .concat(trip)
          .toSorted((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
        data = trip;
      }
      await this.ctx.storage.put("plan", await sealGarminState(state, secret, aad));
      return { data };
    });
  }
}

export const travelInstant = instant;
