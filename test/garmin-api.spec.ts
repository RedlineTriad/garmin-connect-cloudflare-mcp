import { describe, expect, it, vi } from "vitest";

import {
  fetchActivities,
  fetchActivity,
  fetchDailyHealth,
  fetchProfile,
  fetchSleep,
  fetchHrv,
  fetchTrainingReadiness,
  fetchTrainingStatus,
  fetchVo2Max,
  boundedJson,
  MAX_UPSTREAM_JSON_BYTES,
} from "../src/garmin-api";
import { GarminConnectClient } from "../src/garmin-client";
import { MAX_TRAINING_READINESS_SNAPSHOTS } from "../src/garmin-contracts";
import { saveGarminTokens, type GarminTokenRecord } from "../src/garmin-storage";
import { MemoryKv } from "./helpers/memory-kv";

const KEY = "v1:ERERERERERERERERERERERERERERERERERERERERERE";

function tokens(): GarminTokenRecord {
  const now = Date.now();
  return {
    schema: 1,
    owner: "owner",
    createdAt: now,
    updatedAt: now,
    oauth1: { oauthToken: "oauth-one", oauthTokenSecret: "oauth-secret" },
    oauth2: {
      accessToken: "access",
      refreshToken: "refresh",
      tokenType: "Bearer",
      scope: "connect:all",
      expiresAt: now + 60_000,
      refreshExpiresAt: now + 120_000,
    },
  };
}

async function fixtureClientWith(fetcher: typeof fetch) {
  const memory = new MemoryKv();
  const namespace = memory.namespace();
  await saveGarminTokens(namespace, KEY, tokens());
  return {
    client: new GarminConnectClient({ fetcher }),
    env: { GARMIN_KV: namespace, GARMIN_TOKEN_ENCRYPTION_KEY: KEY },
    fetcher,
  };
}

async function fixtureClient(...values: unknown[]) {
  const fetcher = vi.fn(async () => {
    if (values.length === 0) throw new Error("Unexpected upstream request");
    return Response.json(values.shift());
  }) as unknown as typeof fetch;
  return fixtureClientWith(fetcher);
}

