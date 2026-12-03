// API auth gate for /api/*. Two ways in:
//   1. Server-to-server: `Authorization: Bearer <SCRAPER_SECRET>` (the bill-tracker app).
//   2. The dashboard: a signed-in, allowed session cookie (same check as /api/auth/session).
// Everything else gets 401. Only sign-in (/auth/*) and the read-only /cron-health stay open.
// With SCRAPER_SECRET unset, no bearer token is ever accepted (fails closed).
import { createHash, timingSafeEqual } from 'node:crypto';

const OPEN_API_PATHS = [/^\/auth(\/|$)/, /^\/cron-health\/?$/];

/** True for routes that must stay reachable without auth. `path` is relative to /api. */
export function isOpenApiPath(path) {
  return OPEN_API_PATHS.some((re) => re.test(path || ''));
}

/** The token from an `Authorization: Bearer <token>` header, or null. */
export function parseBearer(header) {
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match ? match[1].trim() : '';
  return token || null;
}

/** Constant-time check of a bearer header against the secret. False when no secret is set. */
export function bearerMatches(header, secret) {
  if (!secret) return false;
  const token = parseBearer(header);
  if (!token) return false;
  // Hash both sides so timingSafeEqual gets equal-length buffers whatever was sent.
  const a = createHash('sha256').update(token).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

/**
 * Express middleware. Dependencies are injected so it can be tested without a network.
 * `getSecret` is read per request so a config change needs no code change.
 */
export function createApiAuth({ getSecret, getSessionFromCookieHeader, fetchSession, evaluateAccess }) {
  return async function apiAuth(req, res, next) {
    if (req.method === 'OPTIONS' || isOpenApiPath(req.path)) return next();
    if (bearerMatches(req.headers.authorization, getSecret())) return next();

    const token = getSessionFromCookieHeader(req.headers.cookie);
    if (token) {
      try {
        const payload = await fetchSession(token);
        if (evaluateAccess(payload).allowed) return next();
      } catch (error) {
        console.error('[API AUTH] Session check failed:', error?.message || error);
        return res.status(502).json({ error: 'Auth provider unavailable' });
      }
    }
    return res.status(401).json({ error: 'Unauthorized' });
  };
}
