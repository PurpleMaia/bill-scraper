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
 * whose ai_status or derived public status differs. Bills no org tracks end up with
 * bill_status === ai_status; org-tracked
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
import { writeAiStatusAndDerive } from '../server/services/derivedStatusService.js';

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

  const toWrite = [];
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
    const ai = status ?? b.ai_status; // no classification -> keep the stored ai_status
    if (!ai) continue;

    // Derive for EVERY bill, not only ones whose ai_status changes: a bill can already have the
    // right ai_status but a public bill_status the old scraper overwrote.
    const orgStatuses = orgByBill.get(b.id) ?? [];
    const derived = deriveBillStatus(ai, orgStatuses);
    const aiChanged = ai !== b.ai_status;
    if (!aiChanged && derived === b.bill_status) continue;
    toWrite.push({ ...b, newAi: ai, aiChanged, derived, orgStatuses });
  }

  const aiChanges = toWrite.filter((c) => c.aiChanged);
  const publicChanges = toWrite.filter((c) => c.derived !== c.bill_status);
  console.log(`Bills in ${year}: ${bills.length} (${noUpdates} with no status_updates, skipped)`);
  console.log(`ai_status would change: ${aiChanges.length}`);
  console.log(`public bill_status would change: ${publicChanges.length} (${publicChanges.length - publicChanges.filter((c) => c.aiChanged).length} public-only repairs)`);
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
  for (const c of toWrite) {
    // Same locked, atomic write as the scrape; re-reads org statuses under the row lock.
    await writeAiStatusAndDerive(c.id, c.newAi);
    written++;
  }
  console.log(`\nWrote ai_status (+ derived bill_status) for ${written} bill(s).`);
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => db.destroy());
