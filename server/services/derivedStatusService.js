import { db } from '../../db/kysely/client.js';
import { deriveBillStatus } from './derivedStatus.js';

/**
 * Write a bill's official stage (bills.ai_status) plus any other bill fields, and recompute the
 * public bills.bill_status from it + every org's org_bills.bill_status — all in ONE transaction.
 *
 * - Atomic: ai_status and bill_status can never disagree because one write failed. Callers can
 *   put their "this was processed" marker (e.g. current_status_string) in `fields`, so a failure
 *   rolls it back too and the next scrape retries.
 * - Serialized: the bills row is locked (SELECT ... FOR UPDATE) BEFORE org_bills is read, so two
 *   recomputes of the same bill can't interleave and write a stale snapshot over a fresh one.
 *   This fully serializes against an org move only if the bill-tracker's recomputeDerivedStatus
 *   (bill-tracker/src/db/queries/derived-status.ts) takes the same lock first; see CLAUDE.md.
 *
 * Mirrors the tracker's recompute, minus bills.current_committee (the scraper never maintained it).
 *
 * @param {string} billId
 * @param {string|null|undefined} aiStatus  new ai_status; null/undefined keeps the stored one
 * @param {Record<string, unknown>} [fields]  extra bills columns to write in the same transaction
 * @returns {Promise<{ aiStatus: string|null, orgStatuses: string[], derived: string|null } | null>}
 *   null when the bill doesn't exist. `derived` is null (bill_status untouched) when there is
 *   still no ai_status: deriving 'unassigned' would wipe a public status nothing classified.
 */
export async function writeAiStatusAndDerive(billId, aiStatus, fields = {}) {
  return db.transaction().execute(async (trx) => {
    const bill = await trx
      .selectFrom('bills')
      .select('ai_status')
      .where('id', '=', billId)
      .forUpdate()
      .executeTakeFirst();
    if (!bill) return null;

    const ai = aiStatus ?? bill.ai_status ?? null;

    const orgRows = await trx
      .selectFrom('org_bills')
      .select('bill_status')
      .where('bill_id', '=', billId)
      .execute();
    const orgStatuses = orgRows.map((r) => r.bill_status).filter((s) => s != null);

    const derived = ai == null ? null : deriveBillStatus(ai, orgStatuses);

    const set = { ...fields };
    if (aiStatus != null) set.ai_status = aiStatus;
    if (derived != null) set.bill_status = derived;
    if (Object.keys(set).length > 0) {
      set.updated_at = new Date();
      await trx.updateTable('bills').set(set).where('id', '=', billId).execute();
    }

    return { aiStatus: ai, orgStatuses, derived };
  });
}

/**
 * Recompute bills.bill_status from the stored ai_status + org statuses (no other writes).
 * @param {string} billId
 */
export function recomputeDerivedStatus(billId) {
  return writeAiStatusAndDerive(billId, undefined);
}
