import { Router } from 'express';
import { main, updateScrapingStats } from '../services/scrapingService.js';
import { saveBills } from '../services/scraping/all-bills.js';
import { scrapeIndividual } from '../services/scraping/individual-bill.js';
import { getAllBillsContext } from '../services/bills.js';
import { db } from '../../db/kysely/client.js';
import { listFixtures } from '../tests/__fixtures__/classifier/index.js';
import { seedBefore, injectAfter, injectDeadlineWarning, resetHarness } from '../services/classifierTestService.js';
import {
  getSessionFromCookieHeader,
  buildSessionCookieAttributes,
  buildClearSessionCookie,
  evaluateAccess,
  SESSION_COOKIE,
} from '../services/auth/sessionAuth.js';
import { fetchSession, loginWithCredentials, logoutUpstream, brokerLoopGuard } from '../services/auth/authBroker.js';
import { withRunLock, SCRAPE_LOCK } from '../../db/kysely/run-lock.js';
import { createApiAuth } from '../services/auth/apiAuth.js';
import { ScrapeSkipError, SKIP_STATUS } from '../services/scraping/page-checks.js';
const router = Router();

if (!process.env.SCRAPER_SECRET) {
  console.error('[API AUTH] SCRAPER_SECRET is not set: server-to-server calls (bill-tracker) will be rejected');
}

// Every /api route needs auth except sign-in and /cron-health (see apiAuth.js).
router.use(createApiAuth({
  getSecret: () => process.env.SCRAPER_SECRET,
  getSessionFromCookieHeader,
  fetchSession,
  evaluateAccess,
}));

