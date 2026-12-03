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
 * Thrown when the lock's session dies while the job is still running. Postgres
 * has already released the lock at that point, so another run may start; the
 * caller must stop this run (both entry points exit the process on rejection,
 * which also halts the in-flight job — a running promise can't be cancelled).
 */
export class LockLostError extends Error {
  constructor(name, cause) {
    super(`Lost the "${name}" run lock mid-run (${cause?.message || cause || 'connection closed'}); stopping so runs can't overlap.`)
    this.name = 'LockLostError'
    this.cause = cause
  }
}

/**
 * Runs `job` only if no other process holds the advisory lock `name`.
 *
 * Rejects with LockLostError if the lock connection errors, closes, or fails a
 * heartbeat while `job` is running, and aborts the AbortSignal passed to `job`
 * so the job can stop its own work (startScraping checks it between batches).
 *
 * @template T
 * @param {string} name lock name (hashed to the advisory lock key)
 * @param {(signal: AbortSignal) => Promise<T>} job
 * @returns {Promise<{ acquired: true, result: T } | { acquired: false }>}
 */
export async function withRunLock(name, job, {
  connect = () => connectWithRetry(defaultConnect),
  heartbeatMs = HEARTBEAT_MS,
  log = console,
} = {}) {
  const client = await connect()

  // Settles (rejects) the first time the session is lost while we hold the lock.
  let holding = false
  let markLost
  const lockLost = new Promise((_, reject) => { markLost = reject })
  lockLost.catch(() => {}) // only observed via the race below
  // Handed to the job so it can stop itself: rejecting the race can't halt a
  // running promise, and in-process callers (the web route) can't exit to do it.
  const abort = new AbortController()
  const lose = (cause) => {
    if (!holding) return
    holding = false
    log.warn?.(`[LOCK] Lost "${name}":`, cause?.message || cause || 'connection closed')
    const err = new LockLostError(name, cause)
    abort.abort(err)
    markLost(err)
  }

  // Listening also matters on its own: a socket error on an unlistened Client
  // crashes the process.
  client.on('error', (err) => lose(err))
  client.on('end', () => lose(new Error('lock connection closed')))

  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [name])
    if (!rows[0]?.locked) {
      log.warn?.(`[LOCK] "${name}" is held by another run; skipping.`)
      return { acquired: false }
    }
    holding = true
    log.log?.(`[LOCK] Acquired "${name}".`)

    const heartbeat = setInterval(() => {
      client.query('SELECT 1').catch((err) => lose(err))
    }, heartbeatMs)
    heartbeat.unref?.()

    try {
      return { acquired: true, result: await Promise.race([job(abort.signal), lockLost]) }
    } finally {
      clearInterval(heartbeat)
      const stillHolding = holding
      holding = false // our own unlock/end below must not read as "lost"
      if (stillHolding) {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [name]).catch(() => {
          // Ending the session below releases it anyway.
        })
      }
    }
  } finally {
    await client.end().catch(() => {})
  }
}
