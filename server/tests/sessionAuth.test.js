import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCookieHeader,
  getSessionFromCookieHeader,
  buildSessionCookieAttributes,
  buildClearSessionCookie,
  extractSessionFromSetCookie,
  evaluateAccess,
  SESSION_COOKIE,
} from '../services/auth/sessionAuth.js';

test('parseCookieHeader parses multiple cookies', () => {
  const c = parseCookieHeader('session=abc123; theme=dark; foo=bar');
  assert.equal(c.session, 'abc123');
  assert.equal(c.theme, 'dark');
  assert.equal(c.foo, 'bar');
});

test('parseCookieHeader returns {} for missing/empty header', () => {
  assert.deepEqual(parseCookieHeader(undefined), {});
  assert.deepEqual(parseCookieHeader(''), {});
  assert.deepEqual(parseCookieHeader(null), {});
});

test('parseCookieHeader URI-decodes values and strips quotes', () => {
  const c = parseCookieHeader('session=%7Babc%7D; q="quoted"');
  assert.equal(c.session, '{abc}');
  assert.equal(c.q, 'quoted');
});

test('getSessionFromCookieHeader returns the session value or null', () => {
  assert.equal(getSessionFromCookieHeader('x=1; session=tok; y=2'), 'tok');
  assert.equal(getSessionFromCookieHeader('x=1; y=2'), null);
  assert.equal(getSessionFromCookieHeader(undefined), null);
});

test('buildSessionCookieAttributes includes Secure+HttpOnly+SameSite by default', () => {
  const a = buildSessionCookieAttributes();
  assert.match(a, /Path=\//);
  assert.match(a, /HttpOnly/);
  assert.match(a, /SameSite=Lax/);
  assert.match(a, /Secure/);
});

test('buildSessionCookieAttributes omits Secure when secure=false (local dev)', () => {
  const a = buildSessionCookieAttributes({ secure: false });
  assert.doesNotMatch(a, /Secure/);
});

test('buildSessionCookieAttributes adds Max-Age when provided', () => {
  const a = buildSessionCookieAttributes({ maxAgeSeconds: 3600 });
  assert.match(a, /Max-Age=3600/);
});

test('buildClearSessionCookie expires the cookie', () => {
  const c = buildClearSessionCookie();
  assert.match(c, new RegExp(`^${SESSION_COOKIE}=;`));
  assert.match(c, /Max-Age=0/);
});

test('extractSessionFromSetCookie finds the session cookie among many', () => {
  const lines = [
    'other=zzz; Path=/; HttpOnly',
    'session=tok987; Path=/; HttpOnly; Secure; SameSite=Lax',
  ];
  assert.equal(extractSessionFromSetCookie(lines), 'tok987');
});

test('extractSessionFromSetCookie accepts a single string and returns null when absent', () => {
  assert.equal(extractSessionFromSetCookie('session=solo; Path=/'), 'solo');
  assert.equal(extractSessionFromSetCookie(['nope=1; Path=/']), null);
  assert.equal(extractSessionFromSetCookie(null), null);
});

test('evaluateAccess allows a purplemaia.org user', () => {
  const r = evaluateAccess({ user: { email: 'jaden@purplemaia.org' }, memberships: [] });
  assert.equal(r.allowed, true);
  assert.equal(r.user.email, 'jaden@purplemaia.org');
});

test('evaluateAccess is case-insensitive on domain', () => {
  const r = evaluateAccess({ user: { email: 'Jaden@PurpleMaia.ORG' } });
  assert.equal(r.allowed, true);
});

test('evaluateAccess rejects a null user as not_authenticated', () => {
  const r = evaluateAccess({ user: null, memberships: [] });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'not_authenticated');
});

test('evaluateAccess rejects a disallowed domain but still returns the user', () => {
  const r = evaluateAccess({ user: { email: 'someone@gmail.com' } });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'domain_not_allowed');
  assert.equal(r.user.email, 'someone@gmail.com');
});

test('evaluateAccess rejects a user with no email', () => {
  const r = evaluateAccess({ user: { id: 5 } });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'no_email');
});

test('evaluateAccess handles a malformed payload safely', () => {
  assert.equal(evaluateAccess(null).allowed, false);
  assert.equal(evaluateAccess(undefined).allowed, false);
  assert.equal(evaluateAccess('garbage').allowed, false);
});
