import { z } from "zod";

export const MAX_UPSTREAM_JSON_BYTES = 2 * 1_024 * 1_024;
export const MAX_ACTIVITY_START = 10_000;
export const MAX_ACTIVITY_PAGE_SIZE = 50;
export const MAX_ACTIVITY_SPLITS = 20;
export const MAX_TRAINING_READINESS_SNAPSHOTS = 8;
export const ACTIVITY_ID_PATTERN = /^[1-9]\d{0,19}$/;

const nullableString = z.string().nullable();
const nullableNumber = z.number().finite().nullable();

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

export const localDateSchema = z
  .string()
  .describe("Garmin local calendar date in YYYY-MM-DD format")
  .refine(isIsoLocalDate, "Date must be a real calendar date in YYYY-MM-DD format");

export const localDateInputSchema = z.object({ date: localDateSchema }).strict();

export const profileSchema = z.object({
  displayName: nullableString,
  fullName: nullableString,
  userName: nullableString,
  location: nullableString,
  timeZone: nullableString,
});

export const activitySummarySchema = z.object({
  activityId: z.string().regex(ACTIVITY_ID_PATTERN),
  activityName: nullableString,
  activityType: nullableString,
  startTimeLocal: nullableString,
  startTimeGMT: nullableString,
  durationSeconds: nullableNumber,
  distanceMeters: nullableNumber,
  calories: nullableNumber,
  averageHeartRate: nullableNumber,
  maxHeartRate: nullableNumber,
  elevationGainMeters: nullableNumber,
});

export const activitySplitSchema = z.object({
  splitType: nullableString,
  distanceMeters: nullableNumber,
  durationSeconds: nullableNumber,
  movingDurationSeconds: nullableNumber,
  averageHeartRate: nullableNumber,
  maxHeartRate: nullableNumber,
});

export const activitiesPageSchema = z.object({
  start: z.number().int().min(0).max(MAX_ACTIVITY_START),
  limit: z.number().int().min(1).max(MAX_ACTIVITY_PAGE_SIZE),
  count: z.number().int().min(0).max(MAX_ACTIVITY_PAGE_SIZE),
  hasMore: z.boolean(),
  activities: z.array(activitySummarySchema).max(MAX_ACTIVITY_PAGE_SIZE),
});

export const activityDetailSchema = activitySummarySchema.extend({
  description: nullableString,
  elapsedDurationSeconds: nullableNumber,
  movingDurationSeconds: nullableNumber,
  averageSpeedMetersPerSecond: nullableNumber,
  maxSpeedMetersPerSecond: nullableNumber,
  aerobicTrainingEffect: nullableNumber,
  anaerobicTrainingEffect: nullableNumber,
  deviceName: nullableString,
  splits: z.array(activitySplitSchema).max(MAX_ACTIVITY_SPLITS),
});

export const dailyHealthSchema = z.object({
  date: z.string(),
  steps: nullableNumber,
  stepGoal: nullableNumber,
  restingHeartRate: nullableNumber,
  averageHeartRate: nullableNumber,
  maxHeartRate: nullableNumber,
  averageStress: nullableNumber,
  maxStress: nullableNumber,
  bodyBatteryHighest: nullableNumber,
  bodyBatteryLowest: nullableNumber,
  bodyBatteryCharged: nullableNumber,
  bodyBatteryDrained: nullableNumber,
  moderateIntensityMinutes: nullableNumber,
  vigorousIntensityMinutes: nullableNumber,
  intensityMinutesGoal: nullableNumber,
  averageRespiration: nullableNumber,
  highestRespiration: nullableNumber,
  lowestRespiration: nullableNumber,
});

export const sleepSummarySchema = z.object({
  date: z.string(),
  sleepStartLocal: nullableNumber,
  sleepEndLocal: nullableNumber,
  totalSleepSeconds: nullableNumber,
  napSeconds: nullableNumber,
  stages: z.object({
    deepSeconds: nullableNumber,
    lightSeconds: nullableNumber,
    remSeconds: nullableNumber,
    awakeSeconds: nullableNumber,
    unmeasurableSeconds: nullableNumber,
  }),
  scores: z.object({
    overall: nullableNumber,
    quality: nullableString,
    duration: nullableNumber,
    stress: nullableNumber,
    deep: nullableNumber,
    light: nullableNumber,
    rem: nullableNumber,
    awakeCount: nullableNumber,
  }),
  averageSleepStress: nullableNumber,
  averageSpO2: nullableNumber,
  lowestSpO2: nullableNumber,
  averageRespiration: nullableNumber,
  highestRespiration: nullableNumber,
  lowestRespiration: nullableNumber,
});

