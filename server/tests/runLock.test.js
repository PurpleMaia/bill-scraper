import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRunLock } from '../../db/kysely/run-lock.js';

const noop = () => {};

// Fake Postgres: advisory locks are per-key, held by one session, released on
// unlock or when the session ends — the same semantics as pg_try_advisory_lock.
function fakeServer() {
  const held = new Map(); // key -> session id
  let nextId = 1;
  const server = {
    held,
    sessions: [],
    connect: async () => {
      const id = nextId++;
      const session = {
        id,
        queries: [],
        ended: false,
        on: noop,
        query: async (text, params = []) => {
          session.queries.push(text);
          const key = params[0];
          if (/pg_try_advisory_lock/.test(text)) {
            if (held.has(key)) return { rows: [{ locked: false }] };
            held.set(key, id);
            return { rows: [{ locked: true }] };
          }
          if (/pg_advisory_unlock/.test(text)) {
            if (held.get(key) === id) held.delete(key);
            return { rows: [{ unlocked: true }] };
          }
          return { rows: [{ ok: 1 }] };
        },
        end: async () => {
          session.ended = true;
          for (const [k, owner] of held) if (owner === id) held.delete(k);
        },
      };
      server.sessions.push(session);
      return session;
    },
  };
  return server;
}

test('withRunLock runs the job and releases the lock afterwards', async () => {
  const server = fakeServer();
  const out = await withRunLock('daily-scrape', async () => 'done', { connect: server.connect, log: noop });
  assert.deepEqual(out, { acquired: true, result: 'done' });
  assert.equal(server.held.size, 0, 'lock released');
  assert.equal(server.sessions[0].ended, true, 'dedicated session closed');
});

test('a second run is skipped while the first holds the lock', async () => {
  const server = fakeServer();
  let secondRan = false;
  let inner;
  const outer = await withRunLock('daily-scrape', async () => {
    inner = await withRunLock('daily-scrape', async () => { secondRan = true; }, { connect: server.connect, log: noop });
    return 'first';
  }, { connect: server.connect, log: noop });
  assert.deepEqual(inner, { acquired: false });
  assert.equal(secondRan, false);
  assert.deepEqual(outer, { acquired: true, result: 'first' });
  assert.equal(server.sessions[1].ended, true, 'losing run closes its session too');
});

test('different lock names do not block each other', async () => {
  const server = fakeServer();
  let inner;
  await withRunLock('a', async () => {
    inner = await withRunLock('b', async () => 'b-ran', { connect: server.connect, log: noop });
  }, { connect: server.connect, log: noop });
  assert.deepEqual(inner, { acquired: true, result: 'b-ran' });
});

test('the lock is released even when the job throws', async () => {
  const server = fakeServer();
  await assert.rejects(
    withRunLock('daily-scrape', async () => { throw new Error('boom'); }, { connect: server.connect, log: noop }),
    /boom/,
  );
  assert.equal(server.held.size, 0);
  const again = await withRunLock('daily-scrape', async () => 'ok', { connect: server.connect, log: noop });
  assert.equal(again.acquired, true, 'next run can take the lock');
});

test('heartbeat keeps the lock session active during a long job', async () => {
  const server = fakeServer();
  await withRunLock('daily-scrape', () => new Promise((r) => setTimeout(r, 60)), {
    connect: server.connect, log: noop, heartbeatMs: 10,
  });
  const beats = server.sessions[0].queries.filter((q) => /SELECT 1/.test(q)).length;
  assert.ok(beats >= 2, `expected heartbeats, got ${beats}`);
});
