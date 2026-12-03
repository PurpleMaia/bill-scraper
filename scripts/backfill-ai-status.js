/**
 * One-time backfill for the ai_status / bill_status split.
 *
 * Before the split, the scraper wrote its classification into bills.bill_status and left
 * bills.ai_status alone, so ai_status is a stale placeholder ('unassigned' on nearly every 2026
 * bill). The scraper now writes ai_status (the official floor) and DERIVES bill_status from it
 * plus org consensus (server/services/derivedStatus.js). Until ai_status holds real values:
 *   - the bill-tracker derives the public status against an 'unassigned' floor on every org move;
 *   - the classifier's no-regression guard has no real baseline.
 *
 * This sets ai_status to the deterministic classifier's from-scratch answer (exactly what
 * scripts/llm/eval-deterministic.mjs checks against), then recomputes bill_status for every bill
 * whose ai_status changed. Bills no org tracks end up with bill_status === ai_status; org-tracked
 * bills get the consensus-with-floor rule. Sends no email.
 *
 * DRY RUN by default: prints what would change, writes nothing.
 *   node scripts/backfill-ai-status.js                 # dry run, 2026 bills
 *   node scripts/backfill-ai-status.js --year=2025     # dry run, another session
 *   node scripts/backfill-ai-status.js --apply         # write
 *
 * Runs against whatever DATABASE_URL points at — check it before --apply.
 */
import { sql } from 'kysely';
import { db } from '../db/kysely/client.js';
import { classifyStatus } from '../server/services/statusClassifier.js';
import { deriveBillStatus } from '../server/services/derivedStatus.js';

const apply = process.argv.includes('--apply');
const yearArg = process.argv.find((a) => a.startsWith('--year='));
const year = yearArg ? Number(yearArg.split('=')[1]) : 2026;

async function main() {
  const host = (() => {
    try { return new URL(process.env.DATABASE_URL).host; } catch { return '(unparseable DATABASE_URL)'; }
  })();
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} — year ${year} — database ${host}\n`);

  const bills = await db.selectFrom('bills')
    .select(['id', 'bill_number', 'ai_status', 'bill_status'])
    .where('year', '=', year)
    .where('bill_url', 'not like', 'test://%') // sim / harness sentinel bills manage themselves
    .execute();

  const orgRows = await db.selectFrom('org_bills').select(['bill_id', 'bill_status']).execute();
  const orgByBill = new Map();
  for (const r of orgRows) {
    if (r.bill_status == null) continue;
    orgByBill.set(r.bill_id, [...(orgByBill.get(r.bill_id) ?? []), r.bill_status]);
  }

  const aiChanges = [];
  let noUpdates = 0;
  for (const b of bills) {
    const updates = await db.selectFrom('status_updates as su')
      .select(['chamber', 'date', 'statustext'])
      .where('bill_id', '=', b.id)
      .orderBy(sql`cast(su.date as date)`, 'desc')
      .orderBy('statustext', 'asc')
      .execute();
    if (updates.length === 0) { noUpdates++; continue; }

    const { status } = classifyStatus({ billNumber: b.bill_number, statusUpdates: updates, currentStatus: null });
    if (!status || status === b.ai_status) continue;

    const orgStatuses = orgByBill.get(b.id) ?? [];
    const derived = deriveBillStatus(status, orgStatuses);
    aiChanges.push({ ...b, newAi: status, derived, orgStatuses });
  }

  const publicChanges = aiChanges.filter((c) => c.derived !== c.bill_status);
  console.log(`Bills in ${year}: ${bills.length} (${noUpdates} with no status_updates, skipped)`);
  console.log(`ai_status would change: ${aiChanges.length}`);
  console.log(`public bill_status would change: ${publicChanges.length}`);
  for (const c of publicChanges.slice(0, 50)) {
    const orgs = c.orgStatuses.length ? ` orgs=[${c.orgStatuses.join(',')}]` : '';
    console.log(`  ${c.bill_number}: bill_status ${c.bill_status} -> ${c.derived} (ai ${c.ai_status} -> ${c.newAi})${orgs}`);
  }
  if (publicChanges.length > 50) console.log(`  ... and ${publicChanges.length - 50} more`);

  if (!apply) {
    console.log('\nDry run: nothing written. Re-run with --apply to write.');
    return;
  }

  let written = 0;
  for (const c of aiChanges) {
    await db.transaction().execute(async (trx) => {
      await trx.updateTable('bills').set({ ai_status: c.newAi }).where('id', '=', c.id).execute();
      // Re-read org statuses inside the write so a concurrent org move isn't clobbered.
      const fresh = await trx.selectFrom('org_bills').select('bill_status').where('bill_id', '=', c.id).execute();
      const derived = deriveBillStatus(c.newAi, fresh.map((r) => r.bill_status).filter((s) => s != null));
      await trx.updateTable('bills').set({ bill_status: derived, updated_at: new Date() }).where('id', '=', c.id).execute();
    });
    written++;
  }
  console.log(`\nWrote ai_status (+ derived bill_status) for ${written} bill(s).`);
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => db.destroy());