export const trainingReadinessFactorSchema = z
  .object({
    sleepPercent: nullableNumber,
    recoveryTimePercent: nullableNumber,
    acuteLoadPercent: nullableNumber,
    hrvPercent: nullableNumber,
    stressHistoryPercent: nullableNumber,
  })
  .strict();

export const trainingReadinessReadingSchema = z
  .object({
    calendarDate: nullableString,
    timestamp: nullableString,
    timestampLocal: nullableString,
    score: nullableNumber,
    level: nullableString,
    feedback: nullableString,
    sleepScore: nullableNumber,
    recoveryTimeMinutes: nullableNumber,
    acuteLoad: nullableNumber,
    hrvWeeklyAverageMs: nullableNumber,
    factors: trainingReadinessFactorSchema,
    inputContext: nullableString,
  })
  .strict();

export const trainingReadinessSchema = z
  .object({
    date: localDateSchema,
    readings: z.array(trainingReadinessReadingSchema).max(MAX_TRAINING_READINESS_SNAPSHOTS),
  })
  .strict();

export const trainingLoadFocusSchema = z
  .object({
    calendarDate: nullableString,
    feedback: nullableString,
    anaerobic: nullableNumber,
    aerobicHigh: nullableNumber,
    aerobicLow: nullableNumber,
  })
  .strict();

export const trainingStatusSchema = z
  .object({
    date: localDateSchema,
    calendarDate: nullableString,
    sport: nullableString,
    subSport: nullableString,
    status: nullableString,
    statusCode: nullableNumber,
    trainingPaused: z.boolean().nullable(),
    acuteLoad: nullableNumber,
    chronicLoad: nullableNumber,
    acuteChronicRatio: nullableNumber,
    loadStatus: nullableString,
    loadFocus: trainingLoadFocusSchema,
  })
  .strict();

export const hrvBaselineSchema = z
  .object({
    lowUpperMs: nullableNumber,
    balancedLowMs: nullableNumber,
    balancedUpperMs: nullableNumber,
  })
  .strict();

export const hrvSchema = z
  .object({
    date: localDateSchema,
    calendarDate: nullableString,
    weeklyAverageMs: nullableNumber,
    lastNightAverageMs: nullableNumber,
    lastNightFiveMinuteHighMs: nullableNumber,
    status: nullableString,
    feedback: nullableString,
    baseline: hrvBaselineSchema,
  })
  .strict();

export const vo2MaxEstimateSchema = z
  .object({
    calendarDate: nullableString,
    value: nullableNumber,
    preciseValue: nullableNumber,
    fitnessAge: nullableNumber,
  })
  .strict();

export const vo2MaxSchema = z
  .object({
    date: localDateSchema,
    generic: vo2MaxEstimateSchema,
    cycling: vo2MaxEstimateSchema,
  })
  .strict();

export const profileOutputSchema = z.object({ data: profileSchema });
export const activitiesOutputSchema = z.object({ data: activitiesPageSchema });
export const activityOutputSchema = z.object({ data: activityDetailSchema });
export const dailyHealthOutputSchema = z.object({ data: dailyHealthSchema });
export const sleepOutputSchema = z.object({ data: sleepSummarySchema });
export const trainingReadinessOutputSchema = z.object({ data: trainingReadinessSchema }).strict();
export const trainingStatusOutputSchema = z.object({ data: trainingStatusSchema }).strict();
export const hrvOutputSchema = z.object({ data: hrvSchema }).strict();
export const vo2MaxOutputSchema = z.object({ data: vo2MaxSchema }).strict();

export type GarminProfile = z.infer<typeof profileSchema>;
export type GarminActivitySummary = z.infer<typeof activitySummarySchema>;
export type GarminActivitiesPage = z.infer<typeof activitiesPageSchema>;
export type GarminActivitySplit = z.infer<typeof activitySplitSchema>;
export type GarminActivityDetail = z.infer<typeof activityDetailSchema>;
export type GarminDailyHealth = z.infer<typeof dailyHealthSchema>;
export type GarminSleepSummary = z.infer<typeof sleepSummarySchema>;
export type GarminLocalDateInput = z.infer<typeof localDateInputSchema>;
export type GarminTrainingReadiness = z.infer<typeof trainingReadinessSchema>;
export type GarminTrainingStatus = z.infer<typeof trainingStatusSchema>;
export type GarminHrv = z.infer<typeof hrvSchema>;
export type GarminVo2MaxEstimate = z.infer<typeof vo2MaxEstimateSchema>;
export type GarminVo2Max = z.infer<typeof vo2MaxSchema>;
