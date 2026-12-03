import { sql } from 'kysely';
import { db } from '../../db/kysely/client.js';
import { COLUMN_INDEX } from '../kanban-columns.js';
import { classifyStatus } from './statusClassifier.js';

/**
 * Bill-status classification service.
 *
 * As of 2026-06-30 this is a DETERMINISTIC pattern-table classifier (see
 * ./statusClassifier.js and docs/bill-status-pattern-table.md) — no LLM. The exported function
 * names are kept for backward compatibility with existing callers (scrape path + debug harness).
 * All work is deterministic: fetch the bill's status_updates, run the pure classifier, and write
 * the resulting enum. No network, no OpenAI, no retries needed.
 */

/**
 * Fetch a bill's row + its status_updates (newest first) for the classifier.
 * @param {string} billId
 * @returns {Promise<{ bill: any, statusUpdates: Array<{chamber:string,date:string,statustext:string}> }>}
 * @throws on a DB error
 */
async function fetchBillContext(billId) {
    // No try/catch: a DB error must reach the caller. Swallowing it into a null classification
    // made the scrape record the status text as processed, so the bill was never retried.
    const bill = await db.selectFrom('bills')
        // ai_status, NOT bill_status: the prior/guard status must be the scraper's own last
        // classification. bill_status is the public status and may carry org consensus
        // (derivedStatus.js); feeding it in would leak org moves into ai_status.
        .select(['bill_number', 'committee_assignment', 'ai_status'])
        .where('id', '=', billId)
        .executeTakeFirst();

    const statusUpdates = await db.selectFrom('status_updates as su')
        .select(['chamber', 'date', 'statustext'])
        .where('bill_id', '=', billId)
        .orderBy(sql`cast(su.date as date)`, 'desc')
        .orderBy('statustext', 'asc') // stable tiebreaker for same-date rows
        .execute();

    return { bill, statusUpdates };
}

/**
 * Classify a bill's official kanban stage (the value stored in bills.ai_status) deterministically.
 * Reads the bill's status_updates, runs the pattern-table classifier (which folds in crossover /
 * committee-order / both-chambers context and enforces no-backward-regression against the bill's
 * previous ai_status), and returns the resulting enum.
 * @param {string} billId
 * @returns {Promise<string|null>} a BillStatus id, or null when there is no classification
 *   (no status_updates / nothing matched). Throws on a DB error so callers can retry.
 */
export async function classifyStatusWithLLM(billId) {
    const { finalStatus } = await classifyCore(billId);
    return finalStatus;
}

/**
 * Same classification as {@link classifyStatusWithLLM}, but returns the full debug payload so the
 * test/debug harness can see exactly what the classifier did. Does NOT write anything to the DB.
 * @param {string} billId
 * @returns {Promise<ClassifyDebug>}
 */
export async function classifyStatusWithDebug(billId) {
    return classifyCore(billId);
}

/**
 * @typedef {Object} ClassifyDebug
 * @property {string|null} context - human-readable summary of the status log the classifier saw
 * @property {string|null} rawOutput - the classifier's raw stage before the regression guard
 * @property {string|undefined} mapped - the mapped BillStatus id (same as rawOutput here)
 * @property {string|null} priorStatus - the bill's ai_status before this classification
 * @property {boolean} guardApplied - true if forward-progression overrode the classified status
 * @property {string|null} finalStatus - the status after the guard (what gets written)
 * @property {string[]} unmatched - status lines that matched no rule (maintenance backlog)
 * @property {boolean} dead - whether a terminal "failed" line was detected
 * @property {string|null} note - a human-readable note when classification could not complete
 */

/**
 * Core classifier shared by classifyStatusWithLLM (enum only) and classifyStatusWithDebug
 * (full payload). Deterministic; never writes to the DB.
 * @param {string} billId
 * @returns {Promise<ClassifyDebug>}
 */
async function classifyCore(billId) {
    console.log('[STATUS] classifying bill (deterministic):', billId.slice(0, 6), '...');

    const base = {
        context: null, rawOutput: null, mapped: undefined, priorStatus: null,
        guardApplied: false, finalStatus: null, unmatched: [], dead: false, note: null,
    };

    const { bill, statusUpdates } = await fetchBillContext(billId);
    base.priorStatus = bill?.ai_status ?? null;

    if (!statusUpdates || statusUpdates.length === 0) {
        return { ...base, finalStatus: null, note: 'No status_updates to classify' };
    }

    base.context = [
        `Bill: ${bill?.bill_number ?? '(unknown)'}`,
        bill?.committee_assignment ? `Committees: ${bill.committee_assignment}` : null,
        `Current status: ${bill?.ai_status ?? 'unassigned'}`,
        'Status log (newest first):',
        ...statusUpdates.map(u => `${u.chamber}\t${u.date}\t${u.statustext}`),
    ].filter(Boolean).join('\n');

    // Run WITHOUT currentStatus first so rawOutput shows the classifier's unguarded decision,
    // then compute the guarded result exactly as the pure classifier would with the prior status.
    const unguarded = classifyStatus({
        billNumber: bill?.bill_number,
        committeeAssignment: bill?.committee_assignment,
        statusUpdates,
        currentStatus: null,
    });
    base.rawOutput = unguarded.status;
    base.mapped = unguarded.status;
    base.unmatched = unguarded.unmatched;

    const guarded = classifyStatus({
        billNumber: bill?.bill_number,
        committeeAssignment: bill?.committee_assignment,
        statusUpdates,
        currentStatus: bill?.ai_status ?? null,
    });
    base.dead = guarded.dead;

    const finalStatus = guarded.status ?? null;
    base.guardApplied = finalStatus !== unguarded.status;
    if (base.guardApplied) {
        console.log(`[STATUS] ${bill?.bill_number}: regression guard kept "${finalStatus}" (classifier proposed "${unguarded.status}")`);
    }

    // Surface unmatched lines so the maintenance loop (audit-unmatched.mjs) has a live signal.
    if (unguarded.unmatched?.length) {
        for (const line of unguarded.unmatched) {
            console.warn(`[STATUS] ${bill?.bill_number}: unmatched status line -> ${line}`);
        }
    }

    console.log(`[STATUS] ${bill?.bill_number} classified as "${finalStatus}"`);
    return { ...base, finalStatus };
}

// Re-exported for any callers that referenced these from this module.
export { COLUMN_INDEX };
