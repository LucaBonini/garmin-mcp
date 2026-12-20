import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Subprocess } from "bun";

const AUTH = "a".repeat(40);
const API_KEY = "test-api-key";

function fakeJwt(expSecondsFromNow: number) {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}

// A stand-in for personal.connectapi.garmin.com.
const calls: string[] = [];
let tokenExchanges = 0;
let issued = fakeJwt(24 * 3600);
const garmin = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    if (url.pathname.endsWith("/personal-api-key/token")) {
      if (req.headers.get("authorization") !== `ApiKey ${API_KEY}`) return new Response("bad key", { status: 401 });
      tokenExchanges++;
      issued = fakeJwt(24 * 3600);
      return new Response(issued);
    }
    if (req.headers.get("authorization") !== `Bearer ${issued}`) return new Response("expired", { status: 401 });
    if (url.pathname === "/usersummary-service/stats/steps/daily/2026-12-01/2026-12-03") {
      return Response.json([{ calendarDate: "2026-12-01", totalSteps: 12345 }]);
    }
    if (url.pathname === "/activitylist-service/activities/search/activities") {
      return Response.json([{ activityId: 1, activityName: "Morning run", params: url.search }]);
    }
    return new Response("not found", { status: 404 });
  },
});

let app: Subprocess;
const port = 3900 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;

beforeAll(async () => {
  app = Bun.spawn(["bun", "run", "src/index.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      MCP_AUTH_TOKEN: AUTH,
      GARMIN_PERSONAL_API_KEY: API_KEY,
      GARMIN_PERSONAL_API_BASE_URL: `http://127.0.0.1:${garmin.port}`,
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error("server did not start");
});

afterAll(() => {
  app?.kill();
  garmin.stop(true);
});

async function connect(token = AUTH) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

describe("auth", () => {
  test("health is public", async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  test("rejects missing token", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
  });

  test("rejects wrong token", async () => {
    await expect(connect("b".repeat(40))).rejects.toThrow();
  });
});

describe("tools", () => {
  test("lists read-only Garmin tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("get_sleep");
    expect(names).toContain("search_activities");
    expect(names).toContain("get_hrv_summaries");
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    await client.close();
  });

  test("calls Garmin with an exchanged bearer token", async () => {
    const client = await connect();
    const res: any = await client.callTool({
      name: "get_daily_steps",
      arguments: { start_date: "2026-12-01", end_date: "2026-12-03" },
    });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)[0].totalSteps).toBe(12345);
    expect(tokenExchanges).toBe(1);
    await client.close();
  });

  test("reuses the cached token and forwards filters", async () => {
    const client = await connect();
    const res: any = await client.callTool({
      name: "search_activities",
      arguments: { activity_type: "running", limit: 5 },
    });
    const [act] = JSON.parse(res.content[0].text);
    expect(act.params).toContain("activityType=running");
    expect(act.params).toContain("limit=5");
    expect(tokenExchanges).toBe(1);
    await client.close();
  });

  test("refreshes the token once when Garmin answers 401", async () => {
    issued = "revoked"; // Garmin no longer accepts the cached token.
    const client = await connect();
    const res: any = await client.callTool({
      name: "get_daily_steps",
      arguments: { start_date: "2026-12-01", end_date: "2026-12-03" },
    });
    expect(res.isError).toBeFalsy();
    expect(tokenExchanges).toBe(2);
    await client.close();
  });

  test("surfaces Garmin errors as tool errors", async () => {
    const client = await connect();
    const res: any = await client.callTool({ name: "get_activity", arguments: { activity_id: "999" } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("HTTP 404");
    await client.close();
  });

  test("validates dates", async () => {
    const client = await connect();
    const res: any = await client.callTool({ name: "get_sleep", arguments: { date: "20/12/2026" } });
    expect(res.isError).toBe(true);
    await client.close();
  });
});
