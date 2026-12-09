// Pure helpers shared by the companion backfill/report scripts (unit-tested in
// server/tests/companionsLib.test.js). DB-touching helpers take `db` as an argument.
import { sql } from 'kysely';

/**
 * Measure identity from a Capitol bill URL: "HB9:2026". Host, path and parameter
 * order don't matter. Returns null when the URL lacks billtype/billnumber/year.
 * @param {string|null|undefined} url
 */
export function measureKey(url) {
  if (!url) return null;
  let params;
  try {
    params = new URL(url, 'https://www.capitol.hawaii.gov').searchParams;
  } catch {
    return null;
  }
  const lower = new Map([...params.entries()].map(([k, v]) => [k.toLowerCase(), v]));
  const type = lower.get('billtype');
  const num = lower.get('billnumber');
  const year = lower.get('year');
  if (!type || !num || !year) return null;
  return `${type.toUpperCase()}${num.trim()}:${year.trim()}`;
}

/**
 * Whether the stored jsonb value already equals the scraped list (order-insensitive).
 * NULL (never scraped) never equals anything, so it is always written.
 * @param {unknown} stored
 * @param {Array<{bill_number: string, year: number|null}>} scraped
 */
export function sameCompanions(stored, scraped) {
  if (!Array.isArray(stored)) return false;
  const key = (c) => `${c?.bill_number}:${c?.year ?? ''}`;
  const a = stored.map(key).sort();
  const b = scraped.map(key).sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * The full (every measure, not only those with action) list report for one chamber.
 * @param {number} year
 * @param {'hb'|'sb'} chamber
 */
export function listReportUrl(year, chamber) {
  const title = encodeURIComponent(`${chamber === 'hb' ? 'House' : 'Senate'} Bills ${year}`);
  return `https://data.capitol.hawaii.gov/advreports/advreport.aspx?year=${year}&report=deadline&active=false&rpt_type=&measuretype=${chamber}&title=${title}`;
}

/**
 * `--years=2025,2026` → [2025, 2026]; falls back to `defaults`. Throws on a bad value.
 * @param {string[]} argv
 * @param {number[]} defaults
 */
export function parseYearsArg(argv, defaults) {
  const arg = argv.find((a) => a.startsWith('--years='));
  if (!arg) return defaults;
  const years = arg.slice('--years='.length).split(',').map((s) => Number(s.trim()));
  if (years.length === 0 || years.some((y) => !Number.isInteger(y) || y < 1990 || y > 2100)) {
    throw new Error(`Bad --years value: ${arg}`);
  }
  return years;
}

/** Host of DATABASE_URL, for the "which database am I about to touch" banner. */
export function databaseHost() {
  try {
    return new URL(process.env.DATABASE_URL).host;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

/** Whether migration 000044 (bills.companions) is applied. */
export async function hasCompanionsColumn(db) {
  const { rows } = await sql`
    select 1 from information_schema.columns
    where table_name = 'bills' and column_name = 'companions'
  `.execute(db);
  return rows.length > 0;
}
