// Derived public bill status: bills.bill_status = f(bills.ai_status, org_bills.bill_status[]).
//
// PORT of the bill-tracker's `deriveBillStatus` (bill-tracker/src/lib/bills/derived-status.ts).
// Both apps write bills.bill_status from the same inputs, so this MUST stay equivalent in
// behavior: if the two disagree, every scrape and every org move would flip the public status
// back and forth. Change it in both repos or neither.
//
// Pure: no DB. The DB wrapper is recomputeDerivedStatus() in ./derivedStatusService.js.

// The tracker's KANBAN_COLUMNS order (bill-tracker/src/lib/bills/kanban-columns.ts). This is NOT
// this repo's server/kanban-columns.js: the tracker's board has no `unassigned` or deferred
// columns, so its indices differ (introduced = 0). The median fallback returns a column by index,
// so the order itself is part of the algorithm.
export const TRACKER_COLUMN_ORDER = [
  'introduced',
  'scheduled1',
  'waiting2',
  'scheduled2',
  'waiting3',
  'scheduled3',
  'crossoverWaiting1',
  'crossoverScheduled1',
  'crossoverWaiting2',
  'crossoverScheduled2',
  'crossoverWaiting3',
  'crossoverScheduled3',
  'passedCommittees',
  'conferenceAssigned',
  'conferenceScheduled',
  'conferencePassed',
  'transmittedGovernor',
  'vetoList',
  'governorSigns',
  'lawWithoutSignature',
];

const COLUMN_INDEX = Object.fromEntries(TRACKER_COLUMN_ORDER.map((id, i) => [id, i]));

// Deferred statuses are not board columns; they sit at their hearing's position.
const EXTENDED_INDEX = {
  ...COLUMN_INDEX,
  deferred1: COLUMN_INDEX.scheduled1,
  deferred2: COLUMN_INDEX.scheduled2,
  deferred3: COLUMN_INDEX.scheduled3,
  crossoverDeferred1: COLUMN_INDEX.crossoverScheduled1,
  crossoverDeferred2: COLUMN_INDEX.crossoverScheduled2,
  crossoverDeferred3: COLUMN_INDEX.crossoverScheduled3,
  conferenceDeferred: COLUMN_INDEX.conferenceScheduled,
};

/**
 * Compute the public status from the official classification + every org's status.
 * AI (official records) is the floor; org consensus is used when it is at or past the floor.
 *
 * 1. No org statuses -> aiStatus (or 'unassigned' when null)
 * 2. consensus = mode of org statuses; median pipeline index when there is no single mode
 * 3. consensus behind the floor -> aiStatus (orgs are stale); otherwise -> consensus
 *
 * @param {string|null} aiStatus  bills.ai_status
 * @param {string[]} orgStatuses  every org_bills.bill_status for the bill
 * @returns {string} a BillStatus id
 */
export function deriveBillStatus(aiStatus, orgStatuses) {
  const fallback = 'unassigned';
  const ai = aiStatus ?? fallback;

  if (!orgStatuses || orgStatuses.length === 0) return ai;

  const floor = EXTENDED_INDEX[ai] ?? 0;

  const freq = new Map();
  for (const s of orgStatuses) freq.set(s, (freq.get(s) ?? 0) + 1);

  let maxFreq = 0;
  let modes = [];
  for (const [status, count] of freq) {
    if (count > maxFreq) {
      maxFreq = count;
      modes = [status];
    } else if (count === maxFreq) {
      modes.push(status);
    }
  }

  let consensus;
  if (modes.length === 1) {
    consensus = modes[0];
  } else {
    const sorted = orgStatuses.map((s) => EXTENDED_INDEX[s] ?? 0).sort((a, b) => a - b);
    const medianIdx = sorted[Math.floor(sorted.length / 2)];
    consensus = TRACKER_COLUMN_ORDER[medianIdx] ?? fallback;
  }

  const consensusIndex = EXTENDED_INDEX[consensus] ?? 0;
  return consensusIndex < floor ? ai : consensus;
}
