import { GarminConnectClient } from "./garmin-client";
import {
  ACTIVITY_ID_PATTERN,
  MAX_ACTIVITY_PAGE_SIZE,
  MAX_ACTIVITY_SPLITS,
  MAX_ACTIVITY_START,
  MAX_UPSTREAM_JSON_BYTES,
  type GarminActivitiesPage,
  type GarminActivityDetail,
  type GarminActivitySplit,
  type GarminActivitySummary,
  type GarminDailyHealth,
  type GarminProfile,
  type GarminSleepSummary,
} from "./garmin-contracts";
import { GarminSafeError } from "./garmin-errors";
import { garminAuthenticatedGet, type GarminSessionEnv } from "./garmin-session";

export {
  ACTIVITY_ID_PATTERN,
  MAX_ACTIVITY_PAGE_SIZE,
  MAX_ACTIVITY_SPLITS,
  MAX_ACTIVITY_START,
  MAX_UPSTREAM_JSON_BYTES,
} from "./garmin-contracts";

function objectRoot(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GarminSafeError("malformed_response");
  }
  return value as Record<string, unknown>;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function scoreValue(scores: Record<string, unknown>, key: string): number | null {
  return nullableNumber(objectOrEmpty(scores[key]).value);
}

export function isIsoLocalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function safeActivityId(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  return typeof value === "string" && ACTIVITY_ID_PATTERN.test(value) ? value : null;
}

function normalizeSplit(value: unknown): GarminActivitySplit | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const split = value as Record<string, unknown>;
  return {
    splitType: nullableString(split.splitType),
    distanceMeters: nullableNumber(split.distance),
    durationSeconds: nullableNumber(split.duration),
    movingDurationSeconds: nullableNumber(split.movingDuration),
    averageHeartRate: nullableNumber(split.averageHR),
    maxHeartRate: nullableNumber(split.maxHR),
  };
}

function activityType(value: unknown): string | null {
  if (typeof value === "string") return nullableString(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return nullableString((value as Record<string, unknown>).typeKey);
}

function normalizeActivity(value: unknown): GarminActivitySummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const activity = value as Record<string, unknown>;
  const activityId = safeActivityId(activity.activityId);
  if (!activityId) return null;
  return {
    activityId,
    activityName: nullableString(activity.activityName),
    activityType: activityType(activity.activityType),
    startTimeLocal: nullableString(activity.startTimeLocal),
    startTimeGMT: nullableString(activity.startTimeGMT),
    durationSeconds: nullableNumber(activity.duration),
    distanceMeters: nullableNumber(activity.distance),
    calories: nullableNumber(activity.calories),
    averageHeartRate: nullableNumber(activity.averageHR),
    maxHeartRate: nullableNumber(activity.maxHR),
    elevationGainMeters: nullableNumber(activity.elevationGain),
  };
}

async function rejectOversizedBody(response: Response): Promise<never> {
  await response.body?.cancel().catch(() => undefined);
  throw new GarminSafeError("malformed_response");
}

export async function boundedJson(response: Response): Promise<unknown> {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (!Number.isSafeInteger(declared) || declared < 0 || declared > MAX_UPSTREAM_JSON_BYTES) {
      return rejectOversizedBody(response);
    }
  }
  if (!response.body) throw new GarminSafeError("malformed_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_UPSTREAM_JSON_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new GarminSafeError("malformed_response");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof GarminSafeError) throw error;
    await reader.cancel().catch(() => undefined);
    throw new GarminSafeError("malformed_response");
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    ) as unknown;
  } catch {
    throw new GarminSafeError("malformed_response");
  }
}

export async function fetchProfile(
  env: GarminSessionEnv,
  client = new GarminConnectClient(),
): Promise<GarminProfile> {
  const response = await garminAuthenticatedGet(env, "/userprofile-service/socialProfile", client);
  const profile = objectRoot(await boundedJson(response));
  return {
    displayName: nullableString(profile.displayName),
    fullName: nullableString(profile.fullName),
    userName: nullableString(profile.userName),
    location: nullableString(profile.location),
    timeZone: nullableString(profile.timeZone),
  };
}

export async function fetchActivities(
  env: GarminSessionEnv,
  pagination: { start: number; limit: number },
  client = new GarminConnectClient(),
): Promise<GarminActivitiesPage> {
  const { start, limit } = pagination;
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    start > MAX_ACTIVITY_START ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_ACTIVITY_PAGE_SIZE
  ) {
    throw new GarminSafeError("invalid_input");
  }
  const query = new URLSearchParams({ start: String(start), limit: String(limit) });
  const response = await garminAuthenticatedGet(
    env,
    `/activitylist-service/activities/search/activities?${query}`,
    client,
  );
  const value = await boundedJson(response);
  if (!Array.isArray(value)) throw new GarminSafeError("malformed_response");
  const activities = value
    .slice(0, limit)
    .map(normalizeActivity)
    .filter((activity): activity is GarminActivitySummary => activity !== null);
  return {
    start,
    limit,
    count: activities.length,
    hasMore: value.length >= limit,
    activities,
  };
}

