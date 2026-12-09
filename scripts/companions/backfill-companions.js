/**
 * Backfill bills.companions for whole sessions from the Capitol's bill-list report.
 *
 * The scraper now writes `companions` on every scrape, but rows only get it when they're
 * next scraped, and stalled or archived bills may never be. This reads the full House and
 * Senate list reports for each year (`active=false`: every measure, not just those with
 * action) and writes ONLY `bills.companions` on rows we already have. It inserts nothing,
 * calls no LLM, and touches no other column.
 *
 * Rows are matched on the measure identity in bill_url (billtype + billnumber + year), so
 * host or parameter-order differences in stored URLs don't matter.
 *
 * DRY RUN by default: prints what would change, writes nothing.
 *   npm run backfill:companions                          # dry run, 2025 + 2026
 *   npm run backfill:companions -- --years=2026          # dry run, one session
 *   npm run backfill:companions -- --apply               # write
 *
 * Needs migration 000043 (bill-tracker) applied: it adds the bills.companions column.
 * Runs against whatever DATABASE_URL points at — check the host it prints before --apply.
 * Set DB_POOL_MAX low (e.g. 4) on a shared server.
 */
import { db } from '../../db/kysely/client.js';
import { fetchListHtmlViaAxios, parseBillListHtml } from '../../server/services/scraping/all-bills.js';
import { measureKey, sameCompanions, listReportUrl, parseYearsArg, databaseHost, hasCompanionsColumn } from './companions-lib.js';

const apply = process.argv.includes('--apply');
const years = parseYearsArg(process.argv, [2025, 2026]);
const CHAMBERS = ['hb', 'sb'];

async function main() {
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} — years ${years.join(', ')} — database ${databaseHost()}\n`);

  if (!(await hasCompanionsColumn(db))) {
    console.error('bills.companions does not exist in this database. Apply bill-tracker migration 000043 first (pnpm migrate:up in bill-tracker).');
    process.exitCode = 1;
    return;
  }

  let totalChanged = 0;
  let totalWritten = 0;

  for (const year of years) {
    // Our rows for this session, keyed by measure identity.
    const rows = await db
      .selectFrom('bills')
      .select(['id', 'bill_url', 'bill_number', 'companions'])
      .where('year', '=', year)
      .where('bill_url', 'not like', 'test://%')
      .execute();
    const byKey = new Map();
    for (const r of rows) {
      const key = measureKey(r.bill_url);
      if (key) byKey.set(key, r);
    }

    // Scraped companions for every measure in the session.
    const scraped = new Map();
    for (const chamber of CHAMBERS) {
      const html = await fetchListHtmlViaAxios(listReportUrl(year, chamber));
      const bills = parseBillListHtml(html);
      if (bills.length === 0) throw new Error(`Empty ${chamber.toUpperCase()} list for ${year}; refusing to continue`);
      for (const b of bills) {
        const key = measureKey(b.bill_url);
        if (key) scraped.set(key, b.companions);
      }
      console.log(`[${year}] ${chamber.toUpperCase()} list: ${bills.length} measures`);
    }

    const changes = [];
    let unchanged = 0;
    let notInDb = 0;
    for (const [key, companions] of scraped) {
      const row = byKey.get(key);
      if (!row) { notInDb++; continue; }
      if (sameCompanions(row.companions, companions)) { unchanged++; continue; }
      changes.push({ row, companions });
    }
    const notOnList = rows.length - [...byKey.keys()].filter((k) => scraped.has(k)).length;
    const withCompanion = changes.filter((c) => c.companions.length > 0).length;

    console.log(`[${year}] our rows: ${rows.length} · on the list: ${rows.length - notOnList} · not on the list (left as is): ${notOnList}`);
    console.log(`[${year}] list measures not in our DB (skipped, nothing inserted): ${notInDb}`);
    console.log(`[${year}] to write: ${changes.length} (${withCompanion} with a companion, ${changes.length - withCompanion} with none) · already current: ${unchanged}`);
    for (const c of changes.filter((x) => x.companions.length > 0).slice(0, 5)) {
      console.log(`    e.g. ${c.row.bill_number}: ${JSON.stringify(c.row.companions)} → ${JSON.stringify(c.companions)}`);
    }

    totalChanged += changes.length;
    if (apply && changes.length > 0) {
      for (const c of changes) {
        await db
          .updateTable('bills')
          .set({ companions: JSON.stringify(c.companions) })
          .where('id', '=', c.row.id)
          .execute();
        totalWritten++;
      }
      console.log(`[${year}] wrote ${changes.length} rows`);
    }
    console.log('');
  }

  console.log(apply ? `Done: wrote ${totalWritten} rows.` : `Dry run: ${totalChanged} rows would change. Re-run with --apply to write.`);
}

main()
  .catch((err) => {
    console.error('Backfill failed:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
