/* Local recovery cron: same flow as server/cron-scrape.js, but resilient to the
 * data host's HTTP 500 by falling back to a real browser.
 *
 * WHY: the daily Dokku cron scrapes the main bill-list report from
 * data.capitol.hawaii.gov via axios. That host intermittently 500s. The cron's
 * own Playwright/www fallback can't run — www is behind Cloudflare and returns
 * 403 to headless Chromium from the datacenter IP. Run from a residential IP,
 * Chromium clears Cloudflare and reaches the www copy of the report.
 *
 * FLOW (per chamber):
 *   1. Try the REAL data-URL scrape first (default axios path, identical to the
 *      deployed cron). If it works, we're done — no browser involved.
 *   2. Only if that throws, fall back to the same pipeline with a Playwright
 *      fetcher pointed at www.
 *
 * Only the list fetch differs on the fallback. Everything downstream — saveBills,
 * individual bill scrapes, status classification, follower notifications and
 * deadline warnings — runs through the exact same service functions the deployed
 * cron uses, so the outcome is identical.
 *
 * Current year, House + Senate, full parity with cron-scrape.js.
 * Intended to be driven by a LOCAL cron. Requires DATABASE_URL, OPENAI_API_KEY,
 * RESEND_API_KEY etc. in the local .env — this DOES send real notification emails
 * unless run with --no-notify (see server/services/scraping/recovery-flags.js).
 */
import axios from 'axios';
import { chromium } from 'playwright';
import { startScraping, updateScrapingStats } from './server/services/scrapingService.js';
import { scrapeBills, fetchListHtmlViaAxios } from './server/services/scraping/all-bills.js';
import { getRandomUserAgent, MAIN_LIST_TIMEOUT, INDIVIDUAL_TIMEOUT } from './server/services/scraping/config.js';
import { sendAlertEmail } from './server/services/notifications/cron-alerts.js';
import { db } from './db/kysely/client.js';
import { reapIdleConnections } from './db/kysely/connection-health.js';
import { withRunLock, SCRAPE_LOCK } from './db/kysely/run-lock.js';
import { scrapeEachChamber, summarizeChambers } from './server/services/scraping/chambers.js';
import { sendStatusChangeNotifications } from './server/services/notificationService.js';
import { checkApproachingDeadlines, sendDeadlineWarnings } from './server/services/notifications/deadline-warnings.js';
import { parseRecoveryFlags } from './server/services/scraping/recovery-flags.js';

const FLAGS = parseRecoveryFlags(process.argv);

/**
 * Fetch the report HTML with a real browser. Drop-in for scrapeBills's default
 * axios fetcher (same (url) => Promise<string> shape), pointed at the
 * Cloudflare-fronted www host that Playwright can clear.
 */
async function fetchListHtmlViaBrowser(url) {
  const wwwUrl = url.replace('data.capitol.hawaii.gov', 'www.capitol.hawaii.gov');
  console.log(`[PW CRON] Fetching ${wwwUrl}`);

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ userAgent: getRandomUserAgent() });
    const page = await context.newPage();
    const response = await page.goto(wwwUrl, {
      waitUntil: 'domcontentloaded',
      timeout: MAIN_LIST_TIMEOUT,
    });
    const status = response?.status();
    if (status && status >= 400) {
      throw new Error(`Playwright fetch got HTTP ${status} from ${wwwUrl}`);
    }
    return await page.content();
  } finally {
    await browser.close();
  }
}

/**
 * Scrape one chamber. Try the real data-URL path first; only on failure fall back
 * to the Playwright/www fetcher. Returns the startScraping result.
 */
async function scrapeChamber(label, url, signal) {
  try {
    console.log(`[MAIN] Scraping ${label} bills via data URL...`);
    // Wrap the axios fetcher so it is NOT identical to the default — this
    // suppresses scrapeBills's "run the Playwright backup" alert email. We ARE
    // the backup: on failure we fall back to Playwright right here, so telling
    // ourselves to go run it would be a redundant email.
    return await startScraping(url, { fetchListHtml: (u) => fetchListHtmlViaAxios(u), recordStats: false, signal });
  } catch (dataError) {
    console.warn(`[MAIN] ${label} data-URL scrape failed (${dataError.message}). Falling back to Playwright/www...`);
    return await startScraping(url, { fetchListHtml: fetchListHtmlViaBrowser, recordStats: false, signal });
  }
}

