import { db } from '../../db/kysely/client.js';
import { deriveBillStatus } from './derivedStatus.js';

/**
 * Recompute bills.bill_status (the public status) from bills.ai_status + every org's
 * org_bills.bill_status, and write it. Mirrors the bill-tracker's recomputeDerivedStatus()
 * (bill-tracker/src/db/queries/derived-status.ts), which runs when an org moves a bill; this
 * side runs after the scraper writes a new ai_status.
 *
 * Does not touch bills.current_committee (the tracker's recompute does); the scraper never
 * maintained that column.
 *
 * @param {string} billId
 * @returns {Promise<{ aiStatus: string, orgStatuses: string[], derived: string } | null>}
 *   null when the bill doesn't exist or has no ai_status yet (nothing to derive from, and
 *   deriving 'unassigned' would wipe a public status the scraper never classified).
 */
export async function recomputeDerivedStatus(billId) {
  const bill = await db
    .selectFrom('bills')
    .select('ai_status')
    .where('id', '=', billId)
    .executeTakeFirst();
  if (!bill || bill.ai_status == null) return null;

  const orgRows = await db
    .selectFrom('org_bills')
    .select('bill_status')
    .where('bill_id', '=', billId)
    .execute();
  const orgStatuses = orgRows.map((r) => r.bill_status).filter((s) => s != null);

  const derived = deriveBillStatus(bill.ai_status, orgStatuses);

  await db
    .updateTable('bills')
    .set({ bill_status: derived, updated_at: new Date() })
    .where('id', '=', billId)
    .execute();

  return { aiStatus: bill.ai_status, orgStatuses, derived };
}
