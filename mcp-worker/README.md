# Leedly AI Visibility MCP (closed preview)

A free remote MCP server with one tool, `scan_domain(url, email?, consent?)`, that wraps the AI Visibility
Scanner's `submit-scan` function. It has no access to LIA, client data or any database besides its own limiter
counters. Status: **closed**. Not listed, not announced, every call needs an access key until Clayton says go.

- Endpoint: `https://leedly-ai-visibility-mcp.clayton-492.workers.dev/mcp/<access key>` (workers.dev only)
- Add to Claude: Settings > Connectors > Add custom connector > paste the URL with the key.
- Transport: stateless Streamable HTTP, JSON responses, no sessions, no OAuth.

## What a call does

1. Resolves the caller: access key (path `/mcp/<key>` or `Authorization: Bearer <key>`) looked up in KV
   `KEYS` as `key:<first 32 hex of sha256(key)>` = `{label, per_hour, per_day, disabled?}`. No key = 401 while
   `OPEN_MODE` is `"false"`.
2. Reserves a slot in the `Limiter` Durable Object (one global instance, so counts are atomic):
   - per key: the key's `per_hour` / `per_day`
   - per caller IP (`cf-connecting-ip`): `IP_PER_HOUR` 60, `IP_PER_DAY` 120 (a talk room shares one Wi-Fi IP)
   - global calls a day: `GLOBAL_CALLS_PER_DAY` 400
   - global **new domains** a day (UTC): `GLOBAL_NEW_DOMAINS_PER_DAY` 100. A domain counts once a day. It is
     conservative: a domain already in the scanner's 7-day cache costs nothing but still counts.
   - At 80% of the domain budget, and again at 100%, it posts one alert (see Alerts).
3. Calls `submit-scan` with `x-leedly-gateway-key` (shared secret) and `x-leedly-client-ip`, so the scanner
   counts each MCP caller by their own IP (`mcp:<ip>`) instead of the Worker's shared Cloudflare IP.
4. Sends `email` + `consent_given: true` upstream only when the caller passed an email **and** `consent: true`.
   Otherwise the scan is scores only and creates no GHL contact. Lead source is `mcp` (GHL tag `src-mcp`).
5. Returns the scores, grade, top issues, top fixes, the report.leedly.com link (when the scan is fully
   measured) and the booking link `BOOK_URL`.
6. If the scanner refuses (429/503) the domain slot is given back, since nothing was spent.

## Cost per new domain: about $0.127

Source: DataForSEO price list, `GET /v3/appendix/user_data`, account support@leedly.com, read 2026-12-18 UTC.
A cache-miss scan makes three calls:

| Call | Price |
|---|---|
| `serp/google/organic/live/advanced` | $0.002 per request |
| `backlinks/summary/live` | $0.024 per request + $0.000036 per result (1 result) |
| `ai_optimization/llm_mentions/aggregated_metrics/live` | $0.10 per request + $0.001 per result (1 result) |
| **Total** | **$0.127036** |

The scanner's old code comment said "about $0.10" and its usage log priced backlinks at $0.0025 (10x low);
both are corrected in the same PR. A cache hit (domain scanned in the last 7 days with all signals measured)
costs $0. Budget 100 new domains a day = at most about $12.70 a day.

Account limits on the same read: balance **$10.61**, daily spend cap **$40**. The balance covers about 83 new
domains in total across the website scanner and this MCP. Not verified: that the scanner's
`DATAFORSEO_LOGIN` secret is this same account (secrets aren't readable).

## Admin

- Usage: `curl -H "Authorization: Bearer $ADMIN_TOKEN" https://leedly-ai-visibility-mcp.clayton-492.workers.dev/admin/usage?days=7`
  returns per day: calls, allowed, denied by reason, scans ok/failed, leads (email+consent), new domains, spend
  estimate. Emails are never stored by the Worker.
- New key: `printf %s "$KEY" | shasum -a 256 | cut -c1-32` then
  `npx wrangler kv key put --remote --namespace-id 26cc5f0d56c4452eaf897fb0a193b113 "key:<hash>" '{"label":"...","per_hour":60,"per_day":150}'`.
  Disable: same put with `"disabled":true`.
- Local copies of the secrets and keys: `~/.config/leedly-mcp/.env` on Clayton's Mac (never in git).
- Daily cron (04:17 UTC) prunes limiter state older than 35 days.

## Alerts

`ALERT_SLACK_WEBHOOK` (a hooks.slack.com URL bound to Clayton's DM) or `SLACK_BOT_TOKEN` + `SLACK_ALERT_CHANNEL`.
Neither is set yet, so alerts go to the Worker log only (`wrangler tail`). Internal alerts only, never to a lead.

## Deploy

```
npm install
npx tsc --noEmit
npx wrangler deploy
```

Secrets: `MCP_GATEWAY_SECRET` (same value as the scanner's Supabase secret), `ADMIN_TOKEN`.

## Going live (Clayton's go only)

1. Merge the scanner PR and set the Supabase secret `MCP_GATEWAY_SECRET` (until then the scanner ignores
   the forwarded IP, the `mcp` source and the report link).
2. Point an alert destination at Clayton's DM.
3. Top up DataForSEO so the balance covers the daily budget.
4. Either hand out keys per talk, or set `OPEN_MODE` to `"true"` (keyless callers get `KEYLESS_PER_HOUR` 3).
