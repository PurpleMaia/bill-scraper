# Deployment Configuration

What must be configured on each Dokku app so a deploy actually works — and how prod
(`main` → production) differs from local dev and the `dev` → sandbox app.

Deploy is **push-to-deploy via Dokku** (`.github/workflows/`): pushing `dev` deploys to the
sandbox app (`foodplus-dev`), pushing `main` deploys to production. A push auto-deploys, so
config must already be in place on the target app *before* you push.

---

## 1. Environment variables (Dokku `config:set`)

Local dev reads these from `.env` in the main checkout. **Dokku does NOT read `.env`** — each
app needs its vars set with `dokku config:set <app> KEY=VALUE`. Set them on the sandbox app and,
separately, on the production app.

| Variable | Required? | Used by | Notes / prod vs. sandbox |
|---|---|---|---|
| `DATABASE_URL` | **Required** | Kysely (`db/kysely/client.js`) | **Different per env** — sandbox and prod must point at their own Postgres/Supabase DBs. Never share. |
| `RESEND_API_KEY` | Required for email | Notifications (`server/services/notifications/`) | Enables status digests, deadline warnings, and cron/scrape alerts. If unset, email is skipped (logged, non-fatal). |
| `ALERT_EMAIL` | Recommended | `cron-alerts.js` | Where cron/scrape alerts go. Defaults to `data@purplemaia.org` if unset. **Prod should point at the real ops address, not a personal one.** |
| `EMAIL_FROM` | Recommended | `bill-updates-digest.js`, `send-digest-all-users.js` | From-address for **user-facing** email (daily digest, deadline warnings, bill updates), e.g. `Hawaiʻi Bill Tracker <updates@your-verified-domain>`. Falls back to `ALERT_FROM`, then the resend.dev test sender. **Must be on the Resend-verified domain.** |
| `ALERT_FROM` | Optional | `cron-alerts.js` | From-address for **internal** cron/scrape alerts sent to `ALERT_EMAIL`. Defaults to `Food+ Alerts <onboarding@resend.dev>` (a Resend test sender). **Prod should use a verified domain sender**, not the resend.dev default. |
| `BETTERSTACK_HEARTBEAT_URL` | Recommended (prod) | `cron-scrape.js` | Better Stack heartbeat URL. Pinged when the daily scrape finishes (`/fail` appended on a crash or when both chambers scrape 0 bills). Unset = no ping. Use a **separate heartbeat per app** so sandbox runs don't mask a missed production run. |
| `OPENAI_API_KEY` | Required for food classifier | `llmService.js` | Food-related classifier only (NOT the bill-stage classifier, which is deterministic). |
| `OPENAI_BASE_URL` | Required for food classifier | `llmService.js` | Base URL for the OpenAI-compatible endpoint. |
| `VLLM` / `LLM` | Required for food classifier | `llmService.js` | Model name (`VLLM` takes precedence over `LLM`). |
| `VITE_SUPABASE_URL` | Required (frontend build) | SPA | Baked in at **build** time (Vite). Must be present when the build runs. Different per env. |
| `VITE_SUPABASE_ANON_KEY` | Required (frontend build) | SPA | Baked in at build time. Different per env. |
| `APP_URL` | **Required on prod** | `bill-updates-digest.js`, `authBroker.js` | Base URL of the bill-tracker app. Used for email links **and** sign-in (brokered to `APP_URL/api`). Email links default to `https://foodplus.purplemaia.org`, but sign-in falls back to the **dev** tracker when unset, so set it explicitly on every app. **Sandbox should point at the sandbox tracker** so links and sign-in don't hit prod. |
| `BILL_TRACKER_API_URL` | Optional override | `server/services/auth/authBroker.js` | Base URL of the bill-tracker API that sign-in, session checks and logout are brokered to (no trailing `/auth`). **Defaults to `APP_URL` + `/api`**, so each environment follows its own `APP_URL`. Set this only if the tracker API is not at `APP_URL/api`. If neither is set, falls back to `https://dev-bill-tracker.purplemaia.org/api`. |
| `PORT` | Optional | `server/index.js` | Defaults to 3000. Dokku sets this automatically; usually leave unset. |
| `DB_POOL_MAX` | Optional | `db/kysely/client.js` | Max Postgres pool connections. Defaults to 10. |

The sim reset/seed scripts (`scripts/sim/reset.js`, `seed.js`, `seed-committees.js`) and
`scripts/seed-e2e-notifications.js` refuse to run when `NODE_ENV=production`
(`server/services/productionGuard.js`). The deployed apps run with that set, so those scripts
only run from a local checkout. The guard cannot see which database `DATABASE_URL` points at —
never run them locally with `.env` aimed at the production DB.