// How many individual bills to test-fetch per chamber in a dry run. Fetching all
// ~3000 would hammer the host; a sample is enough to confirm the URL resolves.
const DRY_RUN_INDIVIDUAL_LIMIT = FLAGS.individualLimit;

/**
 * Fetch one individual bill page the SAME way individual-bill.js does — derive
 * the URL from the list's bill_url via `.replace("www.", "data.")` — but do NOT
 * touch the DB. Returns { url, ok, status/error } so the dry run can report it.
 */
async function tryIndividualFetch(billUrl) {
  // Mirror individual-bill.js:72 exactly — this is the derivation under test.
  const updatedUrl = billUrl.replace('www.', 'data.');
  try {
    const response = await axios.get(updatedUrl, {
      headers: {
        'User-Agent': getRandomUserAgent(),
        Accept: 'text/html',
        Referer: 'https://data.capitol.hawaii.gov',
      },
      timeout: INDIVIDUAL_TIMEOUT,
      maxRedirects: 5,
    });
    return { url: updatedUrl, ok: true, status: response.status };
  } catch (error) {
    return { url: updatedUrl, ok: false, status: error?.response?.status, error: error?.message };
  }
}

/**
 * DRY RUN: fetch + parse the bill list, then test-fetch a SAMPLE of individual
 * bill pages. No DB writes (no saveBills, no status inserts), no emails. Proves
 * the list scrape AND the individual-bill URL derivation actually resolve.
 * Uses the SAME scrapeBills fetch+parse the real pipeline uses.
 */
async function dryRun() {
  const currentYear = new Date().getFullYear();
  console.log(`[DRY RUN] Scrape-only, no DB writes, no emails — year ${currentYear}\n`);

  const urls = {
    House: `https://data.capitol.hawaii.gov/advreports/advreport.aspx?year=${currentYear}&report=deadline&active=true&rpt_type=&measuretype=hb&title=House%20Bills%20with%20Action%20Taken%20in%20${currentYear}%20Only`,
    Senate: `https://data.capitol.hawaii.gov/advreports/advreport.aspx?year=${currentYear}&report=deadline&active=true&rpt_type=&measuretype=sb&title=Senate%20Bills%20with%20Action%20Taken%20in%20${currentYear}%20Only`,
  };

  let ok = true;
  for (const [label, url] of Object.entries(urls)) {
    console.log(`[DRY RUN] ${label} — scraping: ${url}`);
    let bills;
    let via = 'data URL';
    try {
      // Wrap the axios fetcher so it is NOT identical to the default — this
      // bypasses scrapeBills's "data URL passed" success email in the dry run.
      bills = await scrapeBills(url, { fetchListHtml: (u) => fetchListHtmlViaAxios(u) });
    } catch (dataError) {
      const wwwUrl = url.replace('data.capitol.hawaii.gov', 'www.capitol.hawaii.gov');
      console.warn(`[DRY RUN] ${label} data-URL scrape failed (${dataError.message}). Falling back to Playwright/www: ${wwwUrl}`);
      via = 'Playwright/www';
      bills = await scrapeBills(url, { fetchListHtml: fetchListHtmlViaBrowser });
    }

    console.log(`[DRY RUN] ${label}: parsed ${bills.length} bills via ${via}`);
    if (bills.length === 0) {
      ok = false;
      console.error(`[DRY RUN] ${label}: 0 bills — scrape did NOT work (empty parse / challenge page).`);
      console.log('');
      continue;
    }

    const sample = bills[0];
    console.log(`[DRY RUN] ${label} sample: ${sample.bill_number} (${sample.year}) — ${sample.bill_title}`);
    console.log(`[DRY RUN]   list stored bill_url: ${sample.bill_url}`);

    // Test-fetch a sample of individual bill pages using the SAME URL derivation
    // individual-bill.js uses. Prints each URL and whether the fetch succeeded.
    const toTest = bills.slice(0, DRY_RUN_INDIVIDUAL_LIMIT);
    console.log(`[DRY RUN] ${label}: test-fetching ${toTest.length} individual bill page(s)...`);
    let indivOk = 0;
    let indivFail = 0;
    for (const bill of toTest) {
      const result = await tryIndividualFetch(bill.bill_url);
      if (result.ok) {
        indivOk++;
        console.log(`[DRY RUN]   ✅ ${bill.bill_number} — HTTP ${result.status} — ${result.url}`);
      } else {
        indivFail++;
        console.error(`[DRY RUN]   ❌ ${bill.bill_number} — ${result.status ? `HTTP ${result.status}` : result.error} — ${result.url}`);
      }
    }
    console.log(`[DRY RUN] ${label}: individual fetch ${indivOk} ok, ${indivFail} failed (of ${toTest.length} sampled)`);
    if (indivFail > 0) ok = false;
    console.log('');
  }

  console.log(ok
    ? '[DRY RUN] ✅ List scrape + sampled individual fetches all succeeded. No data was written.'
    : '[DRY RUN] ❌ Something failed (0 bills, or an individual fetch failed). See above. No data was written.');
  return ok;
}

