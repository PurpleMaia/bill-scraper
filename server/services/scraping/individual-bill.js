import { db } from '../../../db/kysely/client.js';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { checkAndUpdateDeadStatus } from '../dead-bill.js';
import { computeChange } from '../statusChange.js';
// Deterministic pattern-table classifier (kept the export name for back-compat).
import { classifyStatusWithLLM as classifyBillStatus } from '../statusClassifierService.js';
import { writeAiStatusAndDerive } from '../derivedStatusService.js';
import { parseVersionsAndReports, saveVersionsAndReports } from './versions-reports.js';
import { replaceStatusUpdates } from './status-updates.js';
import { parseCompanionLinks } from './all-bills.js';
import { ScrapeSkipError, isUnusableBillPage, shouldSkipArchived } from './page-checks.js';
import {
  getRandomUserAgent,
  delay,
  INDIVIDUAL_TIMEOUT,
  INDIVIDUAL_MAX_RETRIES,
  INDIVIDUAL_RETRY_DELAY,
} from './config.js';

// Scrape individual bill
// const INDIVIDUAL_URL = 'https://data.capitol.hawaii.gov/session/measure_indiv.aspx?billtype=SB&billnumber=1186&year=2025'; // example endpoint: bills dataset

export async function scrapeIndividual(billClassifier, statusChanges = null, isNewBill = false) {
  console.log('[INDIVIDUAL] NEW CALL WITH CLASSIFIER: ', billClassifier)

  let newBill = false
  let insertedNewBill = false // true once the URL-path insert created a brand-new bills row
  let url, billID
  const urlPattern = /^https?:\/\//i;
  if (urlPattern.test(billClassifier)) {
    // bill url was passed
    console.log('[INDIVIDUAL] using bill URL...')

    // get bill_id for foreign key constraints in later insertions
    const result = await db
      .selectFrom('bills')
      .select(['id', 'archived'])
      .where('bill_url', '=', billClassifier)
      .executeTakeFirst();

    if (result && shouldSkipArchived({ archived: result.archived, url: billClassifier })) {
      throw new ScrapeSkipError('BILL_ARCHIVED', `Bill ${result.id} is archived and its stored URL is not the archive form`);
    }

    // if no result, the bill url is new and not in db yet
    if (!result) {
      console.log('[INDIVIDUAL] No bill found for this URL in DB yet.')  
      newBill = true
    } else {
      console.log('[INDIVIDUAL] found bill id:', result.id)      
      billID = result.id
    }

    url = billClassifier
  } else {
    // bill id was passed through api call
    console.log('[INDIVIDUAL] using billID...');
    billID = billClassifier;

    // get bill_url from passed in billID parameter
    const result = await db
      .selectFrom('bills')
      .select(['bill_url', 'archived'])
      .where('id', '=', billID)
      .executeTakeFirst();

    if (!result) {
      throw new ScrapeSkipError('BILL_UNKNOWN', `No bill with id ${billID}`);
    }
    // Archived bills are only served at the archive path; skip those still stored with the
    // live URL (fetching would return the not-found page). See shouldSkipArchived.
    if (shouldSkipArchived({ archived: result.archived, url: result.bill_url })) {
      throw new ScrapeSkipError('BILL_ARCHIVED', `Bill ${billID} is archived and its stored URL is not the archive form`);
    }

    url = result.bill_url
  }
  
  // normalize if the url is from the old scrape (has all the html)
  if (url.startsWith('<a')) {
    const match = url.match(/href=(["']?)([^"'\s>]+)\1/);
    url = match ? match[2] : null;
    console.log('[INDIVIDUAL] Had to convert:', url)
  }

  // modify url to use data subdomain instead of www subdomain
  const updatedUrl = url.replace("www.", "data.");

  let lastError;

  for (let attempt = 1; attempt <= INDIVIDUAL_MAX_RETRIES; attempt++) {
    try {
      console.log(`[INDIVIDUAL] Scraping individual page (attempt ${attempt}/${INDIVIDUAL_MAX_RETRIES})...`)

      // rate limiting delay — increases with each retry
      await delay(attempt === 1 ? 1000 : INDIVIDUAL_RETRY_DELAY * (attempt - 1))

      const response = await axios.get(updatedUrl, {
        headers: {
          'User-Agent': getRandomUserAgent(),
          Accept: 'text/html',
          Referer: 'https://data.capitol.hawaii.gov',
        },
        timeout: INDIVIDUAL_TIMEOUT,
        maxRedirects: 5,
      });

      const $ = cheerio.load(response.data)

      // extract base metadata from the page
      const description = $('#MainContent_ListView1_descriptionLabel_0').text().trim();
      const committeeAssignment = $('#MainContent_ListView1_current_referralLabel_0').text().trim();
      const billTitle = $('#MainContent_ListView1_measure_titleLabel_0').text().trim();
      const introducers = $('#MainContent_ListView1_introducerLabel_0').text().trim();
      const billNumber = $('#MainContent_LinkButtonMeasure').text().trim().split(' ')[0];
      const companions = parseCompanionLinks($, $('#MainContent_ListView1_companionLabel_0'));

      // The Capitol answers a missing/archived measure with a 200 redirect to its
      // not-found page. Stop before any write: saving it would blank this bill's fields.
      const finalUrl = response.request?.res?.responseUrl || updatedUrl;
      const hasStatusTable = $('#MainContent_GridViewStatus').length > 0;
      if (isUnusableBillPage({ finalUrl, description, billTitle, hasStatusTable })) {
        throw new ScrapeSkipError('BILL_PAGE_UNAVAILABLE', `Capitol returned no bill page for ${url} (landed on ${finalUrl})`);
      }

      // If new bill, insert into bills table to get billID for foreign key constraints
      // Should only happen when using URL parameter
      if (newBill) {
        console.log('[INDIVIDUAL] This is a NEW BILL, inserting bill info into bills table...')
        const newBillId = await db
          .insertInto('bills')
          .values({
            bill_url: url,
            description: description,
            committee_assignment: committeeAssignment,
            bill_title: billTitle,
            introducer: introducers,
            bill_number: billNumber,
            companions: JSON.stringify(companions),
            updated_at: new Date(),
          }).returning('bills.id').executeTakeFirst();
        console.log('[INDIVIDUAL] New bill inserted with ID:', newBillId.id)
        billID = newBillId.id
        newBill = false; // only insert once even if we somehow retry past this point
        insertedNewBill = true; // ensure ai_status gets classified below
      }

      // extract status updates
      const updates = []
      $('#MainContent_GridViewStatus tr').each((_, row) => {
        const tds = $(row).find('td');
        if (tds.length === 3) {
          const date = $(tds[0]).text().trim();
          const chamber = $(tds[1]).text().trim();
          const statusText = $(tds[2]).text().trim();

          // building row in status_updates
          updates.push({
            bill_id: billID, // FK
            chamber: chamber,
            date: date,
            statustext: statusText
          });
        }
      });

      // The site removed the old #..._current_statusLabel_0 element, so derive the current
      // status from the newest status_updates row instead. GridViewStatus renders newest-first,
      // but DOM/DB order isn't guaranteed — pick the max by date (M/D/YYYY). This is the raw
      // status text (e.g. "Referred to PSM/WLA.") the classifier + dead-check consume.
      const newestUpdate = updates.reduce(
        (newest, u) => (!newest || new Date(u.date) > new Date(newest.date) ? u : newest),
        null,
      );
      const currentStatus = newestUpdate ? newestUpdate.statustext : '';

      // build bill data object to return, including updates array
      const billData = {
        bill_url: updatedUrl,
        bill_number: billNumber,
        bill_title: billTitle,
        description: description,
        current_status: currentStatus,
        committee_assignment: committeeAssignment,
        introducer: introducers,
        updates: updates
      };

      console.log('[INDIVIDUAL] # Updates found:', updates.length)

      // save this bill's status updates to status_updates table (replaces any existing updates for this bill) 
      await saveUpdates(updates)

      // Read the previously stored status BEFORE we overwrite it, so we can
      // detect whether the scraped status differs from last run's value.
      // Isolated try/catch: a DB hiccup here must not fail the HTTP scrape.
      let priorRow = null;
      try {
        priorRow = await db
          .selectFrom('bills')
          .select(['current_status_string', 'dead', 'bill_title', 'ai_status'])
          .where('id', '=', billID)
          .executeTakeFirst();
      } catch (err) {
        console.error(`[NOTIFY] Could not read prior status for ${billNumber}:`, err?.message || err);
      }
      const priorStatus = priorRow?.current_status_string ?? null;
      const priorDead = priorRow?.dead ?? false;
      // The scraper's own last classification. NOT bills.bill_status: that is the public status,
      // derived from ai_status + org consensus (derivedStatus.js), and the scraper must not
      // overwrite it with its own classification.
      const priorAiStatus = priorRow?.ai_status ?? null;

      // Guard against a transient empty scrape overwriting the stored baseline.
      const hasStatus = !!currentStatus && currentStatus.trim().length > 0;

      // update bill data in bills table if new amendments were made
      const billUpdate = {
        description: description,
        committee_assignment: committeeAssignment,
        introducer: introducers,
        companions: JSON.stringify(companions),
        updated_at: new Date(),
      };
      // Reclassify when: this is a brand-new bill, the raw status text changed since last run, OR
      // ai_status is still null/'unassigned'. That last condition lets bills whose text has gone
      // static (e.g. after sine die) still get classified, and backfills ai_status on the first
      // scrape that reaches each bill.
      const isBrandNew = isNewBill || insertedNewBill;
      const isUnclassified = !priorAiStatus || priorAiStatus === 'unassigned';
      const shouldClassify = hasStatus && (isBrandNew || priorStatus !== currentStatus || isUnclassified);
      // current_status_string doubles as the "already classified this text" marker. When we're
      // about to classify, it is written in the SAME transaction as ai_status/bill_status (below),
      // so a failed classify/derive leaves the old text in place and the next scrape retries.
      if (hasStatus && !shouldClassify) billUpdate.current_status_string = currentStatus;
      await db.updateTable('bills')
        .set(billUpdate)
        .where('id', '=', billID)
        .execute();
      console.log('[INDIVIDUAL] Bill data updated', billID);

      // Classify the official kanban stage into bills.ai_status (deterministic pattern-table
      // classifier), then recompute the PUBLIC bills.bill_status from ai_status + every org's
      // org_bills status (derivedStatus.js, same algorithm as the bill-tracker), in one
      // transaction with the bills row locked (writeAiStatusAndDerive). The scraper never writes
      // its classification straight into bill_status: that would overwrite org consensus on every
      // scrape. A bill no org tracks ends up with bill_status === ai_status, as before.
      // Both happen BEFORE the dead check, which reads the fresh ai_status.
      // Isolated try/catch: a classification failure must not fail the HTTP scrape.
      // Hoisted so the change record below can compare the fresh classification against
      // priorAiStatus. Null when we didn't reclassify this run (stage unchanged).
      let newAiStatus = null;
      if (shouldClassify) {
        try {
          console.log(`[STATUS] Classifying ${billNumber} (new=${isBrandNew}, textChanged=${priorStatus !== currentStatus}, wasUnassigned=${isUnclassified})...`);
          newAiStatus = await classifyBillStatus(billID);
          // A null classification still records the text (and re-derives against the stored
          // ai_status): there is nothing to retry until the text changes.
          const derived = await writeAiStatusAndDerive(billID, newAiStatus, { current_status_string: currentStatus });
          if (newAiStatus) {
            console.log(`[STATUS] ${billNumber} ai_status="${newAiStatus}", public bill_status="${derived?.derived}" (${derived?.orgStatuses.length ?? 0} org status(es))`);
          } else {
            console.warn(`[STATUS] ${billNumber}: no usable classification, ai_status left unchanged`);
          }
        } catch (err) {
          newAiStatus = null; // nothing was written; don't report a stage change
          console.error(`[STATUS] Failed to classify/derive status for ${billNumber} (will retry next scrape):`, err?.message || err);
        }
      }

      // check if the bill is dead after saving updates + classifying (returns whether dead flipped).
      // Runs AFTER the classify so it reads the fresh ai_status, not last run's value.
      const deadResult = await checkAndUpdateDeadStatus(billID, billNumber, committeeAssignment, updates);

      // Record a notifiable change for end-of-run follower notifications. Detection keys on
      // the OFFICIAL kanban stage (ai_status), NOT the raw current_status_string (so wording
      // tweaks don't notify) and NOT the public bill_status (org moves aren't Capitol news; the
      // digest describes what happened at the Legislature, with the raw line as `raw_status`).
      // `effectiveAiStatus` = the stage after this run: the fresh classification if we
      // reclassified, else the unchanged prior stage. Skipped for brand-new bills (no baseline).
      // A bill whose prior ai_status is null or 'unassigned' has no baseline either: before the
      // ai_status/bill_status split, ai_status was 'unassigned' on nearly every 2026 bill, so
      // treating that as a real stage would notify "Not Assigned -> X" on every followed bill
      // on the first post-split scrape. Only a dead flip is reported for such a bill.
      if (statusChanges && priorRow && !isNewBill && hasStatus) {
        const effectiveAiStatus = newAiStatus ?? priorAiStatus;
        const change = computeChange({
          billId: billID,
          billNumber,
          billTitle: billTitle,
          oldStatus: isUnclassified ? effectiveAiStatus : priorAiStatus,
          newStatus: effectiveAiStatus,
          oldDead: priorDead,
          newDead: deadResult.dead,
        });
        if (change) {
          change.raw_status = currentStatus; // the live Capitol line, shown as subtext
          statusChanges.push(change);
          console.log(`[NOTIFY] Change captured for ${billNumber}: "${change.old_status}" → "${change.new_status}", dead ${change.old_dead}→${change.new_dead}`);
        }
      }

      // Capture measure versions and committee reports. Isolated: any failure here
      // (parse, DB, or a single document fetch) must not fail the main scrape.
      try {
        const parsedDocs = parseVersionsAndReports(response.data);
        await saveVersionsAndReports(billID, billNumber, parsedDocs);
      } catch (err) {
        console.warn(`[VERSIONS] ${billNumber}: failed to capture versions/reports:`, err?.message || err);
      }

      return billData;
    } catch (error) {
      // Not transient: don't retry, and keep the code so callers can tell it apart.
      if (error instanceof ScrapeSkipError) throw error;
      lastError = error;
      const isTimeout = error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT' ||
        error?.message?.toLowerCase().includes('timeout');
      const isNetworkError = error?.code === 'ECONNREFUSED' || error?.code === 'ENOTFOUND' ||
      error?.code === 'ECONNRESET' || error?.response?.status === 503 || error?.response?.status === 502 ||
        error?.response?.status === 500 || error?.response?.status === 504;

      if ((isTimeout || isNetworkError) && attempt < INDIVIDUAL_MAX_RETRIES) {
        const retryIn = INDIVIDUAL_RETRY_DELAY * attempt;
        console.warn(`[INDIVIDUAL] Attempt ${attempt} failed for ${billClassifier} (${error.message}). Retrying in ${retryIn / 1000}s...`);
        continue;
      }

      console.error('[INDIVIDUAL] Error scraping bill:', billClassifier, error?.message || error);
      throw new Error(`Bill ${billClassifier}: ${error?.message || error}`);
    }
  }

  throw new Error(`Bill ${billClassifier}: Failed after ${INDIVIDUAL_MAX_RETRIES} attempts — ${lastError?.message || lastError}`);

}


export async function saveUpdates(updates) {
  if (!updates || updates.length === 0) {
    console.log('[SAVE UPDATES] No updates to save');
    return 0;
  }

  const billId = updates[0].bill_id;
  console.log(`[SAVE UPDATES] Replacing ${updates.length} updates for bill ${billId}...`);

  try {
    // Delete + insert in one transaction: a failed insert rolls the delete back,
    // so the bill keeps its previous history instead of ending up with none.
    const saved = await replaceStatusUpdates(db, billId, updates);
    console.log(`[SAVE UPDATES] Saved ${saved} updates for bill ${billId}`);
    return saved;
  } catch (error) {
    console.error(`[SAVE UPDATES] Error saving updates for bill ${billId} (previous history kept):`, error);
    return 0;
  }
}