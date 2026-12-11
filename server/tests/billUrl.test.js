import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toArchiveBillUrl } from '../services/scraping/bill-url.js';
import { parseRecoveryFlags } from '../services/scraping/recovery-flags.js';

test('toArchiveBillUrl: live measure URL -> archive form (matches the report)', () => {
  assert.equal(
    toArchiveBillUrl('https://www.capitol.hawaii.gov/session/measure_indiv.aspx?billtype=HB&billnumber=9&year=2026'),
    'https://www.capitol.hawaii.gov/session/archives/measure_indiv_Archives.aspx?billtype=HB&billnumber=9&year=2026',
  );
});

test('toArchiveBillUrl: leaves already-archived, sentinel and foreign URLs alone', () => {
  assert.equal(toArchiveBillUrl('https://www.capitol.hawaii.gov/session/archives/measure_indiv_Archives.aspx?billtype=SB&billnumber=1&year=2025'), null);
  assert.equal(toArchiveBillUrl('test://sim-week/SIM-03'), null);
  assert.equal(toArchiveBillUrl('https://evil.example/session/measure_indiv.aspx?billtype=HB&billnumber=1'), null);
  assert.equal(toArchiveBillUrl(null), null);
  assert.equal(toArchiveBillUrl('not a url'), null);
});

test('parseRecoveryFlags: defaults to a real, notifying run', () => {
  assert.deepEqual(parseRecoveryFlags(['node', 'scrape.js']), { dryRun: false, notify: true, individualLimit: 5 });
});

test('parseRecoveryFlags: --no-notify and --dry-run', () => {
  assert.equal(parseRecoveryFlags(['node', 'scrape.js', '--no-notify']).notify, false);
  assert.equal(parseRecoveryFlags(['node', 'scrape.js', '--dry-run']).dryRun, true);
  assert.equal(parseRecoveryFlags(['node', 'scrape.js', '--dry-run', '--individual-limit=12']).individualLimit, 12);
  assert.equal(parseRecoveryFlags(['node', 'scrape.js', '--individual-limit=abc']).individualLimit, 5);
});

import { isArchiveBillUrl } from '../services/scraping/bill-url.js';
import { shouldSkipArchived } from '../services/scraping/page-checks.js';

const LIVE = 'https://www.capitol.hawaii.gov/session/measure_indiv.aspx?billtype=HB&billnumber=9&year=2026';
const ARCH = 'https://www.capitol.hawaii.gov/session/archives/measure_indiv_Archives.aspx?billtype=HB&billnumber=9&year=2026';

test('isArchiveBillUrl', () => {
  assert.equal(isArchiveBillUrl(ARCH), true);
  assert.equal(isArchiveBillUrl(LIVE), false);
  assert.equal(isArchiveBillUrl('https://evil.example/session/archives/measure_indiv_Archives.aspx?x=1'), false);
  assert.equal(isArchiveBillUrl(null), false);
});

test('shouldSkipArchived: archived bills are scraped once their URL is the archive form', () => {
  assert.equal(shouldSkipArchived({ archived: true, url: LIVE }), true);
  assert.equal(shouldSkipArchived({ archived: true, url: ARCH }), false);
  assert.equal(shouldSkipArchived({ archived: false, url: LIVE }), false);
  assert.equal(shouldSkipArchived({ archived: false, url: ARCH }), false);
  assert.equal(shouldSkipArchived({ archived: true, url: 'test://sim-week/SIM-01' }), true);
});
