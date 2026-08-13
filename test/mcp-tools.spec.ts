import { describe, expect, it } from "vitest";

import {
  activitiesOutputSchema,
  activityOutputSchema,
  dailyHealthOutputSchema,
  hrvOutputSchema,
  localDateInputSchema,
  profileOutputSchema,
  sleepOutputSchema,
  trainingReadinessOutputSchema,
  trainingStatusOutputSchema,
  vo2MaxOutputSchema,
} from "../src/garmin-contracts";

describe("Garmin MCP output contracts", () => {
  it("requires every stable profile field and permits explicit nulls", () => {
    expect(
      profileOutputSchema.safeParse({
        data: {
          displayName: null,
          fullName: null,
          userName: null,
          location: null,
          timeZone: null,
        },
      }).success,
    ).toBe(true);
    expect(profileOutputSchema.safeParse({ data: { displayName: null } }).success).toBe(false);
  });

  it("rejects activity pages and detail splits beyond their advertised caps", () => {
    const activity = {
      activityId: "42",
      activityName: null,
      activityType: null,
      startTimeLocal: null,
      startTimeGMT: null,
      durationSeconds: null,
      distanceMeters: null,
      calories: null,
      averageHeartRate: null,
      maxHeartRate: null,
      elevationGainMeters: null,
    };
    expect(
      activitiesOutputSchema.safeParse({
        data: {
          start: 0,
          limit: 50,
          count: 51,
          hasMore: false,
          activities: Array.from({ length: 51 }, () => activity),
        },
      }).success,
    ).toBe(false);
    expect(
      activityOutputSchema.safeParse({
        data: {
          ...activity,
          description: null,
          elapsedDurationSeconds: null,
          movingDurationSeconds: null,
          averageSpeedMetersPerSecond: null,
          maxSpeedMetersPerSecond: null,
          aerobicTrainingEffect: null,
          anaerobicTrainingEffect: null,
          deviceName: null,
          splits: Array.from({ length: 21 }, () => ({
            splitType: null,
            distanceMeters: null,
            durationSeconds: null,
            movingDurationSeconds: null,
            averageHeartRate: null,
            maxHeartRate: null,
          })),
        },
      }).success,
    ).toBe(false);
  });

  it("rejects missing or incorrectly typed daily health and sleep fields", () => {
    expect(
      dailyHealthOutputSchema.safeParse({ data: { date: "2026-08-12", steps: "100" } }).success,
    ).toBe(false);
    expect(
      sleepOutputSchema.safeParse({
        data: { date: "2026-08-12", stages: {}, scores: {}, totalSleepSeconds: undefined },
      }).success,
    ).toBe(false);
  });

  it("shares one exact real-local-date input contract across recovery tools", () => {
    expect(localDateInputSchema.safeParse({ date: "2026-08-13" }).success).toBe(true);
    expect(localDateInputSchema.safeParse({ date: "2026-02-30" }).success).toBe(false);
    expect(localDateInputSchema.safeParse({ date: "2026-08-13", extra: true }).success).toBe(false);
  });

  it("requires the stable training and recovery result allowlists", () => {
    expect(
      trainingReadinessOutputSchema.safeParse({
        data: { date: "2026-08-13", readings: [] },
      }).success,
    ).toBe(true);
    expect(
      trainingReadinessOutputSchema.safeParse({
        data: { date: "2026-08-13", readings: [], upstreamExtra: true },
      }).success,
    ).toBe(false);
    expect(
      trainingStatusOutputSchema.safeParse({
        data: {
          date: "2026-08-13",
          calendarDate: null,
          sport: null,
          subSport: null,
          status: null,
          statusCode: null,
          trainingPaused: null,
          acuteLoad: null,
          chronicLoad: null,
          acuteChronicRatio: null,
          loadStatus: null,
          loadFocus: {
            calendarDate: null,
            feedback: null,
            anaerobic: null,
            aerobicHigh: null,
            aerobicLow: null,
          },
        },
      }).success,
    ).toBe(true);
    expect(hrvOutputSchema.safeParse({ data: { date: "2026-08-13" } }).success).toBe(false);
    expect(
      vo2MaxOutputSchema.safeParse({
        data: {
          date: "2026-08-13",
          generic: {
            calendarDate: null,
            value: null,
            preciseValue: null,
            fitnessAge: null,
          },
          cycling: {
            calendarDate: null,
            value: null,
            preciseValue: null,
            fitnessAge: null,
          },
        },
      }).success,
    ).toBe(true);
  });
});
