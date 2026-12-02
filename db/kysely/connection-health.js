import { sql } from 'kysely'

// Guards against Postgres "sorry, too many clients already" (SQLSTATE 53300).
// The server's 100-connection cap is shared with DBeaver and other clients,
// whose dead sessions linger behind dokku's docker-proxy and fill the cap.

const TOO_MANY_CONNECTIONS = new Set([
  '53300', // too_many_connections
  '57P03', // cannot_connect_now (server starting up / slots reserved)
])

export function isTooManyClientsError(err) {
  if (!err) return false
  if (TOO_MANY_CONNECTIONS.has(err.code)) return true
  return /too many clients/i.test(err.message || '')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Calls `connect()` and retries with exponential backoff while the server is
 * out of connection slots. Any other error is thrown immediately.
 */
export async function connectWithRetry(connect, {
  retries = 6,
  baseDelayMs = 1_000,
  maxDelayMs = 30_000,
  wait = sleep,
  log = console.warn,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await connect()
    } catch (err) {
      if (!isTooManyClientsError(err) || attempt >= retries) throw err
      const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs)
      log(`[DB] too many clients; retry ${attempt + 1}/${retries} in ${delay}ms`)
      await wait(delay)
    }
  }
}

/**
 * Terminates sessions on the current database that have sat idle longer than
 * `idleMinutes` (never this session). Our own pool closes idle clients after
 * 10s, so anything this old is a leaked/dead client (e.g. a closed DBeaver
 * window whose socket docker-proxy kept open). Returns the number terminated.
 */
export async function reapIdleConnections(db, { idleMinutes = 120 } = {}) {
  const result = await sql`
    SELECT count(*) FILTER (WHERE pg_terminate_backend(pid)) AS reaped
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND backend_type = 'client backend'
      AND state IN ('idle', 'idle in transaction', 'idle in transaction (aborted)')
      AND state_change < now() - make_interval(mins => ${idleMinutes})
  `.execute(db)
  return Number(result.rows[0]?.reaped ?? 0)
}
