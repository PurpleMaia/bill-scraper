import pg from 'pg'
import { connectWithRetry } from './connection-health.js'

// Single-flight guard for the scrape pipeline. The cron runs twice a day and
// `npm run scrape:recover` runs the same pipeline from a laptop; two overlapping
// runs interleave status_updates writes, mis-detect status changes, and can
// email followers twice. A Postgres advisory lock lets only one run proceed.
//
// The lock lives on a DEDICATED connection (not the shared pool), so it never
// takes a pool slot away from the scrape, and is released automatically if the
// process dies (the session ends). That session would otherwise sit idle for
// the whole scrape — and idle sessions >2h get killed by reapIdleConnections
// (and by idle_session_timeout if it's set), silently dropping the lock — so a
// heartbeat query keeps it active.

const HEARTBEAT_MS = 5 * 60 * 1000

// Shared by server/cron-scrape.js and scrape.js so the deployed cron and the
// local recovery scraper exclude each other too.
export const SCRAPE_LOCK = 'bill-scraper:daily-scrape'

async function defaultConnect() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    keepAlive: true,
    keepAliveInitialDelayMillis: 30_000,
    application_name: 'bill-scraper-run-lock',
  })
  await client.connect()
  return client
}

/**
 * Runs `job` only if no other process holds the advisory lock `name`.
 *
 * @template T
 * @param {string} name lock name (hashed to the advisory lock key)
 * @param {() => Promise<T>} job
 * @returns {Promise<{ acquired: true, result: T } | { acquired: false }>}
 */
export async function withRunLock(name, job, {
  connect = () => connectWithRetry(defaultConnect),
  heartbeatMs = HEARTBEAT_MS,
  log = console,
} = {}) {
  const client = await connect()
  // A socket error on an unlistened Client crashes the process.
  client.on('error', (err) => log.warn?.(`[LOCK] connection error (lock "${name}" may be lost):`, err?.message || err))

  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [name])
    if (!rows[0]?.locked) {
      log.warn?.(`[LOCK] "${name}" is held by another run; skipping.`)
      return { acquired: false }
    }
    log.log?.(`[LOCK] Acquired "${name}".`)

    const heartbeat = setInterval(() => {
      client.query('SELECT 1').catch((err) => {
        log.warn?.(`[LOCK] heartbeat failed (lock "${name}" may be lost):`, err?.message || err)
      })
    }, heartbeatMs)
    heartbeat.unref?.()

    try {
      return { acquired: true, result: await job() }
    } finally {
      clearInterval(heartbeat)
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [name]).catch(() => {
        // Ending the session below releases it anyway.
      })
    }
  } finally {
    await client.end().catch(() => {})
  }
}
