/* Exclusive file function for cron job to call (same logic as main() in scrapingService.js) */
import { startScraping, updateScrapingStats } from './services/scrapingService.js';
import { sendAlertEmail } from './services/notifications/cron-alerts.js';
import { db } from '../db/kysely/client.js';
import { reapIdleConnections } from '../db/kysely/connection-health.js';
import { withRunLock, SCRAPE_LOCK } from '../db/kysely/run-lock.js';
import { scrapeEachChamber, summarizeChambers } from './services/scraping/chambers.js';
import { sendDailyDigest } from './services/notificationService.js';
import { pingHeartbeat } from './services/monitoring/heartbeat.js';
import { checkApproachingDeadlines, checkTestimonyDeadlines } from './services/notifications/deadline-warnings.js';
import { fetchLivingNonSim, fetchLivingNonSimWithStatus } from './services/sim/simDeadlineFetchers.js';

// Only one scrape pipeline may run at a time (this cron, its other daily slot,
// or `npm run scrape:recover`). The lock is taken BEFORE the idle-connection
// reap, so a run that loses the lock exits without touching anything.
async function cronScrape() {
    const { acquired, result } = await withRunLock(SCRAPE_LOCK, runPipeline);
    if (acquired) {
      // Heartbeat: success unless BOTH chambers came back empty (nothing was
      // scraped) or the run's stats row couldn't be written. One failed chamber
      // is still a completed run — its details go out in the alert email. A
      // skipped run sends no ping; the run holding the lock pings when it
      // finishes, so a stuck run shows up as missed pings.
      await pingHeartbeat(result?.allFailed || result?.statsRecorded === false ? 'fail' : 'success');
    } else {
      console.warn('[MAIN] Another scrape is already running; this run was skipped.');
      await sendAlertEmail('Cron run skipped (scrape already running)', [
        `A scheduled scrape at ${new Date().toISOString()} was skipped because another`,
        'scrape (cron or scrape:recover) still holds the run lock.',
        '',
        'One overlap is harmless. If this repeats, a previous run may be stuck.',
      ].join('\n'));
    }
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
    console.log(`Starting cron job, scraping for year ${currentYear}...`);

    const houseURL = `https://data.capitol.hawaii.gov/advreports/advreport.aspx?year=${currentYear}&report=deadline&active=true&rpt_type=&measuretype=hb&title=House%20Bills%20with%20Action%20Taken%20in%20${currentYear}%20Only`;
    const senateURL = `https://data.capitol.hawaii.gov/advreports/advreport.aspx?year=${currentYear}&report=deadline&active=true&rpt_type=&measuretype=sb&title=Senate%20Bills%20with%20Action%20Taken%20in%20${currentYear}%20Only`;

    // Each chamber is isolated: a House failure (e.g. the advreport.aspx 500)
    // no longer skips the Senate scrape or the digest below.
    const outcomes = await scrapeEachChamber(
      [{ label: 'House', url: houseURL }, { label: 'Senate', url: senateURL }],
      (_label, url) => startScraping(url, { recordStats: false, signal }),
      { signal },
    );
    const { errors, individualFailures, statusChanges, billCounts, allFailed, runStats } = summarizeChambers(outcomes);

    // One aggregate scraping_stats row for the whole run (see summarizeChambers).
    // A failed write isn't allowed to fail the run (the digest still goes out),
    // but it must not read as healthy either: /api/cron-health would keep
    // showing an older row, so the heartbeat reports failure below.
    let statsRecorded = true;
    try {
      await updateScrapingStats(runStats.billsSaved, runStats.success, runStats.errorMessage);
    } catch (statsErr) {
      statsRecorded = false;
      console.error('[STATS] Failed to record run stats:', statsErr?.message || statsErr);
      await sendAlertEmail('Scrape run stats could not be recorded', [
        `The scrape at ${new Date().toISOString()} finished, but its scraping_stats row could not be written.`,
        '/api/cron-health will keep showing the previous run until this is fixed.',
        '',
        `Error: ${statsErr?.message || statsErr}`,
      ].join('\n'));
    }

    // Send cron job alert email if there were any errors or individual failures
    if (errors.length > 0) {
      const body = [
        `Cron job completed at ${new Date().toISOString()} with issues:`,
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
        allFailed ? 'Scraping FAILED for both chambers' : 'Scraping completed with failures',
        body.join('\n'),
      );
    }

    // Notify followers of any bill status / dead changes detected this run.
    // Merge changes collected across both chambers. Wrapped so a notification
    // failure never fails the scrape.
    //
    // Sim Week: the sim board advance is intentionally NOT run here.
    // It is owned solely by scripts/sim/run-day.js (the 5PM HST cron). Advancing
    // it here too double-advanced the board and let this scrape consume the sim
    // status diff, so run-day.js's own sim-scoped follower emails found nothing
    // to send. The real deadline scan below already excludes sim bills via
    // fetchLivingNonSim*, so this scrape stays fully sim-free.
    // See docs/…/sim-week-design.md and server/tests/cronScrapeNoSim.test.js.

    // ONE combined daily digest per user: bills that changed status this run OR
    // are approaching a deadline. The deadline SCAN still runs here to find
    // at-risk bills; the two used to be separate emails and are now merged into
    // a single message. Wrapped so a failure never fails the scrape.
    try {
      const today = new Date().toISOString().split('T')[0];
      // Changes from whichever chambers succeeded. Even if both failed, the
      // deadline scan reads the DB, so at-risk warnings still go out.
      const allChanges = statusChanges;
      // Approaching legislative deadlines (7-day / 3-day) + testimony windows
      // closing. Sim bills are excluded from the real deadline scan: the real
      // session deadlines all predate the sim window, so they'd read as
      // "missed deadline". (See docs/…/sim-week-design.md §5a.)
      const [deadlineWarnings, testimonyWarnings] = await Promise.all([
        checkApproachingDeadlines(today, { fetchBills: fetchLivingNonSim }),
        checkTestimonyDeadlines(today, { fetchBills: fetchLivingNonSimWithStatus }),
      ]);
      const warnings = [...deadlineWarnings, ...testimonyWarnings];

      const { usersNotified, billsIncluded } = await sendDailyDigest(allChanges, warnings, { today });
      console.log(`[MAIN] Daily digest: ${usersNotified} user(s), ${billsIncluded} bill(s) (${allChanges.length} change(s), ${warnings.length} at-risk, ${testimonyWarnings.length} testimony-closing)`);
    } catch (notifyErr) {
      console.error('[MAIN] Daily digest dispatch failed:', notifyErr);
      await sendAlertEmail('Daily digest dispatch failed', [
        `The daily digest notification step failed at ${new Date().toISOString()}.`,
        '',
        `Error: ${notifyErr?.message || notifyErr}`,
        '',
        notifyErr?.stack || 'No stack trace available',
      ].join('\n'));
    }

    return { allFailed, statsRecorded };
}

cronScrape().catch(async (error) => {
  console.error('Error during cron job scraping:', error);

  await sendAlertEmail('Cron job CRASHED', [
    `The daily scrape cron job crashed at ${new Date().toISOString()}.`,
    '',
    `Error: ${error?.message || error}`,
    '',
    `Stack trace:`,
    error?.stack || 'No stack trace available',
  ].join('\n'));

  // Opens a Better Stack incident right away — independent of Resend, so a
  // crash is reported even if the alert email above didn't go out.
  await pingHeartbeat('fail');

  process.exit(1);
});

