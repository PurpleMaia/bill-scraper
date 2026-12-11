// The Capitol serves a session's measures at /session/measure_indiv.aspx while the
// session is current, then moves them to /session/archives/measure_indiv_Archives.aspx
// (around Dec 1 / the start of interim). The bill-list report switches to the
// archive form at the same time, and saveBills identifies existing rows by exact
// bill_url — so stored rows must be moved to the archive form before the next
// scrape, or every bill is re-inserted as a duplicate. See
// scripts/archive-bill-urls.js.

const LIVE_PATH = '/session/measure_indiv.aspx?';
const ARCHIVE_PATH = '/session/archives/measure_indiv_Archives.aspx?';

/** True for a Capitol measure URL already in the archive form. */
export function isArchiveBillUrl(url) {
  return typeof url === 'string' && url.includes(ARCHIVE_PATH) && toArchiveBillUrl(url.replace(ARCHIVE_PATH, LIVE_PATH)) !== null;
}

/**
 * Live-session measure URL -> its archive form. Returns null for anything that
 * isn't a live-form Capitol measure URL (already archived, sentinel test://
 * bills, unknown shapes), so callers leave those rows alone.
 */
export function toArchiveBillUrl(url) {
  if (typeof url !== 'string') return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!/(^|\.)capitol\.hawaii\.gov$/.test(parsed.hostname)) return null;
  if (!url.includes(LIVE_PATH)) return null;
  return url.replace(LIVE_PATH, ARCHIVE_PATH);
}
