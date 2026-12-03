// Port of bill-tracker/src/lib/__tests__/derived-status.test.ts — both apps write
// bills.bill_status with this algorithm, so the cases must stay identical.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveBillStatus, TRACKER_COLUMN_ORDER } from '../services/derivedStatus.js';

// --- no org statuses ---
test('no orgs: returns the AI status', () => {
  assert.equal(deriveBillStatus('introduced', []), 'introduced');
});

test('no orgs and no AI status: unassigned', () => {
  assert.equal(deriveBillStatus(null, []), 'unassigned');
});

// --- mode-based consensus ---
test('clear mode wins', () => {
  assert.equal(
    deriveBillStatus('introduced', ['scheduled1', 'scheduled1', 'scheduled1', 'introduced']),
    'scheduled1',
  );
});

test('consensus behind the AI floor -> AI status (orgs are stale)', () => {
  assert.equal(deriveBillStatus('crossoverWaiting1', ['introduced', 'introduced']), 'crossoverWaiting1');
});

test('consensus ahead of AI -> consensus (orgs have fresher info)', () => {
  assert.equal(deriveBillStatus('introduced', ['scheduled1', 'scheduled1']), 'scheduled1');
});

test('consensus equal to AI -> that status', () => {
  assert.equal(deriveBillStatus('introduced', ['introduced']), 'introduced');
});

// --- median fallback (no clear mode) ---
test('all different -> median pipeline index', () => {
  assert.equal(deriveBillStatus('unassigned', ['introduced', 'waiting2', 'scheduled2']), 'waiting2');
});

test('tied modes -> median of the sorted indices', () => {
  assert.equal(
    deriveBillStatus('unassigned', ['introduced', 'introduced', 'waiting2', 'waiting2']),
    'waiting2',
  );
});

// --- edge cases ---
test('single org status', () => {
  assert.equal(deriveBillStatus('unassigned', ['scheduled1']), 'scheduled1');
});

test('AI null with org statuses -> consensus', () => {
  assert.equal(deriveBillStatus(null, ['introduced']), 'introduced');
});

test('unknown status falls back to index 0', () => {
  assert.equal(deriveBillStatus('totallyFakeStatus', ['introduced']), 'introduced');
});

// --- scraper-side cases (the reason this module exists) ---
test('deferred statuses compare at their hearing position', () => {
  // deferred1 sits at scheduled1; an org at scheduled1 is not behind it.
  assert.equal(deriveBillStatus('deferred1', ['scheduled1']), 'scheduled1');
  // ...but an org still at introduced is behind it.
  assert.equal(deriveBillStatus('deferred1', ['introduced']), 'deferred1');
});

test('a scrape that advances past org consensus moves the public status forward', () => {
  assert.equal(deriveBillStatus('waiting2', ['scheduled1', 'scheduled1']), 'waiting2');
});

test('a scrape does not drag org consensus back when it is ahead', () => {
  assert.equal(deriveBillStatus('introduced', ['waiting2', 'waiting2', 'scheduled1']), 'waiting2');
});

// --- drift guard against the tracker's column order ---
const here = path.dirname(fileURLToPath(import.meta.url));
const trackerColumns = path.resolve(here, '../../../bill-tracker/src/lib/bills/kanban-columns.ts');

test('TRACKER_COLUMN_ORDER matches the bill-tracker KANBAN_COLUMNS', { skip: !fs.existsSync(trackerColumns) && 'bill-tracker not checked out next to this repo' }, () => {
  const src = fs.readFileSync(trackerColumns, 'utf8');
  const start = src.indexOf('export const KANBAN_COLUMNS');
  const body = src.slice(start, src.indexOf('];', start));
  const ids = body
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .map((l) => l.match(/id:\s*'(\w+)'/)?.[1])
    .filter(Boolean);
  assert.deepEqual(ids, TRACKER_COLUMN_ORDER);
});
