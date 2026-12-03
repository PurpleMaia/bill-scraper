// Server-to-server broker to the dev-bill-tracker auth API (shared DB, sibling app).
// Isolates the network I/O so the pure logic in sessionAuth.js stays testable.
//
// Why this exists: the browser cannot call dev-bill-tracker's /api/auth/* directly — those
// endpoints emit no CORS headers and the `session` cookie is host-only to dev-bill-tracker.
// So this app's Express backend calls them server-side (CORS does not apply) and re-issues
// the session as its own same-origin cookie.

import {
  SESSION_COOKIE,
  extractSessionFromSetCookie,
} from './sessionAuth.js';

// Last resort when neither BILL_TRACKER_API_URL nor APP_URL is set.
const DEFAULT_BILL_TRACKER_API_URL = 'https://dev-bill-tracker.purplemaia.org/api';

const trimSlashes = (url) => url.replace(/\/+$/, '');

// Loop guard. APP_URL must be the BILL-TRACKER's URL. If a deployment sets it (or
// BILL_TRACKER_API_URL) to THIS app's own origin, brokered calls would land on this
// app's own /api/auth/* routes, which broker again: unbounded recursion, and
// sign-in hangs. Every outbound broker request carries this header, and
// brokerLoopGuard (mounted on /api/auth) fails fast when it sees one come back.
export const BROKER_HOP_HEADER = 'x-foodplus-auth-broker';
const HOP = { [BROKER_HOP_HEADER]: '1' };

/** Express middleware for this app's /api/auth routes. */
export function brokerLoopGuard(req, res, next) {
  if (req.headers?.[BROKER_HOP_HEADER]) {
    console.error(
      `[AUTH] Broker loop: sign-in was brokered to this app itself (${billTrackerApiBase()}). ` +
      'Set APP_URL (or BILL_TRACKER_API_URL) to the bill-tracker URL, not this app\'s.',
    );
    return res.status(508).json({ error: 'auth_broker_loop' });
  }
  return next();
}

// Base URL of the bill-tracker API that sign-in, session checks and logout are brokered to.
// Resolution order:
//   1. BILL_TRACKER_API_URL — explicit override, only needed if the API isn't at APP_URL/api
//   2. APP_URL + '/api'     — APP_URL is the bill-tracker app (same base the email links
//                             use), so each environment follows its own APP_URL
//   3. the dev tracker      — local fallback
// Read on every call so the value is never frozen at import time.
export function billTrackerApiBase() {
  const override = (process.env.BILL_TRACKER_API_URL || '').trim();
  if (override) return trimSlashes(override);
  const appUrl = (process.env.APP_URL || '').trim();
  if (appUrl) return `${trimSlashes(appUrl)}/api`;
  return DEFAULT_BILL_TRACKER_API_URL;
}

/**
 * Validate a session token against dev-bill-tracker.
 * Returns the parsed payload { user, memberships } (user null when invalid/expired).
 *
 * A malformed/garbage session cookie makes dev-bill-tracker return 500 (it fails to
 * decode the token) — that is a logged-out state, not an outage, so we normalize any
 * non-2xx response into { user: null }. Only a thrown network error propagates, so the
 * route can tell "provider unreachable" (502) apart from "not logged in".
 */
export async function fetchSession(sessionToken) {
  const headers = { ...HOP };
  if (sessionToken) headers.Cookie = `${SESSION_COOKIE}=${sessionToken}`;

  const resp = await fetch(`${billTrackerApiBase()}/auth/session`, {
    method: 'GET',
    headers,
  });

  if (!resp.ok) {
    return { user: null, memberships: [] };
  }
  return resp.json();
}

/**
 * Attempt a credentials login against dev-bill-tracker.
 * Returns { ok, status, sessionToken?, body }:
 *  - ok=true + sessionToken when login succeeded and a session cookie came back
 *  - ok=false + status/body for 400 (validation), 401 (bad creds), 429 (rate limited), etc.
 */
export async function loginWithCredentials(authString, password) {
  // dev-bill-tracker's loginSchema expects `authString` (email OR username) + `password`.
  const resp = await fetch(`${billTrackerApiBase()}/auth/login`, {
    method: 'POST',
    headers: { ...HOP, 'Content-Type': 'application/json' },
    body: JSON.stringify({ authString, password }),
  });

  let body = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }

  if (!resp.ok) {
    return { ok: false, status: resp.status, body };
  }

  // Node's fetch exposes multiple Set-Cookie via getSetCookie().
  const setCookies =
    typeof resp.headers.getSetCookie === 'function'
      ? resp.headers.getSetCookie()
      : resp.headers.get('set-cookie');
  const sessionToken = extractSessionFromSetCookie(setCookies);

  if (!sessionToken) {
    // Logged in upstream but no session cookie returned — treat as failure to be safe.
    return { ok: false, status: 502, body: { error: 'No session returned by auth provider' } };
  }

  return { ok: true, status: 200, sessionToken, body };
}

/**
 * Best-effort logout at dev-bill-tracker. Never throws — clearing our own cookie is what
 * actually logs the user out of this app.
 */
export async function logoutUpstream(sessionToken) {
  if (!sessionToken) return;
  try {
    await fetch(`${billTrackerApiBase()}/auth/logout`, {
      method: 'POST',
      headers: { ...HOP, Cookie: `${SESSION_COOKIE}=${sessionToken}` },
    });
  } catch {
    // ignore — our cookie clear below is the source of truth for this app
  }
}
