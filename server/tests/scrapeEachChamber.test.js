import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrapeEachChamber, summarizeChambers } from '../services/scraping/chambers.js';

const quiet = { log: () => {}, error: () => {} };
const CHAMBERS = [
  { label: 'House', url: 'house-url' },
  { label: 'Senate', url: 'senate-url' },
];

test('a House failure does not stop the Senate scrape', async () => {
  const called = [];
  const outcomes = await scrapeEachChamber(CHAMBERS, async (label) => {
    called.push(label);
    if (label === 'House') throw new Error('HTTP 500');
    return { totalBills: 40, statusChanges: [{ billId: 9 }] };
  }, { log: quiet });

  assert.deepEqual(called, ['House', 'Senate']);
  assert.equal(outcomes[0].error.message, 'HTTP 500');
  assert.equal(outcomes[0].result, null);
  assert.equal(outcomes[1].error, null);
  assert.equal(outcomes[1].result.totalBills, 40);
});

test('chambers are scraped sequentially, in order', async () => {
  const events = [];
  await scrapeEachChamber(CHAMBERS, async (label) => {
    events.push(`start ${label}`);
    await new Promise((r) => setTimeout(r, 5));
    events.push(`end ${label}`);
    return { totalBills: 1 };
  }, { log: quiet });
  assert.deepEqual(events, ['start House', 'end House', 'start Senate', 'end Senate']);
});

test('summarizeChambers reports failures, empty scrapes, and individual failures', () => {
  const outcomes = [
    { label: 'House', url: 'house-url', result: null, error: new Error('HTTP 500') },
    {
      label: 'Senate', url: 'senate-url', error: null,
      result: {
        totalBills: 0, individualFailCount: 2, totalIndividual: 5,
        individualFailures: [{ billId: 1, reason: 'timeout' }, { billId: 2, reason: '404' }],
        statusChanges: [{ billId: 3 }],
      },
    },
  ];
  const s = summarizeChambers(outcomes);
  assert.deepEqual(s.errors, [
    'House: scrape failed (HTTP 500)',
    'Senate bills: 0 bills scraped from senate-url',
    'Senate: 2/5 individual bill scrapes failed',
  ]);
  assert.deepEqual(s.individualFailures, [
    { billId: 1, reason: 'timeout', chamber: 'Senate' },
    { billId: 2, reason: '404', chamber: 'Senate' },
  ]);
  assert.deepEqual(s.statusChanges, [{ billId: 3 }]);
  assert.deepEqual(s.billCounts, { House: 0, Senate: 0 });
  assert.equal(s.allFailed, true, 'no chamber produced bills');
});

test('summarizeChambers on a clean run has no errors', () => {
  const ok = (n) => ({ totalBills: n, individualFailCount: 0, statusChanges: [] });
  const s = summarizeChambers([
    { label: 'House', url: 'h', result: ok(10), error: null },
    { label: 'Senate', url: 's', result: ok(12), error: null },
  ]);
  assert.deepEqual(s.errors, []);
  assert.deepEqual(s.billCounts, { House: 10, Senate: 12 });
  assert.equal(s.allFailed, false);
});
