/**
 * Better Stack heartbeat ("dead man's switch") for the daily cron.
 *
 * The cron pings BETTERSTACK_HEARTBEAT_URL when the pipeline finishes. If no
 * ping arrives within the expected window, Better Stack alerts from its own
 * servers — catching the failures our Resend alert emails can't: the cron never
 * firing, the process dying or hanging, or Resend itself being down.
 *
 *   success → GET <url>        (resets the timer)
 *   fail    → GET <url>/fail   (opens an incident immediately)
 *
 * No-op when the env var is unset (local runs, sandbox until configured).
 * Never throws: monitoring must not break the scrape.
 *
 * @param {'success'|'fail'} status
 * @returns {Promise<boolean>} true if the ping was accepted
 */
export async function pingHeartbeat(status, {
  url = process.env.BETTERSTACK_HEARTBEAT_URL,
  fetch = globalThis.fetch,
  timeoutMs = 10_000,
  log = console,
} = {}) {
  if (!url) return false;
  const target = status === 'fail' ? `${url.replace(/\/+$/, '')}/fail` : url;
  try {
    const res = await fetch(target, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      log.warn(`[HEARTBEAT] ${status} ping rejected (HTTP ${res.status})`);
      return false;
    }
    log.log(`[HEARTBEAT] ${status} ping sent`);
    return true;
  } catch (err) {
    log.warn(`[HEARTBEAT] ${status} ping failed:`, err?.message || err);
    return false;
  }
}
