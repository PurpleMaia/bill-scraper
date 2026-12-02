// Pure helpers for the UI-gate auth broker. No network, no Express — unit-testable.
//
// This app (the bill-scraper dashboard) does not own user accounts. It brokers auth
// against the sibling dev-bill-tracker app, which shares the same database. The browser
// never talks to dev-bill-tracker directly: dev-bill-tracker's /api/auth/* endpoints send
// no CORS headers and its `session` cookie is host-only, so a cross-subdomain browser call
// can neither read the response nor carry the cookie. Instead this app's Express backend
// calls dev-bill-tracker server-to-server (CORS does not apply to server-to-server calls)
// and re-issues the session as its OWN same-origin cookie. These helpers hold the pieces of
// that broker that are pure logic.

// Name of the session cookie, shared by dev-bill-tracker and the cookie we re-issue here.
export const SESSION_COOKIE = 'session';

// Only these email domains may pass the gate (access rule: restrict by email domain).
export const ALLOWED_EMAIL_DOMAINS = ['purplemaia.org'];

/**
 * Parse a raw HTTP Cookie header into a { name: value } map.
 * Returns {} for a missing/empty header. Values are URI-decoded best-effort.
 */
export function parseCookieHeader(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    let value = part.slice(eq + 1).trim();
    // Strip surrounding quotes if present.
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // leave raw value if it isn't valid percent-encoding
    }
    out[name] = value;
  }
  return out;
}

/**
 * Pull the session cookie value out of a raw Cookie header. Returns null if absent.
 */
export function getSessionFromCookieHeader(header) {
  const cookies = parseCookieHeader(header);
  return cookies[SESSION_COOKIE] ?? null;
}

/**
 * Given the raw value of a dev-bill-tracker `session` cookie, build the attributes for
 * the Set-Cookie we issue on OUR domain. `secure` is driven by the deploy (true in prod).
 * `maxAgeSeconds` null => session cookie (no Max-Age). Returns the attribute string that
 * follows "session=<value>".
 */
export function buildSessionCookieAttributes({ secure = true, maxAgeSeconds = null } = {}) {
  const attrs = ['Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (secure) attrs.push('Secure');
  if (maxAgeSeconds != null) attrs.push(`Max-Age=${maxAgeSeconds}`);
  return attrs.join('; ');
}

/**
 * Build the Set-Cookie header value that clears our session cookie (logout).
 */
export function buildClearSessionCookie({ secure = true } = {}) {
  const attrs = ['Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) attrs.push('Secure');
  return `${SESSION_COOKIE}=; ${attrs.join('; ')}`;
}

/**
 * Extract the `session` cookie value from an array of upstream Set-Cookie header lines
 * (as returned by dev-bill-tracker's login). Returns null if none present.
 * Each line looks like: "session=abc123; Path=/; HttpOnly; Secure; SameSite=Lax".
 */
export function extractSessionFromSetCookie(setCookieLines) {
  if (!setCookieLines) return null;
  const lines = Array.isArray(setCookieLines) ? setCookieLines : [setCookieLines];
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    const semi = line.indexOf(';');
    const pair = semi === -1 ? line : line.slice(0, semi);
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    if (name === SESSION_COOKIE) {
      return pair.slice(eq + 1).trim();
    }
  }
  return null;
}

/**
 * Decide whether a dev-bill-tracker /auth/session payload represents an allowed user.
 * Payload shape: { user: null | { email, ... }, memberships: [...] }.
 * Rule: user must be present AND their email domain must be in ALLOWED_EMAIL_DOMAINS.
 * Returns { allowed: boolean, reason?: string, user?: object }.
 */
export function evaluateAccess(payload, allowedDomains = ALLOWED_EMAIL_DOMAINS) {
  const user = payload && typeof payload === 'object' ? payload.user : null;
  if (!user) return { allowed: false, reason: 'not_authenticated' };

  const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
  const at = email.lastIndexOf('@');
  const domain = at === -1 ? '' : email.slice(at + 1);
  if (!domain) return { allowed: false, reason: 'no_email' };

  const ok = allowedDomains.some((d) => domain === d.toLowerCase());
  if (!ok) return { allowed: false, reason: 'domain_not_allowed', user };

  return { allowed: true, user };
}
