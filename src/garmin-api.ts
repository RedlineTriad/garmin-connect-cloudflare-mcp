import { readBoundedResponseBytes } from "./bounded-response";
import { GarminConnectClient } from "./garmin-client";
import {
  ACTIVITY_ID_PATTERN,
  MAX_ACTIVITY_PAGE_SIZE,
  MAX_ACTIVITY_SPLITS,
  MAX_ACTIVITY_START,
  MAX_TRAINING_READINESS_SNAPSHOTS,
  MAX_UPSTREAM_JSON_BYTES,
  isIsoLocalDate,
  type GarminActivitiesPage,
  type GarminActivityDetail,
  type GarminActivitySplit,
  type GarminActivitySummary,
  type GarminDailyHealth,
  type GarminHrv,
  type GarminProfile,
  type GarminSleepSummary,
  type GarminTrainingReadiness,
  type GarminTrainingStatus,
  type GarminVo2Max,
  type GarminVo2MaxEstimate,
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

function nullableBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function coerceObjectOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function requireObjectIfPresent(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  return objectRoot(value);
}

function scoreValue(scores: Record<string, unknown>, key: string): number | null {
  return nullableNumber(coerceObjectOrEmpty(scores[key]).value);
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

export async function boundedJson(response: Response): Promise<unknown> {
  const bytes = await readBoundedResponseBytes(response, MAX_UPSTREAM_JSON_BYTES);
  if (!bytes) throw new GarminSafeError("malformed_response");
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
  const scores = coerceObjectOrEmpty(sleep.sleepScores);
  const overall = coerceObjectOrEmpty(scores.overall);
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

function normalizeTrainingReadinessReading(
  value: unknown,
): GarminTrainingReadiness["readings"][number] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const reading = value as Record<string, unknown>;
  return {
    calendarDate: nullableString(reading.calendarDate),
    timestamp: nullableString(reading.timestamp),
    timestampLocal: nullableString(reading.timestampLocal),
    score: nullableNumber(reading.score),
    level: nullableString(reading.level),
    feedback: nullableString(reading.feedbackShort),
    sleepScore: nullableNumber(reading.sleepScore),
    recoveryTimeMinutes: nullableNumber(reading.recoveryTime),
    acuteLoad: nullableNumber(reading.acuteLoad),
    hrvWeeklyAverageMs: nullableNumber(reading.hrvWeeklyAverage),
    factors: {
      sleepPercent: nullableNumber(reading.sleepScoreFactorPercent),
      recoveryTimePercent: nullableNumber(reading.recoveryTimeFactorPercent),
      acuteLoadPercent: nullableNumber(reading.acwrFactorPercent),
      hrvPercent: nullableNumber(reading.hrvFactorPercent),
      stressHistoryPercent: nullableNumber(reading.stressHistoryFactorPercent),
    },
    inputContext: nullableString(reading.inputContext),
  };
}

export async function fetchTrainingReadiness(
  env: GarminSessionEnv,
  date: string,
  client = new GarminConnectClient(),
): Promise<GarminTrainingReadiness> {
  if (!isIsoLocalDate(date)) throw new GarminSafeError("invalid_input");
  const response = await garminAuthenticatedGet(
    env,
    `/metrics-service/metrics/trainingreadiness/${date}`,
    client,
  );
  const root = await boundedJson(response);
  const snapshots = Array.isArray(root) ? root : [objectRoot(root)];
  const readings = snapshots
    .slice(0, MAX_TRAINING_READINESS_SNAPSHOTS)
    .map(normalizeTrainingReadinessReading)
    .filter((reading): reading is GarminTrainingReadiness["readings"][number] => reading !== null);
  return { date, readings };
}

function selectPreferredTrainingRecord(value: unknown, date: string): Record<string, unknown> {
  const records = Object.values(requireObjectIfPresent(value))
    .map((entry) => coerceObjectOrEmpty(entry))
    .filter((entry) => Object.keys(entry).length > 0);
  return (
    records.find((entry) => entry.calendarDate === date && entry.primaryTrainingDevice === true) ??
    records.find((entry) => entry.calendarDate === date) ??
    records.find((entry) => entry.primaryTrainingDevice === true) ??
    records[0] ??
    {}
  );
}

export async function fetchTrainingStatus(
  env: GarminSessionEnv,
  date: string,
  client = new GarminConnectClient(),
): Promise<GarminTrainingStatus> {
  if (!isIsoLocalDate(date)) throw new GarminSafeError("invalid_input");
  const response = await garminAuthenticatedGet(
    env,
    `/metrics-service/metrics/trainingstatus/aggregated/${date}`,
    client,
  );
  const root = objectRoot(await boundedJson(response));
  const recentStatus = requireObjectIfPresent(root.mostRecentTrainingStatus);
  const status = selectPreferredTrainingRecord(recentStatus.latestTrainingStatusData, date);
  const load = requireObjectIfPresent(status.acuteTrainingLoadDTO);
  const recentBalance = requireObjectIfPresent(root.mostRecentTrainingLoadBalance);
  const focus = selectPreferredTrainingRecord(recentBalance.metricsTrainingLoadBalanceDTOMap, date);
  return {
    date,
    calendarDate: nullableString(status.calendarDate),
    sport: nullableString(status.sport),
    subSport: nullableString(status.subSport),
    status: nullableString(status.trainingStatusFeedbackPhrase),
    statusCode: nullableNumber(status.trainingStatus),
    trainingPaused: nullableBoolean(status.trainingPaused),
    acuteLoad: nullableNumber(load.dailyTrainingLoadAcute),
    chronicLoad: nullableNumber(load.dailyTrainingLoadChronic),
    acuteChronicRatio: nullableNumber(load.dailyAcuteChronicWorkloadRatio),
    loadStatus: nullableString(load.acwrStatus),
    loadFocus: {
      calendarDate: nullableString(focus.calendarDate),
      feedback: nullableString(focus.trainingBalanceFeedbackPhrase),
      anaerobic: nullableNumber(focus.monthlyLoadAnaerobic),
      aerobicHigh: nullableNumber(focus.monthlyLoadAerobicHigh),
      aerobicLow: nullableNumber(focus.monthlyLoadAerobicLow),
    },
  };
}

export async function fetchHrv(
  env: GarminSessionEnv,
  date: string,
  client = new GarminConnectClient(),
): Promise<GarminHrv> {
  if (!isIsoLocalDate(date)) throw new GarminSafeError("invalid_input");
  const response = await garminAuthenticatedGet(env, `/hrv-service/hrv/${date}`, client);
  const root = response.status === 204 ? {} : objectRoot(await boundedJson(response));
  const summary = requireObjectIfPresent(root.hrvSummary);
  const baseline = requireObjectIfPresent(summary.baseline);
  return {
    date,
    calendarDate: nullableString(summary.calendarDate),
    weeklyAverageMs: nullableNumber(summary.weeklyAvg),
    lastNightAverageMs: nullableNumber(summary.lastNight ?? summary.lastNightAvg),
    lastNightFiveMinuteHighMs: nullableNumber(summary.lastNight5MinHigh),
    status: nullableString(summary.status),
    feedback: nullableString(summary.feedbackPhrase),
    baseline: {
      lowUpperMs: nullableNumber(baseline.lowUpper),
      balancedLowMs: nullableNumber(baseline.balancedLow),
      balancedUpperMs: nullableNumber(baseline.balancedUpper),
    },
  };
}

function normalizeVo2MaxEstimate(value: unknown): GarminVo2MaxEstimate {
  const estimate = requireObjectIfPresent(value);
  return {
    calendarDate: nullableString(estimate.calendarDate),
    value: nullableNumber(estimate.vo2MaxValue),
    preciseValue: nullableNumber(estimate.vo2MaxPreciseValue),
    fitnessAge: nullableNumber(estimate.fitnessAge),
  };
}

export async function fetchVo2Max(
  env: GarminSessionEnv,
  date: string,
  client = new GarminConnectClient(),
): Promise<GarminVo2Max> {
  if (!isIsoLocalDate(date)) throw new GarminSafeError("invalid_input");
  const response = await garminAuthenticatedGet(
    env,
    `/metrics-service/metrics/maxmet/daily/${date}/${date}`,
    client,
  );
  const root = await boundedJson(response);
  if (!Array.isArray(root)) throw new GarminSafeError("malformed_response");
  const entry = root.find(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === "object" && !Array.isArray(value),
  );
  return {
    date,
    generic: normalizeVo2MaxEstimate(entry?.generic),
    cycling: normalizeVo2MaxEstimate(entry?.cycling),
  };
}
