import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GarminApiError, type GarminClient } from "./garmin";

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .describe("Calendar date, YYYY-MM-DD");

/** Today's date in the configured time zone (TZ env var, default Europe/Rome). */
export function today(timeZone = process.env.TZ || "Europe/Rome"): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
}

function daysAgo(n: number): string {
  const d = new Date(`${today()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

const dateArg = { date: isoDate.optional().describe("Calendar date, YYYY-MM-DD. Defaults to today.") };
const rangeArgs = {
  start_date: isoDate.optional().describe("First day, YYYY-MM-DD (inclusive). Defaults to 6 days before end_date."),
  end_date: isoDate.optional().describe("Last day, YYYY-MM-DD (inclusive). Defaults to today."),
};

function range(a: { start_date?: string; end_date?: string }): [string, string] {
  const end = a.end_date ?? today();
  if (a.start_date) return [a.start_date, end];
  const d = new Date(`${end}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 6);
  return [d.toISOString().slice(0, 10), end];
}

async function run(fn: () => Promise<unknown>) {
  try {
    const data = await fn();
    return { content: [{ type: "text" as const, text: JSON.stringify(data ?? null) }] };
  } catch (err) {
    const message =
      err instanceof GarminApiError
        ? err.message
        : `Request failed: ${err instanceof Error ? err.message : String(err)}`;
    return { content: [{ type: "text" as const, text: message }], isError: true };
  }
}

const readOnly = { readOnlyHint: true, openWorldHint: true } as const;

