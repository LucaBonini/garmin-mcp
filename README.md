# garmin-mcp

A small, read-only [MCP](https://modelcontextprotocol.io) server that exposes your own Garmin Connect data through Garmin's official **Personal API**. Built with Bun and the official MCP TypeScript SDK, served over Streamable HTTP and protected by a static bearer token.

## How it works

```
MCP client ──Bearer MCP_AUTH_TOKEN──▶ /mcp (this server) ──Bearer JWT──▶ personal.connectapi.garmin.com
                                                          ▲
                              GARMIN_PERSONAL_API_KEY ────┘ exchanged for a 24h JWT, cached in memory
```

- Your Garmin **Personal API key** never leaves the server. It is exchanged for a short-lived JWT, which is cached and refreshed one hour before expiry, or immediately if Garmin answers 401.
- Clients authenticate with `Authorization: Bearer <MCP_AUTH_TOKEN>`. The comparison is constant-time. Any other request to `/mcp` gets a 401.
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
| `MCP_AUTH_TOKEN` | yes | Secret that clients send as a bearer token, at least 32 characters. Generate one with `openssl rand -hex 32`. |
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
2. Under **Environment**, set `GARMIN_PERSONAL_API_KEY`, `MCP_AUTH_TOKEN` and optionally `TZ`.
3. Under **Domains**, add your domain (for example `garmin.example.com`), container port `3000`, HTTPS on with Let's Encrypt.
4. Deploy, then check:

```bash
curl https://garmin.example.com/health          # ok
curl -X POST https://garmin.example.com/mcp      # 401 without the token
```

## Connect a client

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

Claude.ai custom connectors expect OAuth rather than a static header, so they are not supported by this setup.

## Security notes

- Keep `MCP_AUTH_TOKEN` and the Garmin key only in Dokploy's environment, never in git.
- To revoke access, rotate `MCP_AUTH_TOKEN` in Dokploy and redeploy. To revoke Garmin access, delete the key in Garmin Connect.
- The server only reads data; there are no write tools.
