// Pure checks for individual-bill scrapes. No DB or network, so they're unit-testable.
import { isArchiveBillUrl } from './bill-url.js';

/**
 * A scrape that must stop without writing anything and without retrying.
 * code: 'BILL_ARCHIVED' (bill is archived; the Capitol no longer serves its page),
 *       'BILL_PAGE_UNAVAILABLE' (the Capitol returned its not-found page or an empty page),
 *       'BILL_UNKNOWN' (no such bill id in our DB).
 */
export class ScrapeSkipError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ScrapeSkipError';
    this.code = code;
  }
}

/** HTTP status the /scrape-individual route returns for each skip code. */
export const SKIP_STATUS = { BILL_ARCHIVED: 409, BILL_PAGE_UNAVAILABLE: 404, BILL_UNKNOWN: 404 };

/**
 * True when the fetched page has no bill on it: the Capitol redirected to its
 * measurenotfound page (sent with HTTP 200), or none of the bill's fields are present.
 * Saving such a page would blank the bill's description/committee/introducer.
 */
export function isUnusableBillPage({ finalUrl = '', description = '', billTitle = '', hasStatusTable = false }) {
  if (/measurenotfound/i.test(finalUrl)) return true;
  return !description && !billTitle && !hasStatusTable;
}

/**
 * Should an individual scrape skip this bill because it's archived?
 * bills.archived is the tracker's "past session" flag. The Capitol still serves a past
 * session's measures, but only at the archive path, so an archived bill is skipped only
 * while its stored URL is still the live form (which would land on the not-found page).
 * Once scripts/archive-bill-urls.js has moved it to the archive form, it is scraped.
 */
export function shouldSkipArchived({ archived, url }) {
  return !!archived && !isArchiveBillUrl(url);
}
