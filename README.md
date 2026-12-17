# Briefly

Private multi-user news briefing app built with React, Vite, Express, PostgreSQL, and the Gemini API. Configured to run at $0/month on Vercel Hobby, Supabase Free Postgres, GitHub Actions Free, and an unbilled Google AI Studio Free Tier key.

## Modes

- **Link Brief Mode:** Paste or attach one or more HTTP/HTTPS article URLs, pick a category (`Brand`, `Industry`, `Competition`, `General`), and submit with no extra prompt. Reads articles via Gemini `urlContext` (`googleSearch` off), strips hosting outlet names while keeping cited entities, auto-retries blocked URLs twice, and supports inline retry, text paste, or PDF fallback per failed link.
- **Research Mode:** Submit a topic question without article URLs for a grounded briefing (Headline, short version, key points, brand takeaway) with live search fallback notice if free-tier search quota rejects.

## Architecture

- **Frontend (`src/`):** React 19 and Vite SPA compiled into `dist/`. No `VITE_` secrets and no `@google/genai` browser imports.
- **Backend (`server/`, `api/index.ts`):** Express 5 API mounted at `/api/*` for local Node (`server/index.ts`) and Vercel Functions (`api/index.ts` via `vercel.json`).
- **Database (`server/db/migrations/`):** Postgres tables with Row Level Security enabled, Argon2id password hashing, invite-only account limits (6 active / 10 lifetime with a hard-delete trigger), 14-day recent history, 30-day cross-device deleted recovery, 2-year saved retention, and Postgres quota tracking.
- **Maintenance (`GET /api/cron/maintenance`):** Endpoint guarded by `Authorization: Bearer ${CRON_SECRET}` that pings Postgres and cleans expired sessions, summaries, generation sessions, RPM buckets, and temporary Gemini Files.

## Prerequisites (macOS)

- Node.js 22+ and `pnpm`
- Local PostgreSQL (`postgresql@16` or similar) for development and tests
- Google AI Studio Free Tier `GEMINI_API_KEY` (no billing account required)

## Local Development

1. Install dependencies:
   ```bash
   pnpm install
   ```

2. Copy `.env.example` to `.env` and fill in `DATABASE_URL`, `SESSION_SECRET`, `CRON_SECRET`, and `GEMINI_API_KEY`:
   ```bash
   cp .env.example .env
   ```

3. Run migrations and create your first account:
   ```bash
   pnpm db:migrate
   pnpm admin:users add you@example.com "Your Name"
   ```

4. Start client and server dev servers (`http://localhost:5173`):
   ```bash
   pnpm dev
   ```

## Managing Users (`pnpm admin:users`)

Accounts are invite-only (maximum 6 active, 10 lifetime). The CLI reads `.env` or a gitignored `.env.admin`:

```bash
pnpm admin:users list
pnpm admin:users add colleague@example.com "Colleague Name"
pnpm admin:users deactivate colleague@example.com
pnpm admin:users reactivate colleague@example.com
pnpm admin:users reset-password colleague@example.com
```

To manage a remote Supabase database from macOS without changing `.env`, create `.env.admin` with `ADMIN_DATABASE_URL=...` and pass `--env .env.admin`:

```bash
pnpm admin:users --env .env.admin list
pnpm admin:users --env .env.admin add you@example.com "Your Name"
```

Created and reset accounts receive a one-time random temporary password and must set a new password (12+ characters) on next login.

