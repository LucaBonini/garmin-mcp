import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Jwt } from "./jwt";

/**
 * Minimal single-user OAuth 2.1 authorization server for MCP clients such as
 * Claude.ai custom connectors.
 *
 * - Discovery: RFC 9728 protected-resource metadata + RFC 8414 AS metadata.
 * - Dynamic client registration (RFC 7591), stateless: the client_id is a
 *   signed JWT that carries the client's redirect URIs.
 * - Authorization code + PKCE (S256 only). The login page asks for a single
 *   password (OAUTH_PASSWORD). There are no users and no signup.
 * - Access tokens: 1 hour. Refresh tokens: 30 days, rotated on each use.
 * - Rotating JWT_SECRET revokes every client and token at once.
 */

export interface OAuthConfig {
  publicUrl: string; // e.g. https://garmin.example.com (no trailing slash)
  password: string;
  jwtSecret: string;
  allowedRedirectHosts: string[]; // https hosts allowed besides loopback
}

const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;
const CODE_TTL = 5 * 60;
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, {
    status,
    headers: { ...CORS, "Cache-Control": "no-store", ...headers },
  });

const oauthError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status);

const sha256 = (s: string) => createHash("sha256").update(s).digest();

export class OAuthServer {
  private readonly jwt: Jwt;
  private readonly resource: string;
  private readonly passwordDigest: Buffer;
  private readonly usedCodes = new Map<string, number>(); // jti -> expiry ms
  private failedLogins: number[] = [];

  constructor(private readonly cfg: OAuthConfig) {
    if (cfg.password.length < 12) throw new Error("OAUTH_PASSWORD must be at least 12 characters");
    this.jwt = new Jwt(cfg.jwtSecret);
    this.resource = `${cfg.publicUrl}/mcp`;
    this.passwordDigest = sha256(cfg.password);
  }

  /** WWW-Authenticate header value that points clients at the discovery document. */
  get challenge(): string {
    return `Bearer realm="garmin-mcp", resource_metadata="${this.cfg.publicUrl}/.well-known/oauth-protected-resource"`;
  }

  /** True if the token is a valid, unexpired OAuth access token for this server. */
  verifyAccessToken(token: string): boolean {
    const claims = this.jwt.verify(token, "access");
    return !!claims && claims.aud === this.resource;
  }

  /** Handles OAuth routes. Returns null when the path is not an OAuth route. */
  async handle(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    const path = url.pathname;

    const routes: Record<string, () => Response | Promise<Response>> = {
      "/.well-known/oauth-protected-resource": () => this.resourceMetadata(),
      "/.well-known/oauth-protected-resource/mcp": () => this.resourceMetadata(),
      "/.well-known/oauth-authorization-server": () => this.serverMetadata(),
      "/.well-known/openid-configuration": () => this.serverMetadata(),
      "/register": () => this.register(req),
      "/authorize": () => this.authorize(req, url),
      "/token": () => this.token(req),
    };
    const route = routes[path];
    if (!route) return null;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    return route();
  }

  // ---- Discovery ------------------------------------------------------------

  private resourceMetadata() {
    return json({
      resource: this.resource,
      authorization_servers: [this.cfg.publicUrl],
      bearer_methods_supported: ["header"],
      resource_name: "Garmin MCP",
    });
  }

