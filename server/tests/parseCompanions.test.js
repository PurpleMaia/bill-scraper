import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as cheerio from 'cheerio';
import { parseCompanionLinks } from '../services/scraping/all-bills.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const measurePage = readFileSync(
  join(__dirname, '..', 'services', 'scraping', '__fixtures__', 'hawaii-data-test.html'),
  'utf8',
);

test('parseCompanionLinks reads the measure page companionLabel', () => {
  const $ = cheerio.load(measurePage);
  assert.deepEqual(parseCompanionLinks($, $('#MainContent_ListView1_companionLabel_0')), [
    { bill_number: 'HB967', year: 2025 },
  ]);
});

test('parseCompanionLinks falls back to link text and returns [] for an empty cell', () => {
  const $ = cheerio.load('<span id="a"><a href="/x">sb 12 SD1</a></span><span id="b">&nbsp;</span>');
  assert.deepEqual(parseCompanionLinks($, $('#a')), [{ bill_number: 'SB12', year: null }]);
  assert.deepEqual(parseCompanionLinks($, $('#b')), []);
});
