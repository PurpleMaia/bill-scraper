import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pingHeartbeat } from '../services/monitoring/heartbeat.js';

const quiet = { log: () => {}, warn: () => {} };
const URL_ = 'https://uptime.betterstack.com/api/v1/heartbeat/abc123';

function recorder(response = { ok: true, status: 200 }) {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (response instanceof Error) throw response;
    return response;
  };
  return { calls, fetch };
}

test('success pings the heartbeat URL as-is', async () => {
  const r = recorder();
  assert.equal(await pingHeartbeat('success', { url: URL_, fetch: r.fetch, log: quiet }), true);
  assert.equal(r.calls[0].url, URL_);
});

test('fail pings <url>/fail (trailing slash tolerated)', async () => {
  const r = recorder();
  await pingHeartbeat('fail', { url: `${URL_}/`, fetch: r.fetch, log: quiet });
  assert.equal(r.calls[0].url, `${URL_}/fail`);
});

test('no URL configured: does nothing', async () => {
  const r = recorder();
  assert.equal(await pingHeartbeat('success', { url: '', fetch: r.fetch, log: quiet }), false);
  assert.equal(r.calls.length, 0);
});

test('network errors and non-2xx never throw', async () => {
  assert.equal(await pingHeartbeat('success', { url: URL_, fetch: recorder(new Error('ECONNRESET')).fetch, log: quiet }), false);
  assert.equal(await pingHeartbeat('success', { url: URL_, fetch: recorder({ ok: false, status: 404 }).fetch, log: quiet }), false);
});
