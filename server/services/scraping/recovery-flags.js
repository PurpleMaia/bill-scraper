// CLI flags for scrape.js (the local recovery scraper), parsed purely so they
// can be unit-tested — scrape.js runs on import.
//
//   --dry-run              scrape + parse only; no DB writes, no emails
//   --individual-limit=N   dry run: individual pages to sample per chamber (default 5)
//   --no-notify            real run, but skip follower emails (status-change
//                          notifications and deadline warnings). Ops alert emails
//                          (ALERT_EMAIL) still go out. Use when backfilling a DB
//                          that is far behind, so users aren't emailed a backlog
//                          of months-old changes.
export function parseRecoveryFlags(argv) {
  const args = argv.slice(2);
  const limitArg = args.find((a) => a.startsWith('--individual-limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : 5;
  return {
    dryRun: args.includes('--dry-run'),
    notify: !args.includes('--no-notify'),
    individualLimit: Number.isFinite(limit) && limit > 0 ? limit : 5,
  };
}
