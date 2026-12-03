import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOpenApiPath, parseBearer, bearerMatches, createApiAuth } from '../services/auth/apiAuth.js';

test('isOpenApiPath allows only sign-in and cron-health', () => {
  for (const p of ['/auth/session', '/auth/login', '/auth/logout', '/cron-health']) assert.equal(isOpenApiPath(p), true, p);
  for (const p of ['/scrape-individual', '/scrape-bills', '/save-bills', '/all-bills-context', '/classifier-test/reset', '/authx', '/']) {
    assert.equal(isOpenApiPath(p), false, p);
  }
});

test('parseBearer', () => {
  assert.equal(parseBearer('Bearer abc'), 'abc');
  assert.equal(parseBearer('bearer  abc '), 'abc');
  assert.equal(parseBearer('Basic abc'), null);
  assert.equal(parseBearer('Bearer '), null);
  assert.equal(parseBearer(undefined), null);
});

test('bearerMatches: right secret only; never when no secret is configured', () => {
  assert.equal(bearerMatches('Bearer s3cret', 's3cret'), true);
  assert.equal(bearerMatches('Bearer wrong', 's3cret'), false);
  assert.equal(bearerMatches('Bearer s3cret-longer', 's3cret'), false);
  assert.equal(bearerMatches(undefined, 's3cret'), false);
  assert.equal(bearerMatches('Bearer ', ''), false);
  assert.equal(bearerMatches('Bearer undefined', undefined), false);
});

function run(mw, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(body) { resolve({ next: false, status: this.statusCode, body }); },
    };
    mw({ method: 'POST', path: '/scrape-individual', headers: {}, ...req }, res, () => resolve({ next: true }));
  });
}

const deps = (over = {}) => ({
  getSecret: () => 's3cret',
  getSessionFromCookieHeader: (h) => (h?.startsWith('session=') ? h.slice(8) : null),
  fetchSession: async (t) => (t === 'good' ? { user: { email: 'a@purplemaia.org' } } : t === 'outsider' ? { user: { email: 'a@gmail.com' } } : { user: null }),
  evaluateAccess: (p) => ({ allowed: !!p.user && p.user.email.endsWith('@purplemaia.org') }),
  ...over,
});

test('apiAuth: no credentials -> 401', async () => {
  const r = await run(createApiAuth(deps()), {});
  assert.equal(r.status, 401);
});

test('apiAuth: correct bearer -> next; wrong bearer -> 401', async () => {
  assert.equal((await run(createApiAuth(deps()), { headers: { authorization: 'Bearer s3cret' } })).next, true);
  assert.equal((await run(createApiAuth(deps()), { headers: { authorization: 'Bearer nope' } })).status, 401);
});

test('apiAuth: allowed dashboard session -> next; disallowed or invalid -> 401', async () => {
  assert.equal((await run(createApiAuth(deps()), { headers: { cookie: 'session=good' } })).next, true);
  assert.equal((await run(createApiAuth(deps()), { headers: { cookie: 'session=outsider' } })).status, 401);
  assert.equal((await run(createApiAuth(deps()), { headers: { cookie: 'session=expired' } })).status, 401);
});

test('apiAuth: secret unset -> bearer rejected, session still works', async () => {
  const mw = createApiAuth(deps({ getSecret: () => undefined }));
  assert.equal((await run(mw, { headers: { authorization: 'Bearer undefined' } })).status, 401);
  assert.equal((await run(mw, { headers: { cookie: 'session=good' } })).next, true);
});

test('apiAuth: auth provider down -> 502', async () => {
  const mw = createApiAuth(deps({ fetchSession: async () => { throw new Error('ECONNREFUSED'); } }));
  assert.equal((await run(mw, { headers: { cookie: 'session=good' } })).status, 502);
});

test('apiAuth: open paths and preflight pass without credentials', async () => {
  assert.equal((await run(createApiAuth(deps()), { method: 'GET', path: '/cron-health' })).next, true);
  assert.equal((await run(createApiAuth(deps()), { path: '/auth/login' })).next, true);
  assert.equal((await run(createApiAuth(deps()), { method: 'OPTIONS' })).next, true);
});