export async function fetchActivity(
  env: GarminSessionEnv,
  activityId: string,
  client = new GarminConnectClient(),
): Promise<GarminActivityDetail> {
  const requestedId = safeActivityId(activityId);
  if (!requestedId) throw new GarminSafeError("invalid_input");
  const response = await garminAuthenticatedGet(
    env,
    `/activity-service/activity/${requestedId}`,
    client,
  );
  const raw = objectRoot(await boundedJson(response));
  const summary = normalizeActivity(raw);
  if (!summary || summary.activityId !== requestedId) {
    throw new GarminSafeError("malformed_response");
  }
  const rawSplits = Array.isArray(raw.splitSummaries) ? raw.splitSummaries : [];
  const splits = rawSplits
    .slice(0, MAX_ACTIVITY_SPLITS)
    .map(normalizeSplit)
    .filter((split): split is GarminActivitySplit => split !== null);
  return {
    ...summary,
    description: nullableString(raw.description),
    elapsedDurationSeconds: nullableNumber(raw.elapsedDuration),
    movingDurationSeconds: nullableNumber(raw.movingDuration),
    averageSpeedMetersPerSecond: nullableNumber(raw.averageSpeed),
    maxSpeedMetersPerSecond: nullableNumber(raw.maxSpeed),
    aerobicTrainingEffect: nullableNumber(raw.aerobicTrainingEffect),
    anaerobicTrainingEffect: nullableNumber(raw.anaerobicTrainingEffect),
    deviceName: nullableString(raw.deviceName),
    splits,
  };
}

export async function fetchDailyHealth(
  env: GarminSessionEnv,
  date: string,
  client = new GarminConnectClient(),
): Promise<GarminDailyHealth> {
  if (!isIsoLocalDate(date)) throw new GarminSafeError("invalid_input");
  const profile = await fetchProfile(env, client);
  if (!profile.displayName) throw new GarminSafeError("malformed_response");
  const query = new URLSearchParams({ calendarDate: date });
  const response = await garminAuthenticatedGet(
    env,
    `/usersummary-service/usersummary/daily/${encodeURIComponent(profile.displayName)}?${query}`,
    client,
  );
  const summary = objectRoot(await boundedJson(response));
  if (summary.privacyProtected === true) throw new GarminSafeError("reauth_required");
  return {
    date,
    steps: nullableNumber(summary.totalSteps),
    stepGoal: nullableNumber(summary.dailyStepGoal),
    restingHeartRate: nullableNumber(summary.restingHeartRate),
    averageHeartRate: nullableNumber(summary.averageHeartRate),
    maxHeartRate: nullableNumber(summary.maxHeartRate),
    averageStress: nullableNumber(summary.averageStressLevel),
    maxStress: nullableNumber(summary.maxStressLevel),
    bodyBatteryHighest: nullableNumber(summary.bodyBatteryHighestValue),
    bodyBatteryLowest: nullableNumber(summary.bodyBatteryLowestValue),
    bodyBatteryCharged: nullableNumber(summary.bodyBatteryChargedValue),
    bodyBatteryDrained: nullableNumber(summary.bodyBatteryDrainedValue),
    moderateIntensityMinutes: nullableNumber(summary.moderateIntensityMinutes),
    vigorousIntensityMinutes: nullableNumber(summary.vigorousIntensityMinutes),
    intensityMinutesGoal: nullableNumber(summary.intensityMinutesGoal),
    averageRespiration: nullableNumber(summary.avgWakingRespirationValue),
    highestRespiration: nullableNumber(summary.highestRespirationValue),
    lowestRespiration: nullableNumber(summary.lowestRespirationValue),
  };
}

export async function fetchSleep(
  env: GarminSessionEnv,
  date: string,
  client = new GarminConnectClient(),
): Promise<GarminSleepSummary> {
  if (!isIsoLocalDate(date)) throw new GarminSafeError("invalid_input");
  const profile = await fetchProfile(env, client);
  if (!profile.displayName) throw new GarminSafeError("malformed_response");
  const query = new URLSearchParams({ date, nonSleepBufferMinutes: "60" });
  const response = await garminAuthenticatedGet(
    env,
    `/wellness-service/wellness/dailySleepData/${encodeURIComponent(profile.displayName)}?${query}`,
    client,
  );
  const root = objectRoot(await boundedJson(response));
  const sleep = objectRoot(root.dailySleepDTO);
  const scores = objectOrEmpty(sleep.sleepScores);
  const overall = objectOrEmpty(scores.overall);
  return {
    date,
    sleepStartLocal: nullableNumber(sleep.sleepStartTimestampLocal),
    sleepEndLocal: nullableNumber(sleep.sleepEndTimestampLocal),
    totalSleepSeconds: nullableNumber(sleep.sleepTimeSeconds),
    napSeconds: nullableNumber(sleep.napTimeSeconds),
    stages: {
      deepSeconds: nullableNumber(sleep.deepSleepSeconds),
      lightSeconds: nullableNumber(sleep.lightSleepSeconds),
      remSeconds: nullableNumber(sleep.remSleepSeconds),
      awakeSeconds: nullableNumber(sleep.awakeSleepSeconds),
      unmeasurableSeconds: nullableNumber(sleep.unmeasurableSleepSeconds),
    },
    scores: {
      overall: nullableNumber(overall.value),
      quality: nullableString(overall.qualifierKey),
      duration: scoreValue(scores, "duration"),
      stress: scoreValue(scores, "stress"),
      deep: scoreValue(scores, "deepPercentage"),
      light: scoreValue(scores, "lightPercentage"),
      rem: scoreValue(scores, "remPercentage"),
      awakeCount: scoreValue(scores, "awakeCount"),
    },
    averageSleepStress: nullableNumber(sleep.avgSleepStress),
    averageSpO2: nullableNumber(sleep.averageSpO2Value),
    lowestSpO2: nullableNumber(sleep.lowestSpO2Value),
    averageRespiration: nullableNumber(sleep.averageRespirationValue),
    highestRespiration: nullableNumber(sleep.highestRespirationValue),
    lowestRespiration: nullableNumber(sleep.lowestRespirationValue),
  };
}
