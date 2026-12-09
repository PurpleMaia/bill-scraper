/**
 * Read-only coverage report for bills.companions. Writes nothing.
 *
 *   npm run report:companions                    # 2025 + 2026
 *   npm run report:companions -- --years=2026
 *
 * Per session: how many rows are unscraped (NULL), have no companion ([]), or list one;
 * how many listed companions resolve to a row we have; and how many DEAD bills have a
 * live companion — the cards bill-tracker will show as "Moving as …" instead of Failed.
 */
import { db } from '../../db/kysely/client.js';
import { parseYearsArg, databaseHost, hasCompanionsColumn } from './companions-lib.js';

const years = parseYearsArg(process.argv, [2025, 2026]);
const norm = (n) => (n ?? '').toUpperCase().replace(/\b[HSC]D\d+\b/g, '').replace(/\s+/g, '');

async function main() {
  console.log(`REPORT (read-only) — years ${years.join(', ')} — database ${databaseHost()}\n`);
  if (!(await hasCompanionsColumn(db))) {
    console.error('bills.companions does not exist in this database. Apply bill-tracker migration 000044 first.');
    process.exitCode = 1;
    return;
  }

  const rows = await db
    .selectFrom('bills')
    .select(['id', 'bill_number', 'year', 'dead', 'archived', 'companions'])
    .where('year', 'in', years)
    .where('bill_url', 'not like', 'test://%')
    .execute();
  const byNumYear = new Map(rows.map((r) => [`${norm(r.bill_number)}:${r.year}`, r]));
  const refs = (r) => (Array.isArray(r.companions) ? r.companions : []);

  for (const year of years) {
    const yr = rows.filter((r) => r.year === year);
    const unscraped = yr.filter((r) => r.companions == null).length;
    const none = yr.filter((r) => Array.isArray(r.companions) && r.companions.length === 0).length;
    const listing = yr.filter((r) => refs(r).length > 0);
    const resolved = listing.filter((r) => refs(r).some((c) => byNumYear.has(`${norm(c.bill_number)}:${c.year}`))).length;

    // Same rule as bill-tracker (symmetric): a dead bill pairs with a live bill when either lists the other.
    const live = yr.filter((r) => !r.dead);
    const deadWithLive = yr.filter((d) => d.dead && (
      refs(d).some((c) => { const t = byNumYear.get(`${norm(c.bill_number)}:${c.year}`); return t && !t.dead; }) ||
      live.some((l) => refs(l).some((c) => norm(c.bill_number) === norm(d.bill_number) && c.year === d.year))
    ));
    const dead = yr.filter((r) => r.dead).length;

    console.log(`[${year}] rows ${yr.length}: unscraped (NULL) ${unscraped} · no companion ${none} · lists a companion ${listing.length}`);
    console.log(`[${year}]   companions that resolve to a row we have: ${resolved}/${listing.length}`);
    console.log(`[${year}]   dead bills: ${dead} · of those with a live companion (will show "Moving as …"): ${deadWithLive.length}`);
    for (const d of deadWithLive.slice(0, 5)) console.log(`      e.g. ${d.bill_number} → ${refs(d).map((c) => c.bill_number).join(', ') || '(listed by its companion)'}`);
    console.log('');
  }
}

main()
  .catch((err) => {
    console.error('Report failed:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