describe("Garmin read API", () => {
  it("fetches and normalizes the concise owner profile through the authenticated facade", async () => {
    const fixture = await fixtureClient({
      displayName: "owner-display",
      fullName: "Owner Name",
      userName: "owner-login",
      location: "Zurich",
      timeZone: "Europe/Zurich",
      profileImageUrlLarge: "https://example.com/private-large-photo",
      unexpectedSecret: "must-not-pass-through",
    });

    await expect(fetchProfile(fixture.env, fixture.client)).resolves.toEqual({
      displayName: "owner-display",
      fullName: "Owner Name",
      userName: "owner-login",
      location: "Zurich",
      timeZone: "Europe/Zurich",
    });
    expect(fixture.fetcher).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fixture.fetcher).mock.calls[0]?.[0])).toBe(
      "https://connectapi.garmin.com/userprofile-service/socialProfile",
    );
  });

  it("uses explicit nulls for absent optional profile fields and rejects malformed roots", async () => {
    const missing = await fixtureClient({ displayName: "owner-display", extra: true });
    await expect(fetchProfile(missing.env, missing.client)).resolves.toEqual({
      displayName: "owner-display",
      fullName: null,
      userName: null,
      location: null,
      timeZone: null,
    });

    const malformed = await fixtureClient(["not", "an", "object"]);
    await expect(fetchProfile(malformed.env, malformed.client)).rejects.toMatchObject({
      code: "malformed_response",
    });
  });

  it("lists a bounded page using the verified start/limit contract and a field allowlist", async () => {
    const fixture = await fixtureClient([
      {
        activityId: 123456789,
        activityName: "Morning Run",
        activityType: { typeKey: "running", typeId: 1 },
        startTimeLocal: "2026-08-12 07:30:00",
        startTimeGMT: "2026-08-12 05:30:00",
        duration: 1800.5,
        distance: 5200,
        calories: 420,
        averageHR: 151,
        maxHR: 177,
        elevationGain: 85,
        geoPolylineDTO: { polyline: "must-not-pass-through" },
      },
      {
        activityId: "123456790",
        activityName: "Ride",
        activityType: { typeKey: "cycling" },
      },
      { activityId: "not-numeric", activityName: "Malformed" },
    ]);

    await expect(
      fetchActivities(fixture.env, { start: 10, limit: 2 }, fixture.client),
    ).resolves.toEqual({
      start: 10,
      limit: 2,
      count: 2,
      hasMore: true,
      activities: [
        {
          activityId: "123456789",
          activityName: "Morning Run",
          activityType: "running",
          startTimeLocal: "2026-08-12 07:30:00",
          startTimeGMT: "2026-08-12 05:30:00",
          durationSeconds: 1800.5,
          distanceMeters: 5200,
          calories: 420,
          averageHeartRate: 151,
          maxHeartRate: 177,
          elevationGainMeters: 85,
        },
        {
          activityId: "123456790",
          activityName: "Ride",
          activityType: "cycling",
          startTimeLocal: null,
          startTimeGMT: null,
          durationSeconds: null,
          distanceMeters: null,
          calories: null,
          averageHeartRate: null,
          maxHeartRate: null,
          elevationGainMeters: null,
        },
      ],
    });
    expect(String(vi.mocked(fixture.fetcher).mock.calls[0]?.[0])).toBe(
      "https://connectapi.garmin.com/activitylist-service/activities/search/activities?start=10&limit=2",
    );
  });

  it("rejects invalid activity pagination and malformed list roots", async () => {
    const fixture = await fixtureClient([]);
    await expect(
      fetchActivities(fixture.env, { start: -1, limit: 20 }, fixture.client),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      fetchActivities(fixture.env, { start: 0, limit: 51 }, fixture.client),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const malformed = await fixtureClient({ activities: [] });
    await expect(
      fetchActivities(malformed.env, { start: 0, limit: 20 }, malformed.client),
    ).rejects.toMatchObject({ code: "malformed_response" });
  });

  it("gets an allowlisted activity summary without chart or GPS payloads", async () => {
    const fixture = await fixtureClient({
      activityId: "9876543210",
      activityName: "Long Run",
      activityType: { typeKey: "running" },
      startTimeLocal: "2026-08-10 08:00:00",
      startTimeGMT: "2026-08-10 06:00:00",
      duration: 7200,
      elapsedDuration: 7400,
      movingDuration: 7100,
      distance: 21097.5,
      calories: 1500,
      averageHR: 155,
      maxHR: 182,
      elevationGain: 210,
      averageSpeed: 2.97,
      maxSpeed: 4.8,
      aerobicTrainingEffect: 4.2,
      anaerobicTrainingEffect: 1.1,
      description: "Steady effort",
      deviceName: "Forerunner",
      splitSummaries: [
        {
          splitType: "RWD_RUN",
          distance: 1000,
          duration: 320,
          movingDuration: 318,
          averageHR: 150,
          maxHR: 165,
          chartDTO: { samples: [1, 2, 3] },
        },
      ],
      geoPolylineDTO: { polyline: "giant-gps-canary" },
      metricDescriptors: Array.from({ length: 10_000 }, () => ({ key: "giant-chart-canary" })),
    });

    const activity = await fetchActivity(fixture.env, "9876543210", fixture.client);
    expect(activity).toEqual({
      activityId: "9876543210",
      activityName: "Long Run",
      activityType: "running",
      startTimeLocal: "2026-08-10 08:00:00",
      startTimeGMT: "2026-08-10 06:00:00",
      durationSeconds: 7200,
      distanceMeters: 21097.5,
      calories: 1500,
      averageHeartRate: 155,
      maxHeartRate: 182,
      elevationGainMeters: 210,
      description: "Steady effort",
      elapsedDurationSeconds: 7400,
      movingDurationSeconds: 7100,
      averageSpeedMetersPerSecond: 2.97,
      maxSpeedMetersPerSecond: 4.8,
      aerobicTrainingEffect: 4.2,
      anaerobicTrainingEffect: 1.1,
      deviceName: "Forerunner",
      splits: [
        {
          splitType: "RWD_RUN",
          distanceMeters: 1000,
          durationSeconds: 320,
          movingDurationSeconds: 318,
          averageHeartRate: 150,
          maxHeartRate: 165,
        },
      ],
    });
    expect(JSON.stringify(activity)).not.toMatch(/giant-(gps|chart)-canary/);
    expect(String(vi.mocked(fixture.fetcher).mock.calls[0]?.[0])).toBe(
      "https://connectapi.garmin.com/activity-service/activity/9876543210",
    );
  });

  it("validates activity IDs and caps normalized splits", async () => {
    const fixture = await fixtureClient({
      activityId: "42",
      splitSummaries: Array.from({ length: 30 }, (_, index) => ({
        splitType: `split-${index}`,
      })),
    });
    await expect(fetchActivity(fixture.env, "0", fixture.client)).rejects.toMatchObject({
      code: "invalid_input",
    });
    const activity = await fetchActivity(fixture.env, "42", fixture.client);
    expect(activity.splits).toHaveLength(20);
    expect(activity.splits.at(-1)?.splitType).toBe("split-19");
  });

  it("gets a normalized daily health summary for one local calendar date", async () => {
    const fixture = await fixtureClient(
      { displayName: "owner/name" },
      {
        calendarDate: "2026-08-12",
        totalSteps: 12_345,
        dailyStepGoal: 10_000,
        restingHeartRate: 48,
        averageHeartRate: 72,
        maxHeartRate: 181,
        averageStressLevel: 24,
        maxStressLevel: 83,
        bodyBatteryHighestValue: 92,
        bodyBatteryLowestValue: 21,
        bodyBatteryChargedValue: 54,
        bodyBatteryDrainedValue: 47,
        moderateIntensityMinutes: 12,
        vigorousIntensityMinutes: 25,
        intensityMinutesGoal: 150,
        avgWakingRespirationValue: 14.2,
        highestRespirationValue: 24,
        lowestRespirationValue: 8,
        stressValuesArray: Array.from({ length: 10_000 }, () => 99),
        bodyBatteryValuesArray: Array.from({ length: 10_000 }, () => [0, 50]),
      },
    );

    await expect(fetchDailyHealth(fixture.env, "2026-08-12", fixture.client)).resolves.toEqual({
      date: "2026-08-12",
      steps: 12_345,
      stepGoal: 10_000,
      restingHeartRate: 48,
      averageHeartRate: 72,
      maxHeartRate: 181,
      averageStress: 24,
      maxStress: 83,
      bodyBatteryHighest: 92,
      bodyBatteryLowest: 21,
      bodyBatteryCharged: 54,
      bodyBatteryDrained: 47,
      moderateIntensityMinutes: 12,
      vigorousIntensityMinutes: 25,
      intensityMinutesGoal: 150,
      averageRespiration: 14.2,
      highestRespiration: 24,
      lowestRespiration: 8,
    });
    expect(vi.mocked(fixture.fetcher).mock.calls.map((call) => String(call[0]))).toEqual([
      "https://connectapi.garmin.com/userprofile-service/socialProfile",
      "https://connectapi.garmin.com/usersummary-service/usersummary/daily/owner%2Fname?calendarDate=2026-08-12",
    ]);
  });

  it("validates real ISO local dates and preserves absent daily metrics as null", async () => {
    const invalid = await fixtureClient();
    await expect(fetchDailyHealth(invalid.env, "2026-02-30", invalid.client)).rejects.toMatchObject(
      { code: "invalid_input" },
    );
    expect(invalid.fetcher).not.toHaveBeenCalled();

    const missing = await fixtureClient(
      { displayName: "owner" },
      { calendarDate: "2026-08-12", totalSteps: "not-a-number", futureField: 1 },
    );
    const result = await fetchDailyHealth(missing.env, "2026-08-12", missing.client);
    expect(result).toEqual({
      date: "2026-08-12",
      steps: null,
      stepGoal: null,
      restingHeartRate: null,
      averageHeartRate: null,
      maxHeartRate: null,
      averageStress: null,
      maxStress: null,
      bodyBatteryHighest: null,
      bodyBatteryLowest: null,
      bodyBatteryCharged: null,
      bodyBatteryDrained: null,
      moderateIntensityMinutes: null,
      vigorousIntensityMinutes: null,
      intensityMinutesGoal: null,
      averageRespiration: null,
      highestRespiration: null,
      lowestRespiration: null,
    });
  });

  it("gets a bounded normalized sleep summary with stages and scores", async () => {
    const fixture = await fixtureClient(
      { displayName: "owner" },
      {
        dailySleepDTO: {
          calendarDate: "2026-08-12",
          sleepStartTimestampLocal: 1_754_952_000_000,
          sleepEndTimestampLocal: 1_754_980_800_000,
          sleepTimeSeconds: 28_800,
          napTimeSeconds: 1_200,
          deepSleepSeconds: 5_400,
          lightSleepSeconds: 14_400,
          remSleepSeconds: 7_200,
          awakeSleepSeconds: 1_800,
          unmeasurableSleepSeconds: 0,
          averageSpO2Value: 96,
          lowestSpO2Value: 91,
          averageRespirationValue: 13.5,
          highestRespirationValue: 19,
          lowestRespirationValue: 8,
          avgSleepStress: 18,
          sleepScores: {
            overall: { value: 84, qualifierKey: "GOOD" },
            duration: { value: 88 },
            stress: { value: 75 },
            deepPercentage: { value: 80 },
            lightPercentage: { value: 82 },
            remPercentage: { value: 86 },
            awakeCount: { value: 92 },
          },
        },
        sleepMovement: Array.from({ length: 20_000 }, () => ({
          startGMT: "sample-canary",
        })),
        sleepLevels: Array.from({ length: 20_000 }, () => ({ level: "sample-canary" })),
      },
    );

    const result = await fetchSleep(fixture.env, "2026-08-12", fixture.client);
    expect(result).toEqual({
      date: "2026-08-12",
      sleepStartLocal: 1_754_952_000_000,
      sleepEndLocal: 1_754_980_800_000,
      totalSleepSeconds: 28_800,
      napSeconds: 1_200,
      stages: {
        deepSeconds: 5_400,
        lightSeconds: 14_400,
        remSeconds: 7_200,
        awakeSeconds: 1_800,
        unmeasurableSeconds: 0,
      },
      scores: {
        overall: 84,
        quality: "GOOD",
        duration: 88,
        stress: 75,
        deep: 80,
        light: 82,
        rem: 86,
        awakeCount: 92,
      },
      averageSleepStress: 18,
      averageSpO2: 96,
      lowestSpO2: 91,
      averageRespiration: 13.5,
      highestRespiration: 19,
      lowestRespiration: 8,
    });
    expect(JSON.stringify(result)).not.toContain("sample-canary");
    expect(vi.mocked(fixture.fetcher).mock.calls.map((call) => String(call[0]))).toEqual([
      "https://connectapi.garmin.com/userprofile-service/socialProfile",
      "https://connectapi.garmin.com/wellness-service/wellness/dailySleepData/owner?date=2026-08-12&nonSleepBufferMinutes=60",
    ]);
  });

  it("uses nulls for missing sleep metrics and rejects malformed daily sleep data", async () => {
    const missing = await fixtureClient(
      { displayName: "owner" },
      { dailySleepDTO: { futureMetric: true }, sleepMovement: [1, 2, 3] },
    );
    const result = await fetchSleep(missing.env, "2026-08-12", missing.client);
    expect(result.stages).toEqual({
      deepSeconds: null,
      lightSeconds: null,
      remSeconds: null,
      awakeSeconds: null,
      unmeasurableSeconds: null,
    });
    expect(Object.values(result.scores).every((value) => value === null)).toBe(true);

    const malformed = await fixtureClient({ displayName: "owner" }, { dailySleepDTO: [] });
    await expect(fetchSleep(malformed.env, "2026-08-12", malformed.client)).rejects.toMatchObject({
      code: "malformed_response",
    });
  });

  it("gets capped readiness snapshots from the verified single-date endpoint", async () => {
    const fixture = await fixtureClient(
      Array.from({ length: MAX_TRAINING_READINESS_SNAPSHOTS + 2 }, (_, index) => ({
        calendarDate: "2026-08-13",
        timestamp: `2026-08-13T0${index}:00:00.0`,
        timestampLocal: `2026-08-13T0${index + 1}:00:00.0`,
        score: index === 0 ? 72 : index,
        level: index === 0 ? "HIGH" : "LOW",
        feedbackShort: "READY",
        sleepScore: 84,
        recoveryTime: 125,
        acuteLoad: 314.5,
        hrvWeeklyAverage: 52,
        sleepScoreFactorPercent: 85,
        recoveryTimeFactorPercent: 90,
        acwrFactorPercent: 80,
        hrvFactorPercent: 75,
        stressHistoryFactorPercent: 70,
        inputContext: "AFTER_WAKEUP_RESET",
        feedbackLong: "must-not-pass-through",
        userProfilePK: 123456,
      })),
    );

    const result = await fetchTrainingReadiness(fixture.env, "2026-08-13", fixture.client);
    expect(result.readings).toHaveLength(MAX_TRAINING_READINESS_SNAPSHOTS);
    expect(result.readings[0]).toEqual({
      calendarDate: "2026-08-13",
      timestamp: "2026-08-13T00:00:00.0",
      timestampLocal: "2026-08-13T01:00:00.0",
      score: 72,
      level: "HIGH",
      feedback: "READY",
      sleepScore: 84,
      recoveryTimeMinutes: 125,
      acuteLoad: 314.5,
      hrvWeeklyAverageMs: 52,
      factors: {
        sleepPercent: 85,
        recoveryTimePercent: 90,
        acuteLoadPercent: 80,
        hrvPercent: 75,
        stressHistoryPercent: 70,
      },
      inputContext: "AFTER_WAKEUP_RESET",
    });
    expect(JSON.stringify(result)).not.toMatch(/must-not-pass-through|userProfilePK/);
    expect(String(vi.mocked(fixture.fetcher).mock.calls[0]?.[0])).toBe(
      "https://connectapi.garmin.com/metrics-service/metrics/trainingreadiness/2026-08-13",
    );
  });

  it("accepts a single readiness snapshot object from supported firmware", async () => {
    const fixture = await fixtureClient({
      calendarDate: "2026-08-13",
      score: 72,
      level: "HIGH",
      inputContext: "AFTER_WAKEUP_RESET",
    });

    await expect(
      fetchTrainingReadiness(fixture.env, "2026-08-13", fixture.client),
    ).resolves.toMatchObject({
      date: "2026-08-13",
      readings: [
        {
          calendarDate: "2026-08-13",
          score: 72,
          level: "HIGH",
          inputContext: "AFTER_WAKEUP_RESET",
        },
      ],
    });
  });

  it("normalizes the primary training-status and load-focus entries", async () => {
    const fixture = await fixtureClient({
      mostRecentTrainingStatus: {
        latestTrainingStatusData: {
          secondary: { calendarDate: "2026-08-12", primaryTrainingDevice: false },
          primary: {
            calendarDate: "2026-08-13",
            primaryTrainingDevice: true,
            sport: "RUNNING",
            subSport: "GENERIC",
            trainingStatusFeedbackPhrase: "PRODUCTIVE_2",
            trainingStatus: 2,
            trainingPaused: false,
            acuteTrainingLoadDTO: {
              dailyTrainingLoadAcute: 268,
              dailyTrainingLoadChronic: 240,
              dailyAcuteChronicWorkloadRatio: 1.1,
              acwrStatus: "OPTIMAL",
              acwrStatusFeedback: "must-not-pass-through",
            },
          },
        },
      },
      mostRecentTrainingLoadBalance: {
        metricsTrainingLoadBalanceDTOMap: {
          primary: {
            calendarDate: "2026-08-13",
            primaryTrainingDevice: true,
            trainingBalanceFeedbackPhrase: "BALANCED",
            monthlyLoadAnaerobic: 28.39,
            monthlyLoadAerobicHigh: 576.51,
            monthlyLoadAerobicLow: 323.86,
            monthlyLoadAnaerobicTargetMin: 109,
          },
        },
      },
      recordedDevices: [{ deviceName: "must-not-pass-through" }],
    });

    await expect(fetchTrainingStatus(fixture.env, "2026-08-13", fixture.client)).resolves.toEqual({
      date: "2026-08-13",
      calendarDate: "2026-08-13",
      sport: "RUNNING",
      subSport: "GENERIC",
      status: "PRODUCTIVE_2",
      statusCode: 2,
      trainingPaused: false,
      acuteLoad: 268,
      chronicLoad: 240,
      acuteChronicRatio: 1.1,
      loadStatus: "OPTIMAL",
      loadFocus: {
        calendarDate: "2026-08-13",
        feedback: "BALANCED",
        anaerobic: 28.39,
        aerobicHigh: 576.51,
        aerobicLow: 323.86,
      },
    });
    expect(String(vi.mocked(fixture.fetcher).mock.calls[0]?.[0])).toBe(
      "https://connectapi.garmin.com/metrics-service/metrics/trainingstatus/aggregated/2026-08-13",
    );
  });

  it("gets HRV summary and baseline while omitting raw readings", async () => {
    const fixture = await fixtureClient({
      hrvSummary: {
        calendarDate: "2026-08-13",
        weeklyAvg: 48.5,
        lastNight: 52,
        lastNight5MinHigh: 71,
        status: "BALANCED",
        feedbackPhrase: "BALANCED_1",
        baseline: { lowUpper: 42, balancedLow: 43, balancedUpper: 58, markerValue: 0.5 },
      },
      hrvReadings: Array.from({ length: 20_000 }, () => ({ value: "sample-canary" })),
    });

    const result = await fetchHrv(fixture.env, "2026-08-13", fixture.client);
    expect(result).toEqual({
      date: "2026-08-13",
      calendarDate: "2026-08-13",
      weeklyAverageMs: 48.5,
      lastNightAverageMs: 52,
      lastNightFiveMinuteHighMs: 71,
      status: "BALANCED",
      feedback: "BALANCED_1",
      baseline: { lowUpperMs: 42, balancedLowMs: 43, balancedUpperMs: 58 },
    });
    expect(JSON.stringify(result)).not.toContain("sample-canary");
    expect(String(vi.mocked(fixture.fetcher).mock.calls[0]?.[0])).toBe(
      "https://connectapi.garmin.com/hrv-service/hrv/2026-08-13",
    );
  });

  it("uses explicit nulls when supported recovery metrics are absent", async () => {
    const readinessFixture = await fixtureClient([{}]);
    const readiness = await fetchTrainingReadiness(
      readinessFixture.env,
      "2026-08-13",
      readinessFixture.client,
    );
    expect(readiness.readings[0]).toEqual({
      calendarDate: null,
      timestamp: null,
      timestampLocal: null,
      score: null,
      level: null,
      feedback: null,
      sleepScore: null,
      recoveryTimeMinutes: null,
      acuteLoad: null,
      hrvWeeklyAverageMs: null,
      factors: {
        sleepPercent: null,
        recoveryTimePercent: null,
        acuteLoadPercent: null,
        hrvPercent: null,
        stressHistoryPercent: null,
      },
      inputContext: null,
    });

    const statusFixture = await fixtureClient({ futureField: true });
    const status = await fetchTrainingStatus(statusFixture.env, "2026-08-13", statusFixture.client);
    expect(status.calendarDate).toBeNull();
    expect(status.loadFocus).toEqual({
      calendarDate: null,
      feedback: null,
      anaerobic: null,
      aerobicHigh: null,
      aerobicLow: null,
    });

    const hrvFixture = await fixtureClient({ futureField: true });
    const hrv = await fetchHrv(hrvFixture.env, "2026-08-13", hrvFixture.client);
    expect(hrv.baseline).toEqual({ lowUpperMs: null, balancedLowMs: null, balancedUpperMs: null });
    expect(hrv.weeklyAverageMs).toBeNull();

    const vo2Fixture = await fixtureClient([{}]);
    const vo2 = await fetchVo2Max(vo2Fixture.env, "2026-08-13", vo2Fixture.client);
    expect(vo2.generic).toEqual({
      calendarDate: null,
      value: null,
      preciseValue: null,
      fitnessAge: null,
    });
    expect(vo2.cycling).toEqual(vo2.generic);
  });

  it("treats an HRV 204 as available date with no metrics", async () => {
    const fixture = await fixtureClientWith(
      vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    );
    await expect(fetchHrv(fixture.env, "2026-08-13", fixture.client)).resolves.toEqual({
      date: "2026-08-13",
      calendarDate: null,
      weeklyAverageMs: null,
      lastNightAverageMs: null,
      lastNightFiveMinuteHighMs: null,
      status: null,
      feedback: null,
      baseline: { lowUpperMs: null, balancedLowMs: null, balancedUpperMs: null },
    });
  });

  it("gets generic and cycling VO2 max estimates from the verified repeated-date endpoint", async () => {
    const fixture = await fixtureClient([
      {
        generic: {
          calendarDate: "2026-08-13",
          vo2MaxValue: 53,
          vo2MaxPreciseValue: 53.2,
          fitnessAge: 37,
          fitnessAgeDescription: "must-not-pass-through",
        },
        cycling: {
          calendarDate: "2026-08-12",
          vo2MaxValue: 51,
          vo2MaxPreciseValue: 51.4,
          fitnessAge: null,
        },
        userId: 123456,
      },
    ]);

    await expect(fetchVo2Max(fixture.env, "2026-08-13", fixture.client)).resolves.toEqual({
      date: "2026-08-13",
      generic: { calendarDate: "2026-08-13", value: 53, preciseValue: 53.2, fitnessAge: 37 },
      cycling: { calendarDate: "2026-08-12", value: 51, preciseValue: 51.4, fitnessAge: null },
    });
    expect(String(vi.mocked(fixture.fetcher).mock.calls[0]?.[0])).toBe(
      "https://connectapi.garmin.com/metrics-service/metrics/maxmet/daily/2026-08-13/2026-08-13",
    );
  });

  it("rejects invalid recovery dates and malformed endpoint roots before leaking upstream shapes", async () => {
    const invalid = await fixtureClient();
    for (const operation of [fetchTrainingReadiness, fetchTrainingStatus, fetchHrv, fetchVo2Max]) {
      await expect(operation(invalid.env, "2026-02-30", invalid.client)).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    expect(invalid.fetcher).not.toHaveBeenCalled();

    const malformedReadiness = await fixtureClient("not an object or array");
    await expect(
      fetchTrainingReadiness(malformedReadiness.env, "2026-08-13", malformedReadiness.client),
    ).rejects.toMatchObject({ code: "malformed_response" });

    const malformedStatus = await fixtureClient([]);
    await expect(
      fetchTrainingStatus(malformedStatus.env, "2026-08-13", malformedStatus.client),
    ).rejects.toMatchObject({ code: "malformed_response" });

    const malformedHrv = await fixtureClient({ hrvSummary: [] });
    await expect(
      fetchHrv(malformedHrv.env, "2026-08-13", malformedHrv.client),
    ).rejects.toMatchObject({ code: "malformed_response" });

    const malformedVo2Max = await fixtureClient({ not: "an array" });
    await expect(
      fetchVo2Max(malformedVo2Max.env, "2026-08-13", malformedVo2Max.client),
    ).rejects.toMatchObject({ code: "malformed_response" });
  });

  it("reads JSON incrementally when content length is absent or dishonest", async () => {
    const encoder = new TextEncoder();
    const chunks = [encoder.encode('{"display'), encoder.encode('Name":"owner"}')];
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
      }),
      { headers: { "content-length": "1" } },
    );
    await expect(boundedJson(response)).resolves.toEqual({ displayName: "owner" });
  });

  it("rejects declared oversized bodies before reading and cancels the stream", async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array([123]));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { "content-length": String(MAX_UPSTREAM_JSON_BYTES + 1) } },
    );
    await expect(boundedJson(response)).rejects.toMatchObject({ code: "malformed_response" });
    expect(cancelled).toBe(true);
  });

  it("cancels undeclared oversized streams as soon as cumulative chunks cross the cap", async () => {
    let cancelled = false;
    let pulls = 0;
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(1_048_577));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    await expect(boundedJson(response)).rejects.toMatchObject({ code: "malformed_response" });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(3);
  });

  it("rejects malformed UTF-8 and non-JSON bodies safely", async () => {
    await expect(boundedJson(new Response(new Uint8Array([0xff])))).rejects.toMatchObject({
      code: "malformed_response",
    });
    await expect(boundedJson(new Response("<html>token-canary</html>"))).rejects.toMatchObject({
      code: "malformed_response",
    });
  });
});
