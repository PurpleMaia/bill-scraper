import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replaceStatusUpdates } from '../services/scraping/status-updates.js';

// Minimal Kysely-shaped fake. Writes made inside transaction() are buffered and
// only applied to `rows` if the callback resolves — i.e. real rollback semantics.
function fakeDb(initialRows, { failInsert = false } = {}) {
  const state = { rows: [...initialRows], transactions: 0, outsideWrites: 0 };

  const builder = (target, inTrx) => ({
    deleteFrom: () => ({
      where: (_col, _op, billId) => ({
        execute: async () => {
          if (!inTrx) state.outsideWrites++;
          target.rows = target.rows.filter((r) => r.bill_id !== billId);
        },
      }),
    }),
    insertInto: () => ({
      values: (vals) => ({
        execute: async () => {
          if (!inTrx) state.outsideWrites++;
          if (failInsert) throw new Error('insert failed');
          target.rows = [...target.rows, ...vals];
        },
      }),
    }),
  });

  return {
    state,
    ...builder(state, false),
    transaction: () => ({
      execute: async (fn) => {
        state.transactions++;
        const draft = { rows: [...state.rows] };
        const result = await fn(builder(draft, true));
        state.rows = draft.rows; // commit only on success
        return result;
      },
    }),
  };
}

const old = [
  { bill_id: 1, statustext: 'old A' },
  { bill_id: 1, statustext: 'old B' },
  { bill_id: 2, statustext: 'other bill' },
];

test('replaceStatusUpdates swaps a bill\'s history inside one transaction', async () => {
  const db = fakeDb(old);
  const fresh = [{ bill_id: 1, statustext: 'new A' }];
  const n = await replaceStatusUpdates(db, 1, fresh);
  assert.equal(n, 1);
  assert.equal(db.state.transactions, 1);
  assert.equal(db.state.outsideWrites, 0, 'no writes may bypass the transaction');
  assert.deepEqual(db.state.rows.map((r) => r.statustext).sort(), ['new A', 'other bill']);
});

test('replaceStatusUpdates keeps the old history when the insert fails', async () => {
  const db = fakeDb(old, { failInsert: true });
  await assert.rejects(replaceStatusUpdates(db, 1, [{ bill_id: 1, statustext: 'new' }]), /insert failed/);
  assert.deepEqual(db.state.rows, old, 'delete must roll back with the failed insert');
});

test('replaceStatusUpdates with no rows clears the bill (harness reset)', async () => {
  const db = fakeDb(old);
  assert.equal(await replaceStatusUpdates(db, 1, []), 0);
  assert.deepEqual(db.state.rows.map((r) => r.bill_id), [2]);
});
