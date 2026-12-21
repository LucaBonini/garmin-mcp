import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { DEFAULT_BASE_URL, GarminClient } from "./garmin";
import { OAuthServer } from "./oauth";
import { createServer } from "./tools";

const GARMIN_API_KEY = process.env.GARMIN_PERSONAL_API_KEY ?? "";
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN ?? "";
const PORT = Number(process.env.PORT ?? 3000);

if (!GARMIN_API_KEY) {
  console.error("GARMIN_PERSONAL_API_KEY is not set");
  process.exit(1);
}
// OAuth is optional: enabled when PUBLIC_URL, OAUTH_PASSWORD and JWT_SECRET are set.
const PUBLIC_URL = (process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");
const oauthVars = [PUBLIC_URL, process.env.OAUTH_PASSWORD, process.env.JWT_SECRET];
let oauth: OAuthServer | undefined;
if (oauthVars.every(Boolean)) {
  try {
    oauth = new OAuthServer({
      publicUrl: PUBLIC_URL,
      password: process.env.OAUTH_PASSWORD!,
      jwtSecret: process.env.JWT_SECRET!,
      allowedRedirectHosts: (process.env.OAUTH_ALLOWED_REDIRECT_HOSTS ?? "claude.ai,claude.com")
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean),
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
} else if (oauthVars.some(Boolean)) {
  console.error("To enable OAuth set all of PUBLIC_URL, OAUTH_PASSWORD and JWT_SECRET");
  process.exit(1);
}

// The static token is optional once OAuth is on, but if set it must be strong.
if (MCP_AUTH_TOKEN ? MCP_AUTH_TOKEN.length < 32 : !oauth) {
  console.error(
    "Set MCP_AUTH_TOKEN (at least 32 characters, try: openssl rand -hex 32) and/or the OAuth variables",
  );
  process.exit(1);
}

const garmin = new GarminClient(
  GARMIN_API_KEY,
  process.env.GARMIN_PERSONAL_API_BASE_URL || DEFAULT_BASE_URL,
);

const expectedDigest = createHash("sha256").update(MCP_AUTH_TOKEN).digest();

export function isAuthorized(header: string | null): boolean {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const token = match[1]!.trim();
  const digest = createHash("sha256").update(token).digest();
  if (MCP_AUTH_TOKEN && timingSafeEqual(digest, expectedDigest)) return true;
  return oauth?.verifyAccessToken(token) ?? false;
}

function unauthorized(): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null },
    { status: 401, headers: { "WWW-Authenticate": oauth?.challenge ?? 'Bearer realm="garmin-mcp"' } },
  );
}

async function handleMcp(req: Request): Promise<Response> {
  // Stateless: a fresh server and transport per request. Nothing to clean up
  // between calls, and it survives restarts and multiple replicas.
  const server = createServer(garmin);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // Response bodies are fully built in JSON mode, so closing here is safe.
    void server.close();
  }
}

const httpServer = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  async fetch(req) {
    const { pathname } = new URL(req.url);

    if (pathname === "/health") return new Response("ok");

    if (oauth) {
      const res = await oauth.handle(req);
      if (res) return res;
    }

    if (pathname === "/mcp" || pathname === "/mcp/") {
      if (!isAuthorized(req.headers.get("authorization"))) return unauthorized();
      try {
        return await handleMcp(req);
      } catch (err) {
        console.error("MCP request failed", err);
        return Response.json(
          { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null },
          { status: 500 },
        );
      }
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(
  `garmin-mcp listening on http://${httpServer.hostname}:${httpServer.port}/mcp` +
    (oauth ? ` (OAuth enabled for ${PUBLIC_URL})` : " (static bearer token only)"),
);
