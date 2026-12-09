import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureKey, sameCompanions, listReportUrl, parseYearsArg } from '../../scripts/companions/companions-lib.js';

test('measureKey ignores host and parameter order', () => {
  assert.equal(
    measureKey('https://www.capitol.hawaii.gov/session/measure_indiv.aspx?billtype=HB&billnumber=9&year=2026'),
    'HB9:2026',
  );
  assert.equal(
    measureKey('https://data.capitol.hawaii.gov/session/measure_indiv.aspx?year=2026&billnumber=9&billtype=hb'),
    'HB9:2026',
  );
});

test('measureKey returns null without the measure params', () => {
  assert.equal(measureKey('test://sim/1'), null);
  assert.equal(measureKey(null), null);
});

test('sameCompanions: NULL never matches, order does not matter', () => {
  assert.equal(sameCompanions(null, []), false);
  assert.equal(sameCompanions([], []), true);
  assert.equal(
    sameCompanions(
      [{ bill_number: 'SB2', year: 2025 }, { bill_number: 'SB1', year: 2025 }],
      [{ bill_number: 'SB1', year: 2025 }, { bill_number: 'SB2', year: 2025 }],
    ),
    true,
  );
  assert.equal(sameCompanions([{ bill_number: 'SB1', year: 2025 }], [{ bill_number: 'SB1', year: 2026 }]), false);
});

test('listReportUrl asks for every measure (active=false) of one chamber', () => {
  const url = listReportUrl(2025, 'sb');
  assert.match(url, /year=2025/);
  assert.match(url, /active=false/);
  assert.match(url, /measuretype=sb/);
});

test('parseYearsArg parses, defaults and rejects junk', () => {
  assert.deepEqual(parseYearsArg(['node', 'x', '--years=2025,2026'], [1]), [2025, 2026]);
  assert.deepEqual(parseYearsArg(['node', 'x'], [2026]), [2026]);
  assert.throws(() => parseYearsArg(['--years=abc'], []));
});
