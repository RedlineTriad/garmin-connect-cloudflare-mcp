import { z } from "zod";

export const MAX_UPSTREAM_JSON_BYTES = 2 * 1_024 * 1_024;
export const MAX_ACTIVITY_START = 10_000;
export const MAX_ACTIVITY_PAGE_SIZE = 50;
export const MAX_ACTIVITY_SPLITS = 20;
export const ACTIVITY_ID_PATTERN = /^[1-9]\d{0,19}$/;

const nullableString = z.string().nullable();
const nullableNumber = z.number().finite().nullable();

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

export const profileOutputSchema = z.object({ data: profileSchema });
export const activitiesOutputSchema = z.object({ data: activitiesPageSchema });
export const activityOutputSchema = z.object({ data: activityDetailSchema });
export const dailyHealthOutputSchema = z.object({ data: dailyHealthSchema });
export const sleepOutputSchema = z.object({ data: sleepSummarySchema });

export type GarminProfile = z.infer<typeof profileSchema>;
export type GarminActivitySummary = z.infer<typeof activitySummarySchema>;
export type GarminActivitiesPage = z.infer<typeof activitiesPageSchema>;
export type GarminActivitySplit = z.infer<typeof activitySplitSchema>;
export type GarminActivityDetail = z.infer<typeof activityDetailSchema>;
export type GarminDailyHealth = z.infer<typeof dailyHealthSchema>;
export type GarminSleepSummary = z.infer<typeof sleepSummarySchema>;
