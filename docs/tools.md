# Tool reference

## Tools

All returned values are normalized into stable JSON shapes and also rendered as MCP text content.
Unavailable scalar metrics are `null`; fields Garmin adds later are omitted. GPS polylines, charts,
raw health/sleep samples, and other bulky arrays are never passed through.

| Tool                     | Purpose                                                             | Input and bounds                                                                   |
| ------------------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `get_profile`            | Concise owner profile                                               | No input                                                                           |
| `list_activities`        | Newest-first activity summaries                                     | `start` defaults to `0` (maximum `10000`); `limit` defaults to `20` (maximum `50`) |
| `get_activity`           | One activity summary with at most 20 basic splits                   | Positive Garmin activity ID as a decimal string                                    |
| `get_daily_health`       | Steps, heart rate, stress, body battery, intensity, and respiration | One real `YYYY-MM-DD` local Garmin calendar date                                   |
| `get_sleep`              | Sleep total, stages, scores, SpO2, stress, and respiration          | One real `YYYY-MM-DD` local Garmin calendar date                                   |
| `get_training_readiness` | Recovery score and bounded sleep, load, HRV, and stress factors     | One real `YYYY-MM-DD` local Garmin calendar date; at most 8 snapshots              |
| `get_training_status`    | Training status, acute/chronic load, workload ratio, and load focus | One real `YYYY-MM-DD` local Garmin calendar date                                   |
| `get_hrv`                | Overnight HRV summary, status, and personal baseline                | One real `YYYY-MM-DD` local Garmin calendar date; no raw readings                  |
| `get_vo2_max`            | Generic and cycling VO2 max and fitness-age estimates               | One real `YYYY-MM-DD` local Garmin calendar date                                   |

The training/recovery category deliberately has four non-overlapping, single-date tools: readiness
explains immediate recovery factors, status describes training load, HRV describes overnight
variability against a personal baseline, and VO2 max reports aerobic-capacity estimates. The
single-date contracts keep calls bounded and match the current endpoint division verified against
[`python-garminconnect` commit `414b540`](https://github.com/cyberjunky/python-garminconnect/tree/414b54023a31259232744bb67f00a2aa71065e09).

Examples:

```json
{ "name": "list_activities", "arguments": { "start": 0, "limit": 10 } }
{ "name": "get_activity", "arguments": { "activityId": "1234567890" } }
{ "name": "get_daily_health", "arguments": { "date": "2026-08-12" } }
{ "name": "get_sleep", "arguments": { "date": "2026-08-12" } }
{ "name": "get_training_readiness", "arguments": { "date": "2026-08-12" } }
{ "name": "get_training_status", "arguments": { "date": "2026-08-12" } }
{ "name": "get_hrv", "arguments": { "date": "2026-08-12" } }
{ "name": "get_vo2_max", "arguments": { "date": "2026-08-12" } }
```

Each normalized result is capped at 64 KiB. Garmin's upstream JSON is capped at 2 MiB before
normalization; responses above either limit fail safely. Activity list results are capped to the
requested page, activity splits to 20, and training-readiness snapshots to 8. This service sends
the requested dates to Garmin Connect and stores encrypted Garmin authorization tokens in
Cloudflare KV. It does not retain Garmin response data or MCP transport/session state. Training
readiness, training status, HRV, and VO2 max are sensitive health and fitness data returned to the
authorized MCP client. Raw HRV readings, device identifiers/details, user/profile identifiers,
long-form feedback prose, and other unlisted upstream fields are omitted; concise Garmin feedback
keys are retained where they explain a normalized metric.

## Garmin Connect equipment and courses

| OAuth scope     | Tools                                                                 |
| --------------- | --------------------------------------------------------------------- |
| `gear:read`     | `list_gear`, `get_gear`, `get_activity_gear`                          |
| `gear:write`    | Equipment reads plus `assign_activity_gear`, `unassign_activity_gear` |
| `courses:read`  | `list_courses`, `get_course`                                          |
| `courses:write` | Course reads plus `create_course`                                     |

Add the scopes you need to the connector's existing scopes and reauthorize. For read-only
equipment and courses with refresh tokens, use `garmin:read offline_access gear:read courses:read`.
For assignment and course creation, use `garmin:read offline_access gear:write courses:write`.
Keep `travel:read` or `travel:write` if you already use Jet Lag Adviser. If the connector cannot
change scopes, create a new OAuth connection and refresh tool discovery.

Use a dashed `uuid` from `list_gear` and the activity ID from `list_activities`. For courses,
`list_courses` and `get_course` page their results using zero-based `start` and `limit`. The
course detail includes the total track point count. `create_course` takes the ordered track that
Garmin will save as a private course, with 2–1,000 points. Supply the full geometry you intend to
follow. Garmin activity type ID 1 (running) is the default. Use `list_course_activity_types`
to look up other IDs. For example:

```json
{
  "name": "Morning loop",
  "points": [
    { "latitude": 52.3501, "longitude": 4.8682 },
    { "latitude": 52.3506, "longitude": 4.8691 }
  ]
}
```

If Garmin cannot confirm a course save, check `list_courses` before retrying. These tools use
the pinned [Python gear client](https://github.com/cyberjunky/python-garminconnect/blob/453af06231796c7b8c170a34d85a36e5d77f6b14/garminconnect/api/gear.py#L268)
and [Garmin Connect JS course client](https://github.com/DynamicsNinja/garminconnect-js/blob/832a3b30a6fcc68b4ca6ee47a19826f47e1ca8eb/src/services/courses.ts#L44).
The same client documents the [activity type lookup](https://github.com/DynamicsNinja/garminconnect-js/blob/832a3b30a6fcc68b4ca6ee47a19826f47e1ca8eb/src/services/activities.ts#L211).

## Garmin Jet Lag Adviser

The native tools require a linked Garmin account. Use `list_jet_lag_trips` to read trips.
`create_jet_lag_trip` and `replace_jet_lag_trip` take Garmin's start and end dates
and full flight list. For each flight supply origin and destination locations,
local timestamps (such as `2026-12-20T18:30:00`), and numeric UTC offsets valid at
each location at the time of travel. The Worker adds `.00` to whole-second timestamps
and preserves supplied fractions. On replacement, include the existing `flightId`
for each retained flight. `delete_jet_lag_trip` takes the Garmin `tripId`.
After a create, list trips to verify the returned ID and flights. If a write times
out, check the list before retrying.

The wrapper uses an undocumented Garmin Connect endpoint, `/jetlag-service/jetlag/trip`,
as implemented by [python-garminconnect](https://github.com/cyberjunky/python-garminconnect/blob/453af06231796c7b8c170a34d85a36e5d77f6b14/garminconnect/api/health.py#L1041).
Garmin stores the itinerary and generates its own guidance. Manage notification
toggles on the watch. In Garmin Connect on the web, open **Training & Planning →
Jet Lag Adviser** to enter or verify trips. In the phone app, start from **More**.
[Garmin's instructions](https://support.garmin.com/en-HK/?faq=mby63DmSIo4oSB6tJca709).
