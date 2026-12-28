// The live queue view (apps/poster-agent/queue-watch.mjs) and claimNext reading it.
//
// What is policy here:
//   - with the view up, claimNext reads NO queued jobs from the database;
//   - a candidate the view shows locked is skipped WITHOUT a transaction;
//   - the transaction still decides (a stale view never double-claims);
//   - until the view is ready, claimNext reads the queue the old way;
//   - a view that disagrees with the server's count restarts its listeners.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createQueueWatch } from '../../apps/poster-agent/queue-watch.mjs';
import { createStore } from '../../apps/poster-agent/agent-core.mjs';

// ---- a tiny in-memory Firestore: just what these two modules touch ----
function fakeDb(initial) {
  const docs = new Map(Object.entries(initial)); // id -> data
  const listeners = new Set();
  const stats = { queryGets: 0, txGets: 0, transactions: 0, counts: 0, subscribes: 0 };
  const refOf = (id) => ({
    id,
    get: async () => snapOf(id),
    update: async (u) => write(id, { ...docs.get(id), ...u }),
  });
  const snapOf = (id) => ({ id, ref: refOf(id), exists: docs.has(id), data: () => docs.get(id) });
  const query = (status) => ({
    status,
    limit: () => query(status),
    get: async () => {
      stats.queryGets += 1;
      const list = [...docs.keys()].filter((id) => docs.get(id).status === status).map(snapOf);
      return { empty: !list.length, docs: list, size: list.length };
    },
    count: () => ({
      get: async () => {
        stats.counts += 1;
        return { data: () => ({ count: [...docs.values()].filter((d) => d.status === status).length }) };
      },
    }),
    onSnapshot(next) {
      stats.subscribes += 1;
      const l = { status, next, seen: new Set() };
      listeners.add(l);
      deliver(l);
      return () => listeners.delete(l);
    },
  });
  function deliver(l) {
    const now = new Set([...docs.keys()].filter((id) => docs.get(id).status === l.status));
    const changes = [];
    for (const id of now) changes.push({ type: l.seen.has(id) ? 'modified' : 'added', doc: snapOf(id) });
    for (const id of l.seen) if (!now.has(id)) changes.push({ type: 'removed', doc: { id } });
    l.seen = now;
    if (changes.length || !l.started) l.next({ docChanges: () => changes });
    l.started = true;
  }
  function write(id, data) {
    docs.set(id, data);
    if (!db.silent) for (const l of listeners) deliver(l);
  }
  const db = {
    silent: false,
    stats,
    docs,
    write,
    collection: (name) => {
      assert.equal(name, 'jobs');
      return { where: (_f, _op, status) => query(status), doc: refOf };
    },
    runTransaction: async (fn) => {
      stats.transactions += 1;
      const pending = [];
      const tx = {
        get: async (x) => {
          stats.txGets += 1;
          if (x.status) {
            const list = [...docs.keys()].filter((id) => docs.get(id).status === x.status).map(snapOf);
            return { docs: list };
          }
          return snapOf(x.id);
        },
        update: (ref, u) => pending.push([ref.id, u]),
      };
      const out = await fn(tx);
      for (const [id, u] of pending) write(id, { ...docs.get(id), ...u });
      return out;
    },
  };
  return db;
}

const FV = { serverTimestamp: () => Date.now(), delete: () => undefined };
const NOW = Date.now();
const windows = { heartbeatStaleMs: 180_000, legacyStaleMs: 600_000 };
const keysFor = (j) => [`account:${j.accountId}`];
const claimArgs = (view) => ({ agentId: 'test', keysFor, nowMs: NOW, ...windows, view });

test('with the view up, claimNext reads no queued jobs and claims the due one', async () => {
  const db = fakeDb({
    a: { status: 'queued', accountId: 'A', kind: 'warmup', notBeforeMs: NOW - 1000 },
    b: { status: 'queued', accountId: 'B', kind: 'warmup', notBeforeMs: NOW + 3_600_000 },
  });
  const view = createQueueWatch({ db });
  view.start();
  assert.equal(view.ready, true);
  const store = createStore({ db, FieldValue: FV, Timestamp: {} });
  const before = db.stats.queryGets;
  const r = await store.claimNext(claimArgs(view));
  assert.equal(r.ref.id, 'a');
  assert.equal(db.stats.queryGets, before, 'no direct queue read');
  assert.equal(db.docs.get('a').status, 'posting');
  // the listener saw the change
  assert.deepEqual(view.queuedDocs().map((d) => d.id), ['b']);
  assert.deepEqual(view.postingDocs().map((d) => d.id), ['a']);
  view.stop();
});

test('a candidate the view shows locked is skipped without a transaction', async () => {
  const db = fakeDb({
    run: { status: 'posting', accountId: 'A', lockKeys: ['account:A'], heartbeatAt: NOW - 1000 },
    a1: { status: 'queued', accountId: 'A', kind: 'warmup', notBeforeMs: NOW - 5000 },
    a2: { status: 'queued', accountId: 'A', kind: 'warmup', notBeforeMs: NOW - 4000 },
  });
  const view = createQueueWatch({ db });
  view.start();
  const store = createStore({ db, FieldValue: FV, Timestamp: {} });
  const r = await store.claimNext(claimArgs(view));
  assert.equal(r.ref, null);
  assert.equal(r.blocked, 2);
  assert.equal(db.stats.transactions, 0, 'no transaction for a hopeless candidate');
  view.stop();
});

test('a stale view never double-claims: the transaction re-checks', async () => {
  const db = fakeDb({ a: { status: 'queued', accountId: 'A', kind: 'warmup', notBeforeMs: NOW - 1000 } });
  const view = createQueueWatch({ db });
  view.start();
  // someone else claims it, and the listener has not caught up
  db.silent = true;
  db.write('a', { ...db.docs.get('a'), status: 'posting', claimedBy: 'other', heartbeatAt: NOW });
  db.silent = false;
  const store = createStore({ db, FieldValue: FV, Timestamp: {} });
  const r = await store.claimNext(claimArgs(view));
  assert.equal(r.ref, null);
  assert.equal(db.docs.get('a').claimedBy, 'other');
  view.stop();
});

test('until the view is ready, claimNext reads the queue the old way', async () => {
  const db = fakeDb({ a: { status: 'queued', accountId: 'A', kind: 'warmup', notBeforeMs: NOW - 1000 } });
  const store = createStore({ db, FieldValue: FV, Timestamp: {} });
  const view = createQueueWatch({ db }); // never started
  const r = await store.claimNext(claimArgs(view));
  assert.equal(r.ref.id, 'a');
  assert.equal(db.stats.queryGets, 1);
});

test('a view that disagrees with the server count starts its listeners again', async () => {
  const db = fakeDb({ a: { status: 'queued', accountId: 'A', kind: 'warmup', notBeforeMs: NOW + 9e6 } });
  const lines = [];
  const view = createQueueWatch({ db, log: (m) => lines.push(m) });
  view.start();
  const subs = db.stats.subscribes;
  db.silent = true; // a listener that stopped delivering without an error
  db.write('b', { status: 'queued', accountId: 'B', kind: 'warmup', notBeforeMs: NOW + 9e6 });
  db.silent = false;
  await view._check();
  assert.equal(db.stats.counts, 1);
  assert.ok(db.stats.subscribes > subs, 'listeners restarted');
  assert.equal(view.queuedDocs().length, 2);
  assert.match(lines.join('\n'), /1 in view but 2 queued/);
  // in step: no restart
  const again = db.stats.subscribes;
  await view._check();
  assert.equal(db.stats.subscribes, again);
  view.stop();
});
