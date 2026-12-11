/**
 * Move a session's stored bill_urls from the live form to the archive form.
 *
 * Once a session ends the Capitol moves its measures to
 * /session/archives/measure_indiv_Archives.aspx and the bill-list report links
 * there. saveBills (server/services/scraping/all-bills.js) finds existing rows by
 * exact bill_url, so without this every bill of that year is re-inserted as a
 * duplicate on the next scrape (new ids, orphaning org_bills / user_bills / tags,
 * and an OpenAI food-classifier call per bill). Run it once per session year,
 * after the report has switched (check with `npm run scrape:dry-run`: the sample's
 * "list stored bill_url" shows /archives/).
 *
 * Only rewrites bills.bill_url. Ids, child rows and statuses are untouched.
 *
 * DRY RUN by default:
 *   node scripts/archive-bill-urls.js --year=2026           # dry run
 *   node scripts/archive-bill-urls.js --year=2026 --apply   # write (one transaction)
 *
 * Runs against whatever DATABASE_URL points at — check it before --apply.
 */
import { db } from '../db/kysely/client.js';
import { toArchiveBillUrl } from '../server/services/scraping/bill-url.js';

const apply = process.argv.includes('--apply');
const yearArg = process.argv.find((a) => a.startsWith('--year='));
const year = yearArg ? Number(yearArg.split('=')[1]) : null;

async function main() {
  if (!Number.isInteger(year)) {
    console.error('Usage: node scripts/archive-bill-urls.js --year=YYYY [--apply]');
    return 1;
  }
  const host = (() => {
    try { return new URL(process.env.DATABASE_URL).host + new URL(process.env.DATABASE_URL).pathname; } catch { return '(unparseable DATABASE_URL)'; }
  })();
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} — year ${year} — database ${host}\n`);

  const bills = await db.selectFrom('bills').select(['id', 'bill_number', 'bill_url']).where('year', '=', year).execute();
  const plan = [];
  let skipped = 0;
  for (const b of bills) {
    const next = toArchiveBillUrl(b.bill_url);
    if (next) plan.push({ ...b, next }); else skipped++;
  }

  // The archive URL must not already belong to another row (bill_url is UNIQUE).
  const targets = plan.map((p) => p.next);
  const collisions = targets.length
    ? await db.selectFrom('bills').select(['id', 'bill_number', 'bill_url']).where('bill_url', 'in', targets).execute()
    : [];

  console.log(`Bills in ${year}: ${bills.length}`);
  console.log(`  to rewrite (live -> archive): ${plan.length}`);
  console.log(`  left alone (already archived / sentinel / other): ${skipped}`);
  console.log(`  collisions (archive URL already stored on another row): ${collisions.length}`);
  for (const p of plan.slice(0, 3)) console.log(`  e.g. ${p.bill_number}: ${p.bill_url}\n       -> ${p.next}`);
  if (collisions.length) {
    for (const c of collisions.slice(0, 20)) console.log(`  COLLISION ${c.bill_number} ${c.bill_url} (id ${c.id})`);
    console.error('\nRefusing to continue: resolve the duplicate rows first.');
    return 1;
  }

  if (!apply) {
    console.log('\nDry run — nothing written. Re-run with --apply to write.');
    return 0;
  }

  await db.transaction().execute(async (trx) => {
    for (const p of plan) {
      const res = await trx.updateTable('bills').set({ bill_url: p.next })
        .where('id', '=', p.id).where('bill_url', '=', p.bill_url).executeTakeFirst();
      if (Number(res.numUpdatedRows) !== 1) throw new Error(`Row changed underneath us: ${p.bill_number} (${p.id})`);
    }
  });
  console.log(`\nRewrote ${plan.length} bill_url(s).`);
  return 0;
}

main()
  .then(async (code) => { await db.destroy(); process.exit(code); })
  .catch(async (err) => { console.error(err); await db.destroy(); process.exit(1); });
