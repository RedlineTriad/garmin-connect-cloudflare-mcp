import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { boundedJson } from "./garmin-api";
import { ACTIVITY_ID_PATTERN } from "./garmin-contracts";
import { GarminSafeError } from "./garmin-errors";
import {
  garminAuthenticatedGet,
  garminAuthenticatedMutation,
  type GarminSessionEnv,
} from "./garmin-session";
import { safeCall } from "./garmin-tool-result";

const coursePath = "/course-service/course";
const coordinates = {
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
};
const trackPoint = z.object({ ...coordinates, elevation: z.number().nullish() });
const courseSummary = z.object({
  courseId: z.number().int().positive(),
  courseName: z.string().max(256).nullish(),
  distanceMeter: z.number().nullish(),
  elevationGainMeter: z.number().nullish(),
  elevationLossMeter: z.number().nullish(),
  activityTypePk: z.number().int().nullish(),
  rulePK: z.number().int().nullish(),
});
const course = courseSummary.extend({ geoPoints: z.array(trackPoint) });
const courseList = z.object({ coursesForUser: courseSummary.array() });

async function parseCourse<T>(response: Response, schema: z.ZodType<T>) {
  const parsed = schema.safeParse(await boundedJson(response));
  if (!parsed.success) throw new GarminSafeError("malformed_response");
  return parsed.data;
}

export function registerCourseTools(server: McpServer, env: GarminSessionEnv, scopes: string[]) {
  const write = scopes.includes("courses:write");
  if (!write && !scopes.includes("courses:read")) return;

  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  };
  server.registerTool(
    "list_courses",
    {
      description: "List a page of your saved Garmin Connect courses.",
      inputSchema: z.strictObject({
        start: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: read,
    },
    ({ start, limit }) =>
      safeCall(async () => {
        const response = await garminAuthenticatedGet(env, "/web-gateway/course/owner/");
        const { coursesForUser } = await parseCourse(response, courseList);
        return {
          courses: coursesForUser.slice(start, start + limit),
          total: coursesForUser.length,
        };
      }),
  );
  server.registerTool(
    "get_course",
    {
      description: "Get a Garmin Connect course with a page of its saved track points.",
      inputSchema: z.strictObject({
        courseId: z.string().regex(ACTIVITY_ID_PATTERN),
        start: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(200).default(100),
      }),
      annotations: read,
    },
    ({ courseId, start, limit }) =>
      safeCall(async () => {
        const response = await garminAuthenticatedGet(env, `${coursePath}/${courseId}`);
        const { geoPoints, ...summary } = await parseCourse(response, course);
        return {
          ...summary,
          points: geoPoints.slice(start, start + limit),
          pointCount: geoPoints.length,
        };
      }),
  );
  server.registerTool(
    "list_course_activity_types",
    {
      description: "Look up Garmin activity type IDs for creating courses.",
      inputSchema: z.strictObject({}),
      annotations: read,
    },
    () =>
      safeCall(async () => {
        const response = await garminAuthenticatedGet(
          env,
          "/activity-service/activity/activityTypes",
        );
        return parseCourse(
          response,
          z
            .array(
              z.object({
                typeId: z.number().int().positive(),
                typeKey: z.string().min(1).max(100),
                parentTypeId: z.number().int().nullish(),
                isHidden: z.boolean().nullish(),
                restricted: z.boolean().nullish(),
              }),
            )
            .max(256),
        );
      }),
  );
  if (!write) return;

  server.registerTool(
    "create_course",
    {
      description:
        "Save a new private Garmin Connect course from an ordered track of coordinates you provide. Garmin computes course distance.",
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).max(100),
        activityTypeId: z
          .number()
          .int()
          .positive()
          .default(1)
          .describe("Garmin activity-type ID. Defaults to running (1)."),
        points: z.array(z.strictObject(coordinates)).min(2).max(1000),
      }),
      annotations: { ...read, readOnlyHint: false, idempotentHint: false },
    },
    ({ name, activityTypeId, points }) =>
      safeCall(async () => {
        const geoPoints = points.map((point) => ({
          ...point,
          elevation: null,
          distance: null,
          timestamp: null,
        }));
        const response = await garminAuthenticatedMutation(env, coursePath, "POST", {
          activityTypePk: activityTypeId,
          hasTurnDetectionDisabled: false,
          geoPoints,
          courseLines: [],
          coursePoints: [],
          startPoint: geoPoints[0],
          elapsedSeconds: null,
          openStreetMap: false,
          coordinateSystem: "WGS84",
          rulePK: 2,
          courseName: name,
          matchedToSegments: false,
          includeLaps: false,
          hasPaceBand: false,
          hasPowerGuide: false,
          favorite: false,
          speedMeterPerSecond: null,
          sourceTypeId: 3,
        });
        return parseCourse(response, courseSummary);
      }, "Garmin did not confirm the save. List courses before retrying."),
  );
}
