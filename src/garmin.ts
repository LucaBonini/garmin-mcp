/**
 * Minimal client for the official Garmin Connect Personal API.
 *
 * Auth flow: the long-lived Personal API key (from Garmin Connect >
 * Settings > Personal API Key) is exchanged for a short-lived JWT bearer
 * token, which is then used for every data request. Tokens are cached in
 * memory and refreshed one hour before they expire, or immediately when
 * Garmin answers 401.
 *
 * Endpoints mirror Garmin's own client:
 * https://github.com/garmin/connect-personal-api-python
 */

export const DEFAULT_BASE_URL = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const REFRESH_WINDOW_MS = 60 * 60 * 1000;

export class GarminApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`Garmin API ${path} returned HTTP ${status}${body ? `: ${body.slice(0, 500)}` : ""}`);
  }
}

type Params = Record<string, string | number | string[] | undefined>;

export class GarminClient {
  private token?: { value: string; expiresAt: number };
  private pendingToken?: Promise<string>;

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = DEFAULT_BASE_URL,
    private readonly timeoutMs: number = 30_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!apiKey) throw new Error("A Garmin Personal API key is required");
  }

  private async getToken(force = false): Promise<string> {
    if (!force && this.token && this.token.expiresAt - Date.now() > REFRESH_WINDOW_MS) {
      return this.token.value;
    }
    // Share one in-flight exchange between concurrent requests.
    this.pendingToken ??= this.exchangeKey().finally(() => {
      this.pendingToken = undefined;
    });
    return this.pendingToken;
  }

  private async exchangeKey(): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}${TOKEN_PATH}`, {
      method: "POST",
      headers: { Accept: "*/*", Authorization: `ApiKey ${this.apiKey}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = (await res.text()).trim();
    if (!res.ok) throw new GarminApiError(res.status, TOKEN_PATH, text);
    this.token = { value: text, expiresAt: jwtExpiry(text) };
    return text;
  }

  async get(path: string, params?: Params): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v === undefined) continue;
      for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
    }

    const send = async (token: string) =>
      this.fetchImpl(url, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });

    let res = await send(await this.getToken());
    if (res.status === 401) res = await send(await this.getToken(true));

    const text = await res.text();
    if (!res.ok) throw new GarminApiError(res.status, path, text);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  // ---- Daily wellness -----------------------------------------------------

  dailySummaries = (start: string, end: string) =>
    this.get("/usersummary-service/v2/dailysummaries", { startDate: start, endDate: end });
  dailySteps = (start: string, end: string) =>
    this.get(`/usersummary-service/stats/steps/daily/${start}/${end}`);
  dailyStress = (start: string, end: string) =>
    this.get(`/usersummary-service/stats/stress/daily/${start}/${end}`);
  dailyHydration = (start: string, end: string) =>
    this.get(`/usersummary-service/stats/hydration/daily/${start}/${end}`);
  bodyBattery = (start: string, end: string) =>
    this.get("/wellness-service/wellness/bodyBattery/reports/daily", { startDate: start, endDate: end });
  dailyHeartRate = (date: string) =>
    this.get("/wellness-service/wellness/dailyHeartRate", { date });
  dailySpo2 = (date: string) =>
    this.get(`/wellness-service/wellness/daily/spo2acclimation/${date}`);
  wellnessActivitySummaries = (start: string, end: string) =>
    this.get(`/wellnessactivity-service/activity/summary/range/${start}/${end}`);

  // ---- Sleep & recovery ---------------------------------------------------

  sleep = (date: string) => this.get("/sleep-service/sleep/dailySleep", { date });
  sleepSummaries = (start: string, end: string) =>
    this.get("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: start, endDate: end });
  hrv = (date: string) => this.get(`/hrv-service/hrv/${date}`);
  hrvSummaries = (start: string, end: string) => this.get(`/hrv-service/hrv/daily/${start}/${end}`);

  // ---- Fitness ------------------------------------------------------------

  vo2Max = (start: string, end: string, sport?: string[]) =>
    this.get(`/metrics-service/metrics/maxmet/daily/${start}/${end}`, { sport });
  fitnessAge = (date: string) => this.get(`/fitnessage-service/fitnessage/v2/${date}`);
  heartRateZones = () => this.get("/biometric-service/heartRateZones/v2");

  // ---- Body & nutrition ---------------------------------------------------

  weight = (start: string, end: string) =>
    this.get(`/weight-service/weight/range/${start}/${end}`, { includeAll: "true" });
  weightGoals = (start: string, end: string) =>
    this.get(`/goal-service/goal/user/effective/weightgoal/${start}/${end}`);
  foodLogs = (date: string) => this.get(`/nutrition-service/food/logs/${date}`);
  menstrualSummary = (date: string) =>
    this.get(`/periodichealth-service/menstrualcycle/summary/${date}`);

  // ---- Profile ------------------------------------------------------------

  profileSettings = () => this.get("/userprofile-service/userprofile/settings");

  // ---- Activities ---------------------------------------------------------

  activityTypes = () => this.get("/activity-service/activity/activityTypes/simple");
  searchActivities = (opts: {
    start?: number;
    limit?: number;
    startDate?: string;
    endDate?: string;
    activityType?: string;
    activitySubType?: string;
  }) =>
    this.get("/activitylist-service/activities/search/activities", {
      start: opts.start ?? 0,
      limit: opts.limit ?? 20,
      startDate: opts.startDate,
      endDate: opts.endDate,
      activityType: opts.activityType,
      activitySubType: opts.activitySubType,
    });
  activity = (id: string) => this.get(`/activity-service/activity/${id}`);
  activityWorkouts = (id: string) => this.get(`/activity-service/activity/${id}/workouts`);
}

/** Read the `exp` claim of a JWT (seconds) without verifying it. */
export function jwtExpiry(jwt: string): number {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8"));
    const exp = Number(payload.exp);
    if (!Number.isFinite(exp)) throw new Error("no exp");
    return exp * 1000;
  } catch {
    throw new Error("Garmin token endpoint did not return a JWT with an exp claim");
  }
}