## Free Tier & Vercel Hobby Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_FREE_TIER_MODE` | `true` | Enables unbilled Free Tier guardrails |
| `GEMINI_GROUNDING_MODE` | `auto` | Uses Google Search grounding when available; falls back to input/note-only summary with a notice when search quota rejects (`required` / `off` also supported) |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Primary model |
| `GEMINI_FALLBACK_MODEL` | `gemini-3.8-flash` | Fallback model on upstream `404`/`503` responses |
| `GEMINI_DISCOVERY_MODEL` | `gemini-2.5-flash-lite` (Free Tier) / `GEMINI_MODEL` | Model used for Brand News Discovery (`googleSearch` grounding), with fallback on `404`/`503` |
| `GEMINI_DISCOVERY_MAX_ITEMS` | `6` | Maximum discovered news stories returned per query (`1`–`10`) |
| `GEMINI_EFFORT` | `low` | Keeps thinking token usage inside Free Tier TPM limits |
| `GEMINI_MAX_OUTPUT_TOKENS` | `2048` | Caps output token count per response |
| `DAILY_GENERATION_LIMIT` | `10` | Daily generation and follow-up limit per user |
| `GLOBAL_DAILY_GENERATION_LIMIT` | `40` | Daily generation limit shared across all accounts |
| `GLOBAL_RPM_LIMIT` | `4` | Per-minute rate limit backed by Postgres |
| `MAX_SINGLE_FILE_MB` / `MAX_UPLOAD_TOTAL_MB` | `4` / `4` | Keeps multipart uploads below Vercel Hobby's 4.5 MB payload limit |
| `BRAND_CONFIG_JSON` | optional | JSON override for default sector/competitor presets; falls back to `config/brand.json` or `config/brand.example.json` |

## Vercel Hobby + Supabase Production Setup

1. **Supabase Free Postgres:**
   - Put the **Transaction Pooler** URI (port `6543`, `?sslmode=require`) into Vercel's `DATABASE_URL` with `DB_SSL=true`. Pool size is capped at `max: 1` on Vercel serverless (`max: 2` for external pooler connections).
   - Put the **Direct / Session** URI (port `5432`) into local `.env.admin` (`ADMIN_DATABASE_URL=...`) for running `pnpm db:migrate` and `pnpm admin:users` from macOS.

2. **Vercel Hobby:**
   - Import the private GitHub repository in Vercel with root directory `.`.
   - `vercel.json` builds `dist/` using `pnpm build:client`, routes `/api/*` to `api/index.ts`, bundles `config/brand.example.json`, and schedules a daily cron at `0 3 * * *`.
   - Set server variables in Vercel Project Settings (`NODE_ENV=production`, `APP_ORIGIN`, `SESSION_SECRET`, `CRON_SECRET`, `DATABASE_URL`, `DB_SSL=true`, `GEMINI_API_KEY`, and the quota settings above). Do not prefix secrets with `VITE_`.

3. **Keep-Alive Cron (Preventing Supabase 7-Day Pause):**
   - Supabase pauses free databases after 7 days with no traffic.
   - `.github/workflows/keep-alive.yml` requests `GET /api/cron/maintenance` every 6 hours and fails the workflow if the status is not `200`.
   - Add two repository secrets in GitHub (**Settings -> Secrets and variables -> Actions**):
     - `APP_URL`: your production Vercel URL (e.g., `https://briefly.vercel.app`)
     - `CRON_SECRET`: the exact `CRON_SECRET` stored in Vercel

## Testing & Monitoring

Run checks locally:

```bash
pnpm typecheck
pnpm build
pnpm test
python3 tests/e2e/briefly.py
```

Check production status:
- **GitHub Actions:** Inspect **Actions -> Supabase Keep-Alive & Maintenance** for 6-hourly passing runs.
- **Vercel Logs:** Check `/api/cron/maintenance` JSON logs (`userCount`, `purged`, `ephemeralFilesCleaned`).
- **Google AI Studio:** Monitor Free Tier RPM/TPM/RPD usage.

## Rotating Secrets

- **`SESSION_SECRET`:** Generate a 32+ byte random string, update Vercel Environment Variables, and redeploy. To revoke all active sessions immediately, run `DELETE FROM sessions;` in Postgres.
- **`CRON_SECRET`:** Generate a 32+ byte random string, update Vercel Environment Variables and the `CRON_SECRET` GitHub Actions secret, redeploy on Vercel, and trigger **Actions -> Supabase Keep-Alive & Maintenance -> Run workflow**.
- **`GEMINI_API_KEY`:** Create a restricted key in Google Cloud / AI Studio limited to the Generative Language API, update `GEMINI_API_KEY` in Vercel, redeploy, and delete the old key.