  private serverMetadata() {
    const base = this.cfg.publicUrl;
    return json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["garmin"],
    });
  }

  // ---- Dynamic client registration -----------------------------------------

  private isAllowedRedirect(uri: string): boolean {
    let u: URL;
    try {
      u = new URL(uri);
    } catch {
      return false;
    }
    if (u.hash) return false;
    // Loopback redirects (Claude Code, local inspectors) only ever reach the
    // machine the user is sitting at.
    if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return true;
    return u.protocol === "https:" && this.cfg.allowedRedirectHosts.includes(u.hostname);
  }

  private async register(req: Request) {
    if (req.method !== "POST") return oauthError("invalid_request", "Use POST", 405);
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return oauthError("invalid_client_metadata", "Body must be JSON");
    }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string")) {
      return oauthError("invalid_redirect_uri", "redirect_uris is required");
    }
    const rejected = uris.filter((u) => !this.isAllowedRedirect(u));
    if (rejected.length) {
      return oauthError("invalid_redirect_uri", `Redirect URI not allowed: ${rejected.join(", ")}`);
    }
    const clientName = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "MCP client";
    const clientId = this.jwt.sign("client", { redirect_uris: uris, name: clientName });
    return json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: clientName,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  }

  private client(clientId: string | null) {
    return this.jwt.verify<{ typ: "client"; iat: number; redirect_uris: string[]; name: string }>(
      clientId,
      "client",
    );
  }

  // ---- Authorization --------------------------------------------------------

  private async authorize(req: Request, url: URL) {
    const params = req.method === "POST" ? new URLSearchParams(await req.text()) : url.searchParams;
    const p = (k: string) => params.get(k) ?? "";

    const client = this.client(p("client_id"));
    if (!client) return this.page("Unknown client. Remove the connector and add it again.", 400);
    const redirectUri = p("redirect_uri");
    if (!client.redirect_uris.includes(redirectUri)) {
      return this.page("This redirect URI is not registered for the client.", 400);
    }

    // From here on, errors go back to the client.
    const back = (query: Record<string, string>) => {
      const target = new URL(redirectUri);
      for (const [k, v] of Object.entries(query)) target.searchParams.set(k, v);
      if (p("state")) target.searchParams.set("state", p("state"));
      target.searchParams.set("iss", this.cfg.publicUrl);
      return new Response(null, { status: 302, headers: { Location: target.toString(), "Cache-Control": "no-store" } });
    };

    if (p("response_type") !== "code") {
      return back({ error: "unsupported_response_type", error_description: "Only code is supported" });
    }
    if (p("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(p("code_challenge"))) {
      return back({ error: "invalid_request", error_description: "PKCE with S256 is required" });
    }
    const resource = p("resource");
    if (resource && resource.replace(/\/$/, "") !== this.resource) {
      return back({ error: "invalid_target", error_description: "Unknown resource" });
    }

    if (req.method !== "POST") return this.loginForm(params, client.name);

    if (this.lockedOut()) {
      return this.loginForm(params, client.name, "Too many failed attempts. Try again in 15 minutes.", 429);
    }
    if (!timingSafeEqual(sha256(p("password")), this.passwordDigest)) {
      this.failedLogins.push(Date.now());
      return this.loginForm(params, client.name, "Wrong password.", 401);
    }
    this.failedLogins = [];

    const code = this.jwt.sign(
      "code",
      {
        jti: randomUUID(),
        client_id: p("client_id"),
        redirect_uri: redirectUri,
        code_challenge: p("code_challenge"),
        scope: p("scope") || "garmin",
      },
      CODE_TTL,
    );
    return back({ code });
  }

  private lockedOut(): boolean {
    const since = Date.now() - LOCKOUT_MS;
    this.failedLogins = this.failedLogins.filter((t) => t > since);
    return this.failedLogins.length >= MAX_FAILED_LOGINS;
  }

  // ---- Token ----------------------------------------------------------------

  private async token(req: Request) {
    if (req.method !== "POST") return oauthError("invalid_request", "Use POST", 405);
    const type = req.headers.get("content-type") ?? "";
    const params = type.includes("application/json")
      ? new URLSearchParams((await req.json().catch(() => ({}))) as Record<string, string>)
      : new URLSearchParams(await req.text());
    const p = (k: string) => params.get(k) ?? "";

    if (p("grant_type") === "authorization_code") {
      const code = this.jwt.verify<{
        typ: "code"; iat: number; jti: string; exp: number;
        client_id: string; redirect_uri: string; code_challenge: string; scope: string;
      }>(p("code"), "code");
      if (!code) return oauthError("invalid_grant", "Invalid or expired code");
      if (code.client_id !== p("client_id")) return oauthError("invalid_grant", "Code was issued to another client");
      if (p("redirect_uri") && code.redirect_uri !== p("redirect_uri")) {
        return oauthError("invalid_grant", "redirect_uri does not match");
      }
      const verifier = p("code_verifier");
      if (!verifier || sha256(verifier).toString("base64url") !== code.code_challenge) {
        return oauthError("invalid_grant", "PKCE verification failed");
      }
      this.pruneCodes();
      if (this.usedCodes.has(code.jti)) return oauthError("invalid_grant", "Code already used");
      this.usedCodes.set(code.jti, code.exp * 1000);
      return this.issueTokens(code.client_id, code.scope);
    }

    if (p("grant_type") === "refresh_token") {
      const refresh = this.jwt.verify<{ typ: "refresh"; iat: number; client_id: string; scope: string }>(
        p("refresh_token"),
        "refresh",
      );
      if (!refresh) return oauthError("invalid_grant", "Invalid or expired refresh token");
      if (p("client_id") && p("client_id") !== refresh.client_id) {
        return oauthError("invalid_grant", "Refresh token was issued to another client");
      }
      if (!this.client(refresh.client_id)) return oauthError("invalid_client", "Unknown client");
      return this.issueTokens(refresh.client_id, refresh.scope);
    }

    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
  }

  private issueTokens(clientId: string, scope: string) {
    const access = this.jwt.sign("access", { aud: this.resource, client_id: clientId, scope }, ACCESS_TTL);
    const refresh = this.jwt.sign("refresh", { client_id: clientId, scope, jti: randomUUID() }, REFRESH_TTL);
    return json({
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL,
      refresh_token: refresh,
      scope,
    });
  }

  private pruneCodes() {
    const now = Date.now();
    for (const [jti, exp] of this.usedCodes) if (exp < now) this.usedCodes.delete(jti);
  }

  // ---- HTML -----------------------------------------------------------------

  private loginForm(params: URLSearchParams, clientName: string, error = "", status = 200) {
    const keep = ["client_id", "redirect_uri", "response_type", "state", "code_challenge", "code_challenge_method", "scope", "resource"];
    const hidden = keep
      .filter((k) => params.has(k))
      .map((k) => `<input type="hidden" name="${k}" value="${esc(params.get(k)!)}">`)
      .join("");
    return this.html(
      `<h1>Garmin MCP</h1>
       <p><strong>${esc(clientName)}</strong> wants to read your Garmin data.</p>
       ${error ? `<p class="err">${esc(error)}</p>` : ""}
       <form method="post" action="/authorize">${hidden}
         <label for="pw">Password</label>
         <input id="pw" type="password" name="password" autocomplete="current-password" autofocus required>
         <button type="submit">Allow access</button>
       </form>`,
      status,
      // Chrome applies form-action to the redirect that follows the POST, so
      // the client's (already validated) redirect origin must be allowed too.
      new URL(params.get("redirect_uri")!).origin,
    );
  }

  private page(message: string, status: number) {
    return this.html(`<h1>Garmin MCP</h1><p class="err">${esc(message)}</p>`, status);
  }

  private html(body: string, status: number, redirectOrigin?: string) {
    const formAction = ["'self'", redirectOrigin].filter(Boolean).join(" ");
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Garmin MCP</title>
<style>
  body{font:16px/1.5 system-ui,sans-serif;background:#f5f5f4;color:#1c1917;display:grid;place-items:center;min-height:100vh;margin:0}
  main{background:#fff;padding:2rem;border-radius:12px;box-shadow:0 1px 3px #0002;width:min(360px,90vw)}
  h1{font-size:1.25rem;margin:0 0 .5rem}
  label{display:block;margin:1rem 0 .25rem;font-weight:600}
  input[type=password]{width:100%;box-sizing:border-box;padding:.6rem;border:1px solid #d6d3d1;border-radius:8px;font:inherit}
  button{margin-top:1rem;width:100%;padding:.7rem;border:0;border-radius:8px;background:#1c1917;color:#fff;font:inherit;cursor:pointer}
  .err{color:#b91c1c}
</style></head><body><main>${body}</main></body></html>`,
      {
        status,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`,
          "Referrer-Policy": "no-referrer",
        },
      },
    );
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
