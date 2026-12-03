import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { billTrackerApiBase, fetchSession, loginWithCredentials } from '../services/auth/authBroker.js';

const realFetch = globalThis.fetch;
const realApiUrl = process.env.BILL_TRACKER_API_URL;

function mockFetch(handler) {
  globalThis.fetch = async (url, opts) => handler(String(url), opts || {});
}

const realAppUrl = process.env.APP_URL;

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realApiUrl === undefined) delete process.env.BILL_TRACKER_API_URL;
  else process.env.BILL_TRACKER_API_URL = realApiUrl;
  if (realAppUrl === undefined) delete process.env.APP_URL;
  else process.env.APP_URL = realAppUrl;
});

test('billTrackerApiBase derives APP_URL + /api', () => {
  delete process.env.BILL_TRACKER_API_URL;
  process.env.APP_URL = 'https://tracker.example.org';
  assert.equal(billTrackerApiBase(), 'https://tracker.example.org/api');
  process.env.APP_URL = 'https://tracker.example.org//';
  assert.equal(billTrackerApiBase(), 'https://tracker.example.org/api', 'no double slash');
});

test('BILL_TRACKER_API_URL overrides APP_URL and strips trailing slashes', () => {
  process.env.APP_URL = 'https://tracker.example.org';
  process.env.BILL_TRACKER_API_URL = 'https://elsewhere.example.org/api/';
  assert.equal(billTrackerApiBase(), 'https://elsewhere.example.org/api');
});

test('billTrackerApiBase falls back to the dev tracker when both are unset or blank', () => {
  delete process.env.BILL_TRACKER_API_URL;
  delete process.env.APP_URL;
  assert.equal(billTrackerApiBase(), 'https://dev-bill-tracker.purplemaia.org/api');
  process.env.BILL_TRACKER_API_URL = '  ';
  process.env.APP_URL = ' ';
  assert.equal(billTrackerApiBase(), 'https://dev-bill-tracker.purplemaia.org/api');
});

test('loginWithCredentials posts to the configured sign-in URL', async () => {
  process.env.BILL_TRACKER_API_URL = 'https://tracker.example.org/api';
  let calledUrl = null;
  mockFetch((url) => {
    calledUrl = url;
    return jsonResponse(200, { ok: true }, ['session=newtok; Path=/; HttpOnly; Secure']);
  });
  await loginWithCredentials('a@purplemaia.org', 'pw');
  assert.equal(calledUrl, 'https://tracker.example.org/api/auth/login');
});

function jsonResponse(status, body, setCookie) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: {
      get: (k) => (k.toLowerCase() === 'set-cookie' ? (setCookie ? setCookie.join(', ') : null) : null),
      getSetCookie: () => setCookie || [],
    },
  };
}

test('fetchSession forwards the session cookie and returns the payload', async () => {
  let sentCookie = null;
  mockFetch((url, opts) => {
    assert.match(url, /\/auth\/session$/);
    sentCookie = opts.headers?.Cookie;
    return jsonResponse(200, { user: { email: 'a@purplemaia.org' }, memberships: [] });
  });

  const payload = await fetchSession('tok123');
  assert.equal(sentCookie, 'session=tok123');
  assert.equal(payload.user.email, 'a@purplemaia.org');
});

test('fetchSession treats an upstream non-2xx (bad/expired cookie) as logged out', async () => {
  mockFetch(() => jsonResponse(500, { error: 'Internal server error' }));
  const payload = await fetchSession('garbage-token');
  assert.equal(payload.user, null);
});

test('fetchSession propagates a thrown network error (provider unreachable)', async () => {
  mockFetch(() => { throw new Error('ECONNREFUSED'); });
  await assert.rejects(() => fetchSession('tok'), /ECONNREFUSED/);
});

test('loginWithCredentials forwards the identifier as authString (not email)', async () => {
  let sentBody = null;
  mockFetch((url, opts) => {
    assert.match(url, /\/auth\/login$/);
    assert.equal(opts.method, 'POST');
    sentBody = JSON.parse(opts.body);
    return jsonResponse(200, { ok: true }, ['session=newtok; Path=/; HttpOnly; Secure']);
  });

  const r = await loginWithCredentials('a@purplemaia.org', 'pw');
  assert.equal(sentBody.authString, 'a@purplemaia.org');
  assert.equal(sentBody.password, 'pw');
  assert.equal(sentBody.email, undefined);
  assert.equal(r.ok, true);
  assert.equal(r.sessionToken, 'newtok');
});

test('loginWithCredentials relays 429 rate limiting', async () => {
  mockFetch(() => jsonResponse(429, { error: 'Too many login attempts.' }));
  const r = await loginWithCredentials('a@purplemaia.org', 'pw');
  assert.equal(r.ok, false);
  assert.equal(r.status, 429);
  assert.match(r.body.error, /Too many/);
});

test('loginWithCredentials relays 401 bad credentials', async () => {
  mockFetch(() => jsonResponse(401, { error: 'Invalid' }));
  const r = await loginWithCredentials('a@purplemaia.org', 'wrong');
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
});

test('loginWithCredentials fails safe when success has no session cookie', async () => {
  mockFetch(() => jsonResponse(200, { ok: true }, []));
  const r = await loginWithCredentials('a@purplemaia.org', 'pw');
  assert.equal(r.ok, false);
  assert.equal(r.status, 502);
});
