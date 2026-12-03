import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUnusableBillPage, ScrapeSkipError, SKIP_STATUS } from '../services/scraping/page-checks.js';

test('isUnusableBillPage: Capitol not-found redirect is unusable even if fields look present', () => {
  assert.equal(isUnusableBillPage({ finalUrl: 'https://data.capitol.hawaii.gov/session/measurenotfound.aspx?type=archive', description: 'x' }), true);
});

test('isUnusableBillPage: page with no bill fields and no status table is unusable', () => {
  assert.equal(isUnusableBillPage({ finalUrl: 'https://data.capitol.hawaii.gov/session/measure_indiv.aspx?billtype=HB&billnumber=1546&year=2026' }), true);
});

test('isUnusableBillPage: a real bill page (incl. the archive redirect) is usable', () => {
  const finalUrl = 'https://data.capitol.hawaii.gov/session/archives/measure_indiv_Archives.aspx?billtype=SB&billnumber=1186&year=2025';
  assert.equal(isUnusableBillPage({ finalUrl, description: 'Establishes...', billTitle: 'RELATING TO FOOD', hasStatusTable: true }), false);
  assert.equal(isUnusableBillPage({ finalUrl, hasStatusTable: true }), false);
});

test('ScrapeSkipError carries a code with a mapped HTTP status', () => {
  const e = new ScrapeSkipError('BILL_ARCHIVED', 'archived');
  assert.equal(e.code, 'BILL_ARCHIVED');
  assert.ok(e instanceof Error);
  assert.equal(SKIP_STATUS.BILL_ARCHIVED, 409);
  assert.equal(SKIP_STATUS.BILL_PAGE_UNAVAILABLE, 404);
});
