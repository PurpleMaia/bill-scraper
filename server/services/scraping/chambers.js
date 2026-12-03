/**
 * Scrape each chamber in order, isolating failures per chamber.
 *
 * startScraping() re-throws on a top-level failure (e.g. the advreport.aspx
 * HTTP 500, a Cloudflare 403). Before this helper, a House failure aborted the
 * whole cron: the Senate never ran and no digest/deadline emails went out. Now
 * a failed chamber is recorded and the next one still runs.
 *
 * Pure (the scrape function is injected) so it is unit-testable.
 *
 * @param {Array<{label: string, url: string}>} chambers
 * @param {(label: string, url: string) => Promise<object>} scrape
 * @param {{ signal?: AbortSignal }} [opts] run-lock signal; an abort stops the run
 * @returns {Promise<Array<{label: string, url: string, result: object|null, error: Error|null}>>}
 */
export async function scrapeEachChamber(chambers, scrape, { log = console, signal } = {}) {
  const outcomes = [];
  for (const { label, url } of chambers) {
    signal?.throwIfAborted();
    try {
      log.log(`[MAIN] Scraping ${label} bills...`);
      const result = await scrape(label, url);
      log.log(`[MAIN] Finished scraping ${label} bills in ${result?.durationMin} minutes.`);
      outcomes.push({ label, url, result, error: null });
    } catch (error) {
      // A lost run lock is not a chamber failure: stop the whole run so it
      // can't keep writing alongside the run that now holds the lock.
      if (signal?.aborted) throw signal.reason;
      log.error(`[MAIN] ${label} scrape failed; continuing with the remaining chambers:`, error);
      outcomes.push({ label, url, result: null, error });
    }
  }
  return outcomes;
}

/**
 * Fold per-chamber outcomes into what the cron needs: alert lines, individual
 * bill failures, the merged status changes for the digest, and bill counts.
 */
export function summarizeChambers(outcomes) {
  const errors = [];
  const individualFailures = [];
  const statusChanges = [];
  const billCounts = {};

  for (const { label, url, result, error } of outcomes) {
    billCounts[label] = result?.totalBills ?? 0;
    if (error) {
      errors.push(`${label}: scrape failed (${error?.message || error})`);
      continue;
    }
    if (!result?.totalBills) {
      errors.push(`${label} bills: 0 bills scraped from ${url}`);
    }
    if (result?.individualFailCount > 0) {
      errors.push(`${label}: ${result.individualFailCount}/${result.totalIndividual} individual bill scrapes failed`);
      for (const f of result.individualFailures || []) {
        individualFailures.push({ ...f, chamber: label });
      }
    }
    statusChanges.push(...(result?.statusChanges || []));
  }

  const allFailed = outcomes.every((o) => !o.result?.totalBills);

  // The ONE scraping_stats row for this run. Callers pass recordStats:false to
  // startScraping so chambers don't each write their own row: with per-chamber
  // rows, a failed House followed by a good Senate left success=true as the
  // newest row, and /api/cron-health (which reads the newest row) hid the failure.
  // success=false when any chamber threw; individual-page failures and empty
  // scrapes keep success=true but are noted, matching the old per-chamber rows.
  const runStats = {
    billsSaved: Object.values(billCounts).reduce((a, b) => a + b, 0),
    success: outcomes.every((o) => !o.error),
    errorMessage: errors.length ? errors.join('; ') : null,
  };

  return { errors, individualFailures, statusChanges, billCounts, allFailed, runStats };
}