export function createServer(garmin: GarminClient): McpServer {
  const server = new McpServer(
    { name: "garmin-mcp", version: "0.1.0" },
    {
      instructions:
        "Read-only access to the owner's Garmin Connect data through the official Personal API. " +
        `Dates are YYYY-MM-DD; today is ${today()} unless a tool says otherwise. ` +
        "Prefer range tools for trends and single-day tools for detail.",
    },
  );

  const tool = <S extends z.ZodRawShape>(
    name: string,
    title: string,
    description: string,
    inputSchema: S,
    cb: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ) =>
    server.registerTool(
      name,
      { title, description, inputSchema, annotations: { ...readOnly, title } },
      // biome-ignore lint: SDK callback typing
      (async (args: any) => run(() => cb(args))) as any,
    );

  // ---- Daily wellness -----------------------------------------------------

  tool("get_daily_summaries", "Daily summaries",
    "Daily summary per day: steps, calories, distance, floors, intensity minutes, resting/min/max heart rate, stress, Body Battery.",
    rangeArgs, (a) => garmin.dailySummaries(...range(a)));

  tool("get_daily_steps", "Daily steps", "Total steps, distance and step goal for each day in the range.",
    rangeArgs, (a) => garmin.dailySteps(...range(a)));

  tool("get_daily_stress", "Daily stress", "Daily stress statistics for each day in the range.",
    rangeArgs, (a) => garmin.dailyStress(...range(a)));

  tool("get_daily_hydration", "Daily hydration", "Daily hydration intake and goal for each day in the range.",
    rangeArgs, (a) => garmin.dailyHydration(...range(a)));

  tool("get_body_battery", "Body Battery", "Daily Body Battery reports (charged, drained, highest, lowest) for the range.",
    rangeArgs, (a) => garmin.bodyBattery(...range(a)));

  tool("get_heart_rate", "Heart rate for a day",
    "Heart rate for one day: resting, min, max and the intraday time series (large).",
    dateArg, (a) => garmin.dailyHeartRate(a.date ?? today()));

  tool("get_spo2", "Pulse ox for a day", "Daily SpO2 (pulse ox) and altitude acclimation data for one day.",
    dateArg, (a) => garmin.dailySpo2(a.date ?? today()));

  tool("get_wellness_activity_summaries", "Wellness activity summaries",
    "Wellness activity summaries (auto-detected moves and similar) for the range.",
    rangeArgs, (a) => garmin.wellnessActivitySummaries(...range(a)));

  // ---- Sleep & recovery ---------------------------------------------------

  tool("get_sleep", "Sleep for a night",
    "Detailed sleep for the night ending on the given date: stages, score, timings, respiration, SpO2, HRV, restless moments.",
    dateArg, (a) => garmin.sleep(a.date ?? today()));

  tool("get_sleep_summaries", "Sleep summaries", "Sleep summary per night (duration, stages, score) for the range.",
    rangeArgs, (a) => garmin.sleepSummaries(...range(a)));

  tool("get_hrv", "HRV for a night", "Heart rate variability summary and overnight readings for one date.",
    dateArg, (a) => garmin.hrv(a.date ?? today()));

  tool("get_hrv_summaries", "HRV summaries", "Daily HRV summaries (last-night average, weekly average, baseline, status) for the range.",
    rangeArgs, (a) => garmin.hrvSummaries(...range(a)));

  // ---- Fitness ------------------------------------------------------------

  tool("get_vo2_max", "VO2 max", "Daily VO2 max estimates for the range, optionally filtered by sport.",
    { ...rangeArgs, sport: z.array(z.string()).optional().describe('Sports to include, e.g. ["RUNNING","CYCLING"]') },
    (a) => garmin.vo2Max(...range(a), a.sport));

  tool("get_fitness_age", "Fitness age", "Fitness age and the factors behind it for one date.",
    dateArg, (a) => garmin.fitnessAge(a.date ?? today()));

  tool("get_heart_rate_zones", "Heart rate zones", "The user's configured heart rate zones.",
    {}, () => garmin.heartRateZones());

  // ---- Body & nutrition ---------------------------------------------------

  tool("get_weight", "Weight and body composition",
    "All weigh-ins (weight, BMI, body fat, muscle, bone, water) in the range. Defaults to the last 30 days.",
    rangeArgs, (a) => garmin.weight(a.start_date ?? daysAgo(30), a.end_date ?? today()));

  tool("get_weight_goals", "Weight goals", "Effective weight goals over the range.",
    rangeArgs, (a) => garmin.weightGoals(...range(a)));

  tool("get_food_logs", "Food logs", "Nutrition food logs for one day.",
    dateArg, (a) => garmin.foodLogs(a.date ?? today()));

  tool("get_menstrual_cycle_summary", "Menstrual cycle summary", "Menstrual cycle summary for one date.",
    dateArg, (a) => garmin.menstrualSummary(a.date ?? today()));

  // ---- Profile ------------------------------------------------------------

  tool("get_profile_settings", "Profile settings",
    "User profile settings: units, height, weight, birth date, lactate threshold, time zone and more.",
    {}, () => garmin.profileSettings());

  // ---- Activities ---------------------------------------------------------

  tool("get_activity_types", "Activity types",
    "All activity type keys with their parents. Use these keys to filter search_activities.",
    {}, () => garmin.activityTypes());

  tool("search_activities", "Search activities",
    "List recorded activities (runs, rides, swims, strength...) newest first, with distance, duration, pace/speed, heart rate, training effect and more.",
    {
      start_date: isoDate.optional().describe("Only activities on or after this date"),
      end_date: isoDate.optional().describe("Only activities on or before this date"),
      activity_type: z.string().optional().describe('Parent type key, e.g. "running", "cycling"'),
      activity_sub_type: z.string().optional().describe('Child type key, e.g. "trail_running"'),
      start: z.number().int().min(0).optional().describe("Offset for paging, default 0"),
      limit: z.number().int().min(1).max(100).optional().describe("Page size, default 20"),
    },
    (a) =>
      garmin.searchActivities({
        start: a.start,
        limit: a.limit,
        startDate: a.start_date,
        endDate: a.end_date,
        activityType: a.activity_type,
        activitySubType: a.activity_sub_type,
      }));

  const activityId = { activity_id: z.string().regex(/^\d+$/).describe("Activity ID from search_activities") };

  tool("get_activity", "Activity details", "Full summary and details of one activity.",
    activityId, (a) => garmin.activity(a.activity_id));

  tool("get_activity_workouts", "Activity workouts", "Structured workouts linked to one activity.",
    activityId, (a) => garmin.activityWorkouts(a.activity_id));

  return server;
}
