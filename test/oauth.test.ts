import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Subprocess } from "bun";
import { createHash, randomBytes } from "node:crypto";

const STATIC = "s".repeat(40);
const PASSWORD = "correct horse battery staple";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

const port = 4000 + Math.floor(Math.random() * 900);
const base = `http://127.0.0.1:${port}`;
let app: Subprocess;

beforeAll(async () => {
  app = Bun.spawn(["bun", "run", "src/index.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      MCP_AUTH_TOKEN: STATIC,
      GARMIN_PERSONAL_API_KEY: "unused",
      GARMIN_PERSONAL_API_BASE_URL: "http://127.0.0.1:9",
      PUBLIC_URL: `${base}/`,
      OAUTH_PASSWORD: PASSWORD,
      JWT_SECRET: "j".repeat(48),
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

afterAll(() => app?.kill());

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function register(redirect = REDIRECT) {
  return fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] }),
  });
}

function authParams(clientId: string, challenge: string) {
  return new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${base}/mcp`,
  });
}

async function login(clientId: string, challenge: string, password = PASSWORD) {
  const body = authParams(clientId, challenge);
  body.set("password", password);
  return fetch(`${base}/authorize`, { method: "POST", body, redirect: "manual" });
}

async function tokenRequest(fields: Record<string, string>) {
  return fetch(`${base}/token`, { method: "POST", body: new URLSearchParams(fields) });
}

async function fullFlow() {
  const { client_id } = (await (await register()).json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const res = await login(client_id, challenge);
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
  const tokens = (await (
    await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT })
  ).json()) as { access_token: string; refresh_token: string };
  return { client_id, ...tokens };
}

async function listTools(token: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const { tools } = await client.listTools();
  await client.close();
  return tools;
}

describe("discovery", () => {
  test("401 points to the resource metadata", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource"`);
  });

  test("protected resource and authorization server metadata", async () => {
    const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()) as any;
    expect(prm.resource).toBe(`${base}/mcp`);
    expect(prm.authorization_servers).toEqual([base]);
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(as.issuer).toBe(base);
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
  });
});

describe("registration", () => {
  test("accepts Claude and loopback redirects", async () => {
    expect((await register()).status).toBe(201);
    expect((await register("https://claude.com/api/mcp/auth_callback")).status).toBe(201);
    expect((await register("http://localhost:33418/callback")).status).toBe(201);
  });

  test("rejects other redirects", async () => {
    expect((await register("https://evil.example.com/cb")).status).toBe(400);
    expect((await register("http://claude.ai/api/mcp/auth_callback")).status).toBe(400);
    expect((await register("https://claude.ai.evil.com/cb")).status).toBe(400);
  });
});

describe("authorization code flow", () => {
  test("shows the login form, escaping input", async () => {
    const { client_id } = (await (await register()).json()) as { client_id: string };
    const params = authParams(client_id, pkce().challenge);
    params.set("state", '"><script>alert(1)</script>');
    const res = await fetch(`${base}/authorize?${params}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('type="password"');
    expect(html).not.toContain("<script>alert");
    // Chrome checks form-action against the redirect after the POST too.
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self' https://claude.ai;");
  });

  test("rejects forged client ids and unregistered redirects", async () => {
    const forged = authParams("not-a-client", pkce().challenge);
    expect((await fetch(`${base}/authorize?${forged}`)).status).toBe(400);
    const { client_id } = (await (await register()).json()) as { client_id: string };
    const params = authParams(client_id, pkce().challenge);
    params.set("redirect_uri", "https://claude.com/api/mcp/auth_callback");
    expect((await fetch(`${base}/authorize?${params}`)).status).toBe(400);
  });

  test("requires PKCE", async () => {
    const { client_id } = (await (await register()).json()) as { client_id: string };
    const params = authParams(client_id, pkce().challenge);
    params.delete("code_challenge");
    const res = await fetch(`${base}/authorize?${params}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("error=invalid_request");
  });

  test("issues tokens that open /mcp, and codes work only once", async () => {
    const { client_id } = (await (await register()).json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const res = await login(client_id, challenge);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get("state")).toBe("xyz");
    const code = loc.searchParams.get("code")!;

    expect(
      (await tokenRequest({ grant_type: "authorization_code", code, code_verifier: "wrong".repeat(10), client_id })).status,
    ).toBe(400);

    const ok = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, client_id, redirect_uri: REDIRECT });
    expect(ok.status).toBe(200);
    const tokens = (await ok.json()) as any;
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBe(3600);

    const replay = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, client_id });
    expect(((await replay.json()) as any).error).toBe("invalid_grant");

    const tools = await listTools(tokens.access_token);
    expect(tools.length).toBeGreaterThan(10);
  });

  test("refresh token gives a working access token, but is not an access token itself", async () => {
    const { client_id, refresh_token } = await fullFlow();
    const res = await tokenRequest({ grant_type: "refresh_token", refresh_token, client_id });
    expect(res.status).toBe(200);
    const fresh = (await res.json()) as any;
    expect((await listTools(fresh.access_token)).length).toBeGreaterThan(10);
    await expect(listTools(refresh_token)).rejects.toThrow();
  });

  test("static bearer token still works", async () => {
    expect((await listTools(STATIC)).length).toBeGreaterThan(10);
  });

  test("locks out after repeated wrong passwords", async () => {
    const { client_id } = (await (await register()).json()) as { client_id: string };
    const { challenge } = pkce();
    for (let i = 0; i < 5; i++) expect((await login(client_id, challenge, "wrong password!")).status).toBe(401);
    expect((await login(client_id, challenge)).status).toBe(429);
  });
});