// Issue a Secure cookie only when the request actually arrived over HTTPS (directly or via
// a TLS-terminating proxy). This keeps login working over http://localhost in dev while
// always setting Secure in production behind the Dokku proxy.
function isSecureRequest(req) {
  return req.secure || (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

// --- UI-gate auth (brokered against sibling dev-bill-tracker app; shared DB) ---

// Fail fast if the broker target points back at this app (see brokerLoopGuard).
router.use('/auth', brokerLoopGuard);

// GET /api/auth/session - who-am-I check for the frontend gate.
// Relays dev-bill-tracker's session, then applies this app's email-domain access rule.
router.get('/auth/session', async (req, res) => {
  try {
    const token = getSessionFromCookieHeader(req.headers.cookie);
    if (!token) return res.json({ user: null, allowed: false, reason: 'not_authenticated' });

    const payload = await fetchSession(token);
    const access = evaluateAccess(payload);
    res.json({
      user: access.allowed ? access.user : null,
      memberships: payload.memberships || [],
      allowed: access.allowed,
      reason: access.reason,
    });
  } catch (error) {
    console.error('Error in auth/session endpoint:', error);
    res.status(502).json({ user: null, allowed: false, error: 'Auth provider unavailable' });
  }
});

// POST /api/auth/login - credentials login brokered to dev-bill-tracker.
// On success, re-issues the session as this app's own same-origin cookie, but only
// if the account passes the email-domain gate.
router.post('/auth/login', async (req, res) => {
  try {
    // dev-bill-tracker accepts email OR username as `authString`; the frontend sends `email`.
    const { email, authString, password } = req.body || {};
    const identifier = authString || email;
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Email/username and password are required' });
    }

    const result = await loginWithCredentials(identifier, password);
    if (!result.ok) {
      const message =
        result.status === 429
          ? (result.body?.error || 'Too many login attempts. Please try again later.')
          : (result.body?.error || 'Invalid email or password');
      return res.status(result.status === 429 ? 429 : 401).json({ error: message });
    }

    // Confirm the logged-in account is allowed before issuing our cookie.
    const payload = await fetchSession(result.sessionToken);
    const access = evaluateAccess(payload);
    if (!access.allowed) {
      await logoutUpstream(result.sessionToken);
      return res.status(403).json({ error: 'This account is not authorized for the bill tracker.' });
    }

    const attrs = buildSessionCookieAttributes({ secure: isSecureRequest(req) });
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${result.sessionToken}; ${attrs}`);
    res.json({ user: access.user, allowed: true });
  } catch (error) {
    console.error('Error in auth/login endpoint:', error);
    res.status(502).json({ error: 'Auth provider unavailable' });
  }
});

// POST /api/auth/logout - clear our session cookie (and best-effort upstream logout).
router.post('/auth/logout', async (req, res) => {
  try {
    const token = getSessionFromCookieHeader(req.headers.cookie);
    await logoutUpstream(token);
  } catch (error) {
    console.error('Error during upstream logout (ignored):', error);
  }
  res.setHeader('Set-Cookie', buildClearSessionCookie({ secure: isSecureRequest(req) }));
  res.json({ ok: true });
});

// GET /api/scrape-bills - Start scraping process
// Shares the cron's run lock so a manual scrape can't overlap the cron or scrape:recover.
router.get('/scrape-bills', async (req, res) => {
  try {
    const { acquired, result } = await withRunLock(SCRAPE_LOCK, (signal) => main({ signal }));
    if (!acquired) {
      return res.status(409).json({
        error: 'scrape_in_progress',
        details: 'Another scrape (the daily cron or scrape:recover) is already running. Try again once it finishes.',
      });
    }
    // main() returns nothing today; optional chaining keeps the response from
    // crashing (it threw "Cannot read properties of undefined" after every scrape).
    res.json({
      bills: result?.bills,
      individualBillsData: result?.individualBillsData,
    });
  } catch (error) {
    console.error('Error in scrape-bills endpoint:', error);
    res.status(500).json({ 
      error: 'Failed to scrape bills',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// POST /api/save-bills - Save bills to database
router.post('/save-bills', async (req, res) => {
  try {
    const { bills } = req.body;
    
    if (!bills || !Array.isArray(bills)) {
      return res.status(400).json({ error: 'Invalid bills data' });
    }
    
    const { billIds } = await saveBills(bills);
    res.json({ successCount: billIds.length });
  } catch (error) {
    console.error('Error in save-bills endpoint:', error);
    res.status(500).json({ 
      error: 'Failed to save bills',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// POST /api/update-scraping-stats - Update scraping statistics
router.post('/update-scraping-stats', async (req, res) => {
  try {
    const { billsSaved, success, errorMessage } = req.body;
    
    if (typeof billsSaved !== 'number' || typeof success !== 'boolean') {
      return res.status(400).json({ error: 'Invalid stats data' });
    }

    await updateScrapingStats(billsSaved, success, errorMessage);
    res.json({ success: true });
  } catch (error) {
    console.error('Error in update-scraping-stats endpoint:', error);
    res.status(500).json({ 
      error: 'Failed to update scraping stats',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// GET /api/scrape-individual
router.post('/scrape-individual', async (req, res) =>{
  try{
    const { classifier } = req.body
    console.log('from url body:', classifier)
    const individualBill = await scrapeIndividual(classifier)
    res.json({ individualBill });
  }catch(error){
    if (error instanceof ScrapeSkipError) {
      console.warn('[scrape-individual] skipped:', error.code, error.message);
      return res.status(SKIP_STATUS[error.code] ?? 422).json({ error: error.message, code: error.code });
    }
    console.error('Error in scrape-individual endpoint:', error);
    res.status(500).json({ error: 'Scrape failed' });
  }
})

// GET /api/cron-health - Check if cron job has run recently
// Read-only: it reports status but sends no alerts. It is public and the dashboard
// widget calls it on every page load, so emailing from here sent one alert per
// visitor (or per refresh) during an outage. "The cron hasn't run" is alerted by
// the Better Stack heartbeat instead (server/services/monitoring/heartbeat.js).
router.get('/cron-health', async (req, res) => {
  try {
    const latest = await db
      .selectFrom('scraping_stats')
      .select(['last_scrape_time', 'success', 'error_message', 'bills_scraped'])
      .orderBy('last_scrape_time', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (!latest) {
      const msg = 'No scraping stats found — cron job may have never run.';
      return res.json({ healthy: false, reason: msg });
    }

    const hoursSince = (Date.now() - new Date(latest.last_scrape_time).getTime()) / (1000 * 60 * 60);
    const stale = hoursSince > 26;
    const healthy = !stale && latest.success;

    res.json({
      healthy,
      lastScrapeTime: latest.last_scrape_time,
      hoursSinceLastScrape: Math.round(hoursSince * 10) / 10,
      lastSuccess: latest.success,
      lastBillsScraped: latest.bills_scraped,
      lastError: latest.error_message || null,
    });
  } catch (error) {
    console.error('Error in cron-health endpoint:', error);
    res.status(500).json({
      healthy: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// GET /api/all-bills-context
router.get('/all-bills-context', async (req, res) => {
  try {
    const { allBills, foodBills, lastScrapeTime } = await getAllBillsContext();
    res.json({ allBills, foodBills, lastScrapeTime });
  } catch (error) {
    console.error('Error in all-bills-context endpoint:', error);
    res.status(500).json({
      error: 'Failed to get bills context',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// ── Classifier test/debug harness ──────────────────────────────────────────
// Deterministic before→after experiment against classifyStatusWithLLM using curated
// fixtures, plus the change→notification email path. Operates only on throwaway
// test:// bill rows — see classifierTestService.js.

// GET /api/classifier-test/fixtures - list available fixtures for the dropdown
router.get('/classifier-test/fixtures', async (req, res) => {
  try {
    res.json({ fixtures: listFixtures() });
  } catch (error) {
    console.error('Error in classifier-test/fixtures endpoint:', error);
    res.status(500).json({ error: 'Failed to list fixtures', details: error instanceof Error ? error.message : 'Unknown error' });
  }
});

// POST /api/classifier-test/seed-before - seed "before" state and classify
router.post('/classifier-test/seed-before', async (req, res) => {
  try {
    const { fixtureId } = req.body;
    if (!fixtureId) return res.status(400).json({ error: 'fixtureId is required' });
    const result = await seedBefore(fixtureId);
    res.json(result);
  } catch (error) {
    console.error('Error in classifier-test/seed-before endpoint:', error);
    res.status(500).json({ error: 'Failed to seed before state', details: error instanceof Error ? error.message : 'Unknown error' });
  }
});

// POST /api/classifier-test/inject-after - inject new update, re-classify, send notification
router.post('/classifier-test/inject-after', async (req, res) => {
  try {
    const { fixtureId, email } = req.body;
    if (!fixtureId) return res.status(400).json({ error: 'fixtureId is required' });
    const result = await injectAfter(fixtureId, email);
    res.json(result);
  } catch (error) {
    console.error('Error in classifier-test/inject-after endpoint:', error);
    res.status(500).json({ error: 'Failed to inject after state', details: error instanceof Error ? error.message : 'Unknown error' });
  }
});

// POST /api/classifier-test/deadline-warn - run the deadline-warning path for the harness bill
router.post('/classifier-test/deadline-warn', async (req, res) => {
  try {
    const { fixtureId, email, today } = req.body;
    if (!fixtureId) return res.status(400).json({ error: 'fixtureId is required' });
    const result = await injectDeadlineWarning(fixtureId, email, { today });
    res.json(result);
  } catch (error) {
    console.error('Error in classifier-test/deadline-warn endpoint:', error);
    res.status(500).json({ error: 'Failed to run deadline warning', details: error instanceof Error ? error.message : 'Unknown error' });
  }
});

// POST /api/classifier-test/reset - delete throwaway harness bill(s)
router.post('/classifier-test/reset', async (req, res) => {
  try {
    const { fixtureId } = req.body || {};
    const result = await resetHarness(fixtureId);
    res.json(result);
  } catch (error) {
    console.error('Error in classifier-test/reset endpoint:', error);
    res.status(500).json({ error: 'Failed to reset harness', details: error instanceof Error ? error.message : 'Unknown error' });
  }
});

export default router;