### Set them:

```bash
# On the Dokku host, per app (repeat for the production app name):
dokku config:set foodplus-dev \
  DATABASE_URL=... \
  RESEND_API_KEY=... \
  EMAIL_FROM="Hawaiʻi Bill Tracker <updates@your-verified-domain>" \
  ALERT_EMAIL=... \
  OPENAI_API_KEY=... OPENAI_BASE_URL=... VLLM=... \
  VITE_SUPABASE_URL=... VITE_SUPABASE_ANON_KEY=... \
  APP_URL=...
```

`config:set` triggers a rebuild automatically. Dokku exposes config vars to the **build**
environment too (the `Adding BUILD_ENV to build environment` build-log line), so build-time needs
(`VITE_*`) are covered by the same command.

---

## 2. Scheduled cron

`app.json` declares a `@daily` cron running `npm run cron:scrape` (scrape → classify → notify).
This is picked up by the Dokku cron/scheduler on deploy. There is **no local scheduler** — running
the dev server does not fire the cron; run `npm run cron:scrape` manually to test locally.

---

## 3. Postgres server: idle-session timeout (one-time, per database)

**Symptom if skipped:** scrapes fail with `sorry, too many clients already` (SQLSTATE `53300`).

The Postgres server allows 100 connections (`max_connections`), shared by the app, the cron and
anyone connected with a GUI client (DBeaver etc.). External clients reach Postgres through dokku's
docker-proxy, which keeps the server-side socket open after the real client has gone away. So
every closed DBeaver window or killed script leaves a dead **idle** session that Postgres never
reaps, and they pile up until the cap is full. The sandbox DB hit 99/100 this way twice (2026-07,
2026-11). The app itself doesn't leak: its pool closes idle connections after 10s.

**Fix:** have Postgres end idle sessions itself. Run once as the `postgres` superuser on **each**
database (sandbox `civtrack_dev` was done 2026-11-03; **production still needs it**):

```sql
ALTER DATABASE <prod_db_name> SET idle_session_timeout = '2h';
```

This applies to new sessions only, so clear any existing zombies once (see below). Verify:

```sql
SELECT name, setting, source FROM pg_settings WHERE name = 'idle_session_timeout';
-- expect setting = 7200000 (ms), source = database
```

**Safety nets in code** (`db/kysely/connection-health.js`), which don't replace the timeout:

- `connectWithRetry`: every pool checkout retries with exponential backoff (1s → 30s cap,
  6 retries) on `53300`/`57P03`, so a brief spike at the cap doesn't fail a query.
- `reapIdleConnections`: runs at the start of `npm run cron:scrape` and `npm run scrape:recover`.
  It terminates sessions on the current DB that have been idle for >2h. It can't help when the
  server is *already* at 100/100, because it needs a connection slot to run. That's why the
  server-side timeout is the real fix.

**Diagnose / manual purge:**

```sql
-- Who holds the slots?
SELECT datname, state, application_name, count(*), min(state_change) AS oldest
FROM pg_stat_activity WHERE backend_type = 'client backend'
GROUP BY 1, 2, 3 ORDER BY 4 DESC;

-- Purge sessions idle > 2h on this DB (same as reapIdleConnections)
SELECT count(*) FILTER (WHERE pg_terminate_backend(pid))
FROM pg_stat_activity
WHERE datname = current_database() AND pid <> pg_backend_pid()
  AND backend_type = 'client backend' AND state LIKE 'idle%'
  AND state_change < now() - interval '2 hours';
```

Do **not** reach for PgBouncer for this. It solves concurrent demand, not leaked idle sessions.

---

## 4. Quick pre-deploy checklist (per app)

- [ ] `DATABASE_URL` set to *this env's* database (not shared across envs)
- [ ] `RESEND_API_KEY` set; `EMAIL_FROM` (user email) / `ALERT_EMAIL` / `ALERT_FROM` (ops alerts) point at the right (prod-appropriate) addresses
- [ ] `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `VLLM` set (food classifier)
- [ ] `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` set (needed at build time)
- [ ] `APP_URL` overridden on sandbox so email links don't point at prod
- [ ] `APP_URL` is the production bill-tracker URL on prod: sign-in is brokered to `APP_URL/api` (unless `BILL_TRACKER_API_URL` overrides it)
- [ ] `idle_session_timeout = '2h'` set on *this env's* database (§3); otherwise dead sessions fill the 100-connection cap
