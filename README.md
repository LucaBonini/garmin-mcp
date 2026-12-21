# garmin-mcp

A small, read-only [MCP](https://modelcontextprotocol.io) server that exposes your own Garmin Connect data through Garmin's official **Personal API**. Built with Bun and the official MCP TypeScript SDK, served over Streamable HTTP. Only you can use it: clients authenticate with a static bearer token or with a single-user OAuth login (for Claude.ai custom connectors).

## How it works

```
MCP client ──Bearer MCP_AUTH_TOKEN──▶ /mcp (this server) ──Bearer JWT──▶ personal.connectapi.garmin.com
                                                          ▲
                              GARMIN_PERSONAL_API_KEY ────┘ exchanged for a 24h JWT, cached in memory
```

- Your Garmin **Personal API key** never leaves the server. It is exchanged for a short-lived JWT, which is cached and refreshed one hour before expiry, or immediately if Garmin answers 401.
- Clients authenticate with `Authorization: Bearer <token>`, where the token is either the static `MCP_AUTH_TOKEN` or an OAuth access token issued by this server. Any other request to `/mcp` gets a 401.
- The server is stateless: each request builds a fresh MCP server, so restarts and redeploys never break a session.
- `GET /health` is public and returns `ok`, for Dokploy/Docker health checks.

## Tools

All tools are read-only. Dates are `YYYY-MM-DD`. If you leave the dates out, ranges cover the last 7 days and single-day tools use today (in `TZ`).

| Area | Tools |
| --- | --- |
| Daily wellness | `get_daily_summaries`, `get_daily_steps`, `get_daily_stress`, `get_daily_hydration`, `get_body_battery`, `get_heart_rate`, `get_spo2`, `get_wellness_activity_summaries` |
| Sleep & recovery | `get_sleep`, `get_sleep_summaries`, `get_hrv`, `get_hrv_summaries` |
| Fitness | `get_vo2_max`, `get_fitness_age`, `get_heart_rate_zones` |
| Body & nutrition | `get_weight` (defaults to 30 days), `get_weight_goals`, `get_food_logs`, `get_menstrual_cycle_summary` |
| Activities | `search_activities`, `get_activity`, `get_activity_workouts`, `get_activity_types` |
| Profile | `get_profile_settings` |

Endpoints mirror Garmin's own client, [garmin/connect-personal-api-python](https://github.com/garmin/connect-personal-api-python).

## Configuration

| Variable | Required | Description |
| --- | --- | --- |
| `GARMIN_PERSONAL_API_KEY` | yes | From Garmin Connect › Settings › [Personal API Key](https://connect.garmin.com/app/settings/personalApiToken). Shown only once when created. |
| `MCP_AUTH_TOKEN` | yes, unless OAuth is on | Static bearer token for clients that can send headers, at least 32 characters. Generate one with `openssl rand -hex 32`. |
| `PUBLIC_URL` | for OAuth | Public HTTPS address of the server, without `/mcp`, e.g. `https://garmin.example.com`. |
| `OAUTH_PASSWORD` | for OAuth | The password you type on the login page, at least 12 characters. |
| `JWT_SECRET` | for OAuth | Signs all OAuth tokens, at least 32 characters (`openssl rand -hex 32`). Changing it logs out every client. |
| `OAUTH_ALLOWED_REDIRECT_HOSTS` | no | HTTPS hosts allowed as OAuth redirect targets. Default `claude.ai,claude.com`. Loopback (`http://localhost`) is always allowed. |
| `TZ` | no | Time zone for "today". Default `Europe/Rome`. |
| `PORT` | no | Default `3000`. |
| `GARMIN_PERSONAL_API_BASE_URL` | no | Override the Garmin base URL (used by tests). |

## Run locally

```bash
bun install
cp .env.example .env   # fill in the two secrets
bun run dev            # http://localhost:3000/mcp
bun test               # end-to-end tests against a fake Garmin API
```

## Deploy on Dokploy

1. In Dokploy, create an **Application**, source **GitHub**, this repo, branch `main`, build type **Dockerfile**.
2. Under **Environment**, set `GARMIN_PERSONAL_API_KEY`, `MCP_AUTH_TOKEN`, the OAuth variables (`PUBLIC_URL`, `OAUTH_PASSWORD`, `JWT_SECRET`) and optionally `TZ`.
3. Under **Domains**, add your domain (for example `garmin.example.com`), container port `3000`, HTTPS on with Let's Encrypt.
4. Deploy, then check:

```bash
curl https://garmin.example.com/health          # ok
curl -X POST https://garmin.example.com/mcp      # 401 without the token
curl https://garmin.example.com/.well-known/oauth-authorization-server   # OAuth metadata
```

## Connect a client

**Claude.ai, Claude Desktop and mobile (OAuth)**

1. Settings › Connectors › **Add custom connector**.
2. URL: `https://garmin.example.com/mcp`. Leave the OAuth client ID and secret empty.
3. Click **Connect**. A login page from your server opens: type `OAUTH_PASSWORD` once.

The connector then works everywhere you use Claude. Access tokens last 1 hour and are refreshed automatically for 30 days.

**Claude Code**

```bash
claude mcp add --transport http garmin https://garmin.example.com/mcp \
  --header "Authorization: Bearer $MCP_AUTH_TOKEN"
```

**Any client with JSON config** (Cursor, Claude Desktop via `mcp-remote`, ...)

```json
{
  "mcpServers": {
    "garmin": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://garmin.example.com/mcp",
               "--header", "Authorization:Bearer ${MCP_AUTH_TOKEN}"],
      "env": { "MCP_AUTH_TOKEN": "<your token>" }
    }
  }
}
```

## OAuth details

A minimal, single-user OAuth 2.1 authorization server is built in and needs no database:

- Discovery: `/.well-known/oauth-protected-resource` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414). The 401 from `/mcp` points to them.
- `/register`: dynamic client registration (RFC 7591). Only redirect URIs on `claude.ai`, `claude.com` or loopback are accepted. The client ID is a signed token, so nothing is stored.
- `/authorize`: authorization code with PKCE (S256 required). Shows a password-only login page. After 5 wrong passwords in 15 minutes, logins are blocked for 15 minutes.
- `/token`: exchanges a code (single use, valid 5 minutes) or a refresh token for a new access token (1 hour) and refresh token (30 days).
- Every token is an HS256 JWT signed with `JWT_SECRET`, with a type claim so one kind cannot be used as another.

## Security notes

- Keep `MCP_AUTH_TOKEN`, `OAUTH_PASSWORD`, `JWT_SECRET` and the Garmin key only in Dokploy's environment, never in git.
- To revoke access, rotate `MCP_AUTH_TOKEN` (static clients) or `JWT_SECRET` (all OAuth clients) in Dokploy and redeploy. To revoke Garmin access, delete the key in Garmin Connect.
- The server only reads data; there are no write tools.
