# AI Visibility Scanner

**Leedly AI Visibility & Agent Readiness Scanner** — a lead-generation tool that scores how visible a business is to AI search engines (ChatGPT, Gemini, Perplexity, Google AI Mode) and delivers a branded report to capture qualified leads.

## Stack
- **Frontend**: Single-file HTML/CSS/JS — `public/index.html`
- **Backend**: Supabase Edge Function — `supabase/functions/submit-scan/index.ts`
- **Database**: Supabase PostgreSQL — 5 tables
- **Scoring APIs**: DataForSEO (SERP + Backlinks + LLM Mentions) and direct site checks

## Scoring model (v2, July 2026)

Both scores run 0–100 and the full range is reachable. Grade scale (same in
frontend and backend): A ≥ 86, B ≥ 71, C ≥ 56, D ≥ 41, F below.

**AI Visibility (0–100)** — measured signals:
| Signal | Source | Points |
|---|---|---|
| ChatGPT citations of the domain | DataForSEO LLM Mentions | up to 40 |
| Ranks top 10 for own brand name | DataForSEO SERP | 15 (+10 if #1) |
| Backlink volume | DataForSEO Backlinks | up to 15 |
| Domain rank | DataForSEO Backlinks | up to 20 |

**Agent Readiness (0–100)** — the function fetches the live site and checks:
HTTPS (10), JSON-LD schema (20, +5 for business types), robots.txt present (5),
AI crawlers not blocked — GPTBot / ClaudeBot / PerplexityBot / Google-Extended
(up to 20), llms.txt (10), sitemap.xml (10), title (5), meta description (5),
H1 (5), Open Graph (5).

**Measured vs estimated in the UI:** the ChatGPT row and the backlink/authority
card show measured API data. Other AI-platform rows are labeled `est.` and
derived from the measured visibility score. Competitor comparison rows are
anonymized estimates only — we never attach scores to real businesses we
haven't scanned.

## Cost controls
- **LLM Mentions is ~$0.10/call** (SERP + backlinks together are under $0.005).
- `scan_cache` reuses API findings per domain for 7 days — repeat scans are free.
- `rate_limits` caps scans at 15/hour and 60/day per IP, 6/day per domain.
- Every API call is logged in `api_usage_logs` with estimated cost.

## Repo Structure
```
ai-visibility-scanner/
├── public/
│   └── index.html              # Full scanner UI (HTML/CSS/JS)
├── supabase/
│   ├── functions/
│   │   └── submit-scan/
│   │       └── index.ts        # Edge Function — DataForSEO + site checks + DB writes
│   └── migrations/
│       ├── 20260704_rate_limits_and_cache.sql   # run BEFORE deploying the function
│       └── 20260706_enable_rls.sql              # run next: locks lead data behind RLS
├── .env.example
└── README.md
```

## Conversion tracking (leedly.com embed)

After a successful scan or report unlock, `doFetch()` posts `{ source: 'leedly-scanner', event: 'scan_completed' | 'scan_lead' }` to the parent window, restricted to `https://leedly.com`. No personal data goes in the message. Cloudflare Zaraz on leedly.com turns these into GA4 `scan_complete` / `generate_lead` and Meta `ScanComplete` / `Lead`. Keep that line if the app is regenerated from Claude Design, and keep `index.html` and `public/index.html` identical (Pages deploys `public/`).

## Deploying an update
1. Run `supabase/migrations/20260704_rate_limits_and_cache.sql`, then
   `supabase/migrations/20260706_enable_rls.sql`, in the Supabase SQL editor.
   The RLS migration blocks the public `anon` key from reading lead data; the
   Edge Function uses the service-role key and is unaffected.
2. Push to `main` — GitHub Actions deploys Pages (`public/`) and the Edge Function.
3. Root `index.html` is a copy of `public/index.html`; keep them in sync.

## Environment Variables (Edge Function Secrets)
| Variable | Description |
|---|---|
| `DATAFORSEO_LOGIN` | DataForSEO account email |
| `DATAFORSEO_PASSWORD` | DataForSEO API password |
| `GHL_API_KEY` | GoHighLevel API key (optional, lead sync) |
| `GHL_LOCATION_ID` | GoHighLevel location (optional, lead sync) |
| `SUPABASE_URL` | Auto-injected by Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | Auto-injected by Supabase |

## Database Schema
- **scan_requests** — lead form submissions
- **scan_results** — AI visibility & agent readiness scores
- **api_usage_logs** — DataForSEO cost tracking
- **rate_limits** — abuse prevention (per-IP and per-domain counters)
- **scan_cache** — cached DataForSEO findings per domain (7-day TTL)

## Edge Function Endpoint
`POST https://ywhhzhhbfzkcknljlwow.supabase.co/functions/v1/submit-scan`

Initial scan: `{ website_url }`. Returns `scan_request_id` with the measured findings.

Report unlock: `{ website_url, scan_request_id, email, lead_source? }`. Email is the only visitor field. The server attaches it to the matching completed scan and responds with `contact_saved: true` only after the update succeeds. The client retains the original findings and does not run a second scan. Profile fields and marketing consent are not inferred from an unlock.

Returns: ai_visibility_score, agent_readiness_score, overall_grade (A–F), top_issues, top_opportunities, technical_findings (site checks + LLM mentions), recommended_offer

---
Built by Leedly · [leedly.com](https://leedly.com)

## Scorecards and report pages (2026-11-21)

- `supabase/functions/scan-report`: public, JWT off. `/scan-report/<scan_results.id>.png` (1200x630 scorecard) and `.json` (measured facts, no contact details). Answers only when ChatGPT mentions and the home page were both measured; anything else is 404 so a partial scan never shows a made-up score.
- `report_url` is set by the trigger in `migrations/20261121_scan_report_url.sql` to `https://report.leedly.com/r/<id>` for measured scans. The sales ledger's scanner-sync copies it to `leads.report_url`.
- report.leedly.com is Cloudflare Pages project `scan-reports` (code in ~/Projects/scan-reports, noindex), which renders the page and proxies the image.


## Results and email-only unlock (December 7, 2026)

The results screen shows a complete, useful first recommendation before the email gate. The recommendation must be supported by an explicitly measured finding; unknown checks must never be presented as missing. If no supported fix is available, the screen explains the available coverage rather than inventing a defect. Scores remain available in secondary details.

The report opens in the browser after contact saving succeeds. This flow does not send an email or create a marketing opt-in. Keep the privacy link and follow-up expectations visible. Database contact-save success and CRM sync status are separate outcomes.

The database's existing `notify_lead_hook` calls `notify-lead` on scanner writes. That deployed function announces a newly added email to the existing Slack destination; repeat updates with the same email are skipped. Do not create another notification path for unlocks. The submit function retains the existing GHL contact upsert using saved scan findings.

### Verification and deployment

- Frontend: `node --test tests/frontend.test.mjs`.
- Backend: `deno test --allow-env --allow-read tests/backend.test.ts`.
- Edit `src/scanner.html`, run `node scripts/build-frontend.mjs`, then verify `node scripts/build-frontend.mjs --check`. The script maintains identical root and public HTML bundles; do not edit their serialized template directly.
- GitHub Pages serves `public/`. The deployment workflows run the matching regression tests before deployment.
- Preserve the existing public invocation setting of `submit-scan` and `scan-report` (`verify_jwt = false`); frontend anon credentials are public, while service credentials remain server-only.
- After a release, verify the real embed at `https://leedly.com/ai-visibility-scan/`: URL scan, supported first fix or honest coverage state, email-only unlock, unchanged scan ID and scores, saved contact readback, and parent conversion event. Use a clearly labeled reserved test address and keep test records separate from qualified leads.

Clayton approved implementation and live release in the December 7, 2026 CRO redesign chat. The approved local preview was illustrative; production recommendations come from scan evidence. No scoring model changes are part of this redesign.
