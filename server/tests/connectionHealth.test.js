import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTooManyClientsError, connectWithRetry } from '../../db/kysely/connection-health.js';

const tooMany = () => Object.assign(new Error('sorry, too many clients already'), { code: '53300' });
const noop = () => {};

test('isTooManyClientsError recognizes SQLSTATE and message', () => {
  assert.equal(isTooManyClientsError(tooMany()), true);
  assert.equal(isTooManyClientsError({ code: '57P03' }), true);
  assert.equal(isTooManyClientsError(new Error('FATAL: sorry, too many clients already')), true);
  assert.equal(isTooManyClientsError(new Error('password authentication failed')), false);
  assert.equal(isTooManyClientsError(null), false);
});

test('connectWithRetry retries too-many-clients with backoff, then succeeds', async () => {
  const delays = [];
  let calls = 0;
  const client = await connectWithRetry(async () => {
    if (++calls < 3) throw tooMany();
    return 'client';
  }, { wait: async (ms) => { delays.push(ms); }, log: noop });
  assert.equal(client, 'client');
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test('connectWithRetry gives up after the retry budget', async () => {
  let calls = 0;
  await assert.rejects(
    connectWithRetry(async () => { calls++; throw tooMany(); }, { retries: 2, wait: async () => {}, log: noop }),
    /too many clients/,
  );
  assert.equal(calls, 3);
});

test('connectWithRetry does not retry unrelated errors', async () => {
  let calls = 0;
  await assert.rejects(
    connectWithRetry(async () => { calls++; throw new Error('ECONNREFUSED'); }, { wait: async () => {}, log: noop }),
    /ECONNREFUSED/,
  );
  assert.equal(calls, 1);
});

test('connectWithRetry caps the backoff delay', async () => {
  const delays = [];
  await assert.rejects(connectWithRetry(async () => { throw tooMany(); }, {
    retries: 4, baseDelayMs: 10, maxDelayMs: 25, wait: async (ms) => { delays.push(ms); }, log: noop,
  }));
  assert.deepEqual(delays, [10, 20, 25, 25]);
});