// Shares the deployed cron's run lock, so a recovery run never overlaps the
// cron (or another recovery run). Dry runs write nothing and skip the lock.
// Resolves to the process exit code: 1 when no chamber produced bills (same
// rule as the cron's failed heartbeat) or the run's stats row couldn't be
// written, so an operator running scrape:recover doesn't see a false success.
async function cronScrape() {
  const { acquired, result } = await withRunLock(SCRAPE_LOCK, runPipeline);
  if (!acquired) {
    console.warn('[MAIN] Another scrape (deployed cron or scrape:recover) is already running. Nothing was done; try again once it finishes.');
    return 0;
  }
  if (result?.allFailed) {
    console.error('[MAIN] Recovery run scraped 0 bills from both chambers. Exiting with status 1.');
    return 1;
  }
  if (result?.statsRecorded === false) {
    console.error('[MAIN] Recovery run finished, but its scraping_stats row was NOT recorded. Exiting with status 1.');
    return 1;
  }
  return 0;
}

async function runPipeline(signal) {
  // Free connection slots held by leaked/dead clients (e.g. closed DBeaver
  // windows) before the scrape opens its own; a full server cap surfaces
  // as "too many clients". Never fails the scrape.
  try {
    const reaped = await reapIdleConnections(db);
    if (reaped) console.log(`[DB] Reaped ${reaped} idle connection(s) older than 2h`);
  } catch (reapErr) {
    console.warn('[DB] Idle-connection reap failed:', reapErr?.message || reapErr);
  }

  const currentYear = new Date().getFullYear();
  console.log(`Starting recovery cron, scraping for year ${currentYear}...`);

  const houseURL = `https://data.capitol.hawaii.gov/advreports/advreport.aspx?year=${currentYear}&report=deadline&active=true&rpt_type=&measuretype=hb&title=House%20Bills%20with%20Action%20Taken%20in%20${currentYear}%20Only`;
  const senateURL = `https://data.capitol.hawaii.gov/advreports/advreport.aspx?year=${currentYear}&report=deadline&active=true&rpt_type=&measuretype=sb&title=Senate%20Bills%20with%20Action%20Taken%20in%20${currentYear}%20Only`;

  // Each chamber is isolated (data URL first, Playwright fallback): if both
  // fetchers fail for one chamber, the other chamber and the emails still run.
  const outcomes = await scrapeEachChamber(
    [{ label: 'House', url: houseURL }, { label: 'Senate', url: senateURL }],
    (label, url) => scrapeChamber(label, url, signal),
    { signal },
  );
  const { errors, individualFailures, statusChanges, billCounts, allFailed, runStats } = summarizeChambers(outcomes);

  // One aggregate scraping_stats row for the whole run (see summarizeChambers).
  // Also covers the data-URL attempt + Playwright fallback, which no longer each write a row.
  // This is the run's only stats write, so a failure must be visible: alert and
  // exit non-zero (cronScrape) while still sending the notifications below.
  let statsRecorded = true;
  try {
    await updateScrapingStats(runStats.billsSaved, runStats.success, runStats.errorMessage);
  } catch (statsErr) {
    statsRecorded = false;
    console.error('[STATS] Failed to record run stats:', statsErr?.message || statsErr);
    await sendAlertEmail('Scrape run stats could not be recorded (recovery cron)', [
      `The recovery scrape at ${new Date().toISOString()} finished, but its scraping_stats row could not be written.`,
      '/api/cron-health will keep showing the previous run until this is fixed.',
      '',
      `Error: ${statsErr?.message || statsErr}`,
    ].join('\n'));
  }

  // Send cron job alert email if there were any errors or individual failures
  if (errors.length > 0) {
    const body = [
      `Recovery cron completed at ${new Date().toISOString()} with issues:`,
      '',
      ...errors.map(e => `- ${e}`),
      '',
      `Year: ${currentYear}`,
      `House bills scraped: ${billCounts.House}`,
      `Senate bills scraped: ${billCounts.Senate}`,
    ];

    if (individualFailures.length > 0) {
      body.push('', '--- Individual Bill Failures ---', '');
      for (const f of individualFailures) {
        body.push(`  [${f.chamber}] Bill ID ${f.billId}: ${f.reason}`);
      }
    }

    await sendAlertEmail(
      allFailed ? 'Scraping FAILED for both chambers (recovery cron)' : 'Scraping completed with failures (recovery cron)',
      body.join('\n'),
    );
  }

  // --no-notify: backfilling a DB that is far behind would otherwise email users
  // a backlog of months-old changes. Ops alerts above still go out.
  if (!FLAGS.notify) {
    console.log(`[MAIN] --no-notify: skipping follower notifications (${statusChanges?.length ?? 0} change(s)) and deadline warnings`);
    return { allFailed, statsRecorded };
  }

  // Notify followers of any bill status / dead changes detected this run.
  // Merge changes collected across both chambers. Wrapped so a notification
  // failure never fails the scrape.
  try {
    const allChanges = statusChanges;
    const { usersNotified, changesSent } = await sendStatusChangeNotifications(allChanges);
    console.log(`[MAIN] Notifications: ${usersNotified} user(s), ${changesSent} change(s)`);
  } catch (notifyErr) {
    console.error('[MAIN] Notification dispatch failed:', notifyErr);
    await sendAlertEmail('Bill notification dispatch failed', [
      `The follower notification step failed at ${new Date().toISOString()}.`,
      '',
      `Error: ${notifyErr?.message || notifyErr}`,
      '',
      notifyErr?.stack || 'No stack trace available',
    ].join('\n'));
  }

  // Warn followers of bills approaching a legislative deadline (7-day heads-up,
  // 3-day urgent). Runs on the fresh bill_status data this scrape just persisted.
  // Wrapped so a failure never fails the scrape.
  try {
    const today = new Date().toISOString().split('T')[0];
    const warnings = await checkApproachingDeadlines(today);
    const { usersNotified } = await sendDeadlineWarnings(warnings);
    console.log(`[MAIN] Deadline warnings: ${usersNotified} user(s), ${warnings.length} bill(s)`);
  } catch (deadlineErr) {
    console.error('[MAIN] Deadline warning dispatch failed:', deadlineErr);
    await sendAlertEmail('Deadline warning dispatch failed', [
      `The deadline warning step failed at ${new Date().toISOString()}.`,
      '',
      `Error: ${deadlineErr?.message || deadlineErr}`,
      '',
      deadlineErr?.stack || 'No stack trace available',
    ].join('\n'));
  }

  return { allFailed, statsRecorded };
}

const DRY_RUN = FLAGS.dryRun;

if (DRY_RUN) {
  // Scrape-only: no DB writes, no emails. Exit 0 if both chambers parsed bills.
  dryRun()
    .then((ok) => process.exit(ok ? 0 : 1))
    .catch((error) => {
      console.error('[DRY RUN] Fatal:', error);
      process.exit(1);
    });
} else {
  cronScrape()
    .then((code) => process.exit(code))
    .catch(async (error) => {
      console.error('Error during recovery cron:', error);

      await sendAlertEmail('Cron job CRASHED (recovery cron)', [
        `The recovery scrape crashed at ${new Date().toISOString()}.`,
        '',
        `Error: ${error?.message || error}`,
        '',
        `Stack trace:`,
        error?.stack || 'No stack trace available',
      ].join('\n'));

      process.exit(1);
    });
}
