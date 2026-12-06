import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startPersonalHttp } from '../dist/src/server.js';
import { runDueWatch, WatchStore } from '../dist/src/events.js';
import { httpHeaders, rpc } from './mcp-fixture.mjs';

const token = 'fixture-events-http-token';
const extension = 'io.modelcontextprotocol/events';

async function request(service, method, params, headerOverrides = {}) {
  const body = rpc(1, method, params);
  const response = await fetch(service.url, {
    method: 'POST',
    headers: { ...httpHeaders(body), Authorization: 'Bearer ' + token, ...headerOverrides },
    body: JSON.stringify(body),
  });
  return { status: response.status, ...(await response.json()) };
}

test('opted-in personal HTTP announces Events and exposes a pollable evidence type', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-events-fixture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const listener = await startPersonalHttp({ token, port: 0, eventsDatabase: path.join(directory, 'watch.sqlite') });
  t.after(() => listener.close());
  const discover = await request(listener, 'server/discover');
  assert.deepEqual(discover.result?.capabilities?.extensions?.[extension], {});
  const listed = await request(listener, 'events/list');
  assert.equal(listed.result?.resultType, 'complete');
  assert.equal(listed.result.events[0].name, 'x_search.evidence_found');
  assert.deepEqual(listed.result.events[0].delivery, ['poll']);
});

test('a listener without Events does not expose the extension or its methods', async t => {
  const listener = await startPersonalHttp({ token, port: 0 });
  t.after(() => listener.close());
  const discover = await request(listener, 'server/discover');
  assert.equal(discover.result?.capabilities?.extensions?.[extension], undefined);
  const listed = await request(listener, 'events/list');
  assert.equal(listed.error?.code, -32601);
});

test('poll replays durable evidence, pages, enforces scoped cursors and reports gaps', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-events-replay-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'watch.sqlite');
  let store = new WatchStore(file);
  const now = Date.now();
  const watch = store.add('fixture topic', 5, 2, now - 600_000);
  const other = store.add('unrelated fixture', 5, 1, now);
  const params = { name: 'x_search.evidence_found', arguments: { watch_id: watch.id } };
  const { cursor } = store.poll(watch.id, null, 1, undefined, now);

  const post = id => ({ kind: 'x_post', post_id: id, url: 'https://x.com/example/status/' + id });
  store.finish(store.claim(now - 300_000), 'complete', [post('123')], now - 300_000);
  store.finish(store.claim(now), 'complete', [post('123'), post('456')], now);
  store.close();

  const restarted = await startPersonalHttp({ token, port: 0, eventsDatabase: file });
  t.after(() => restarted.close());
  const start = await request(restarted, 'events/poll', params);
  assert.equal(typeof start.result?.cursor, 'string');
  assert.deepEqual(start.result.events, []);
  assert.equal(start.result.truncated, false);
  const first = await request(restarted, 'events/poll', { ...params, cursor, maxEvents: 1 });
  assert.deepEqual(first.result?.events.map(event => event.eventId), ['123']);
  assert.equal(first.result.hasMore, true);
  const next = await request(restarted, 'events/poll', { ...params, cursor: first.result.cursor });
  assert.deepEqual(next.result?.events, [{
    eventId: '456', name: 'x_search.evidence_found', timestamp: new Date(now).toISOString(),
    data: { watch_id: watch.id, post_id: '456', url: 'https://x.com/example/status/456' },
  }]);
  assert.equal(next.result.hasMore, false);
  const advanced = await request(restarted, 'events/poll', { ...params, cursor, maxAgeMs: 10_000 });
  assert.deepEqual(advanced.result?.events.map(event => event.eventId), ['456']);
  assert.equal(advanced.result.truncated, true);
  assert.equal((await request(restarted, 'events/poll', { ...params, cursor, arguments: { watch_id: other.id } })).error?.code, -32602);
  assert.equal((await request(restarted, 'events/poll', params, { 'mcp-name': 'wrong' })).status, 400);
  assert.equal((await request(restarted, 'events/poll', params, { 'mcp-name': '' })).error?.code, -32020);
  assert.equal((await request(restarted, 'events/poll', params, { Authorization: 'Bearer wrong' })).status, 401);

  store = new WatchStore(file);
  store.remove(watch.id);
  store.close();
  assert.equal((await request(restarted, 'events/poll', { ...params, cursor })).error?.code, -32602);
});

test('a watch consumes its explicit run budget and stores each post only once', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-events-budget-'));
  const store = new WatchStore(path.join(directory, 'watch.sqlite'));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const now = Date.now();
  const watch = store.add('watch fixture', 5, 2, now);
  const { cursor } = store.poll(watch.id, null, 20, undefined, now);
  let calls = 0;
  const search = async ({ query }) => {
    assert.equal(query, 'watch fixture');
    calls++;
    return { status: 'complete', search_execution: 'observed', sources: [
      { kind: 'web', url: 'https://example.com/' },
      { kind: 'x_post', post_id: '123', url: 'https://x.com/example/status/123' },
    ] };
  };
  await runDueWatch(store, { now, search });
  await runDueWatch(store, { now: now + 300_000, search });
  await runDueWatch(store, { now: now + 600_000, search });
  await runDueWatch(store, { now: now + 900_000, search });
  assert.equal(calls, 2);
  assert.equal(store.list(now)[0].runs_left, 0);
  assert.deepEqual(store.poll(watch.id, cursor, 20, undefined, now + 900_000).rows.map(row => row.post_id), ['123']);
});

test('cancelling the final watch attempt preserves the budget and records interruption', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-events-interrupted-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'watch.sqlite');
  const store = new WatchStore(file);
  const watch = store.add('interrupted watch', 5, 1);
  const controller = new AbortController();
  try {
    await runDueWatch(store, { now: watch.next_run_at, signal: controller.signal, search: async () => {
      controller.abort();
      throw new Error('Fixture interrupted the search');
    } });
  } finally { store.close(); }
  const reopened = new WatchStore(file);
  t.after(() => reopened.close());
  const [saved] = reopened.list(watch.next_run_at);
  assert.equal(saved.runs_left, 0);
  assert.equal(saved.last_status, 'interrupted');
});

test('an expired claim is reconciled after a crash without restoring its spent budget', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-events-crash-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'watch.sqlite');
  const store = new WatchStore(file);
  const watch = store.add('crashed watch', 5, 1);
  try { assert.equal(store.claim(watch.next_run_at)?.id, watch.id); }
  finally { store.close(); }
  const reopened = new WatchStore(file);
  t.after(() => reopened.close());
  assert.equal(reopened.list(watch.next_run_at + 1)[0].last_status, 'running');
  const [saved] = reopened.list(watch.next_run_at + 660_000);
  assert.equal(saved.runs_left, 0);
  assert.equal(saved.last_status, 'interrupted');
});

test('unknown search execution does not publish a watch event', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-events-unknown-'));
  const store = new WatchStore(path.join(directory, 'watch.sqlite'));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const watch = store.add('unknown execution', 5, 1);
  const now = watch.next_run_at;
  const { cursor } = store.poll(watch.id, null, 20, undefined, now);
  await runDueWatch(store, { now, search: async () => ({
    status: 'unverified', search_execution: 'unknown',
    sources: [{ kind: 'x_post', post_id: '123', url: 'https://x.com/example/status/123' }],
  }) });
  assert.deepEqual(store.poll(watch.id, cursor, 20, undefined, now).rows, []);
});

test('concurrent schedulers skip active claims and ignore an expired attempt that finishes late', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-events-overlap-'));
  const file = path.join(directory, 'watch.sqlite');
  const first = new WatchStore(file);
  const second = new WatchStore(file);
  t.after(async () => { first.close(); second.close(); await rm(directory, { recursive: true, force: true }); });
  const watch = first.add('overlap', 5, 2);
  const now = watch.next_run_at;
  const { cursor } = first.poll(watch.id, null, 20, undefined, now);
  const old = first.claim(now);
  assert.equal(second.claim(now + 300_000), undefined);
  const later = second.claim(now + 660_000);
  first.finish(old, 'complete', [{ kind: 'x_post', post_id: '123', url: 'https://x.com/example/status/123' }], now + 660_000);
  assert.equal(first.list(now + 660_000)[0].last_status, 'running');
  second.finish(later, 'complete', [{ kind: 'x_post', post_id: '456', url: 'https://x.com/example/status/456' }], now + 660_000);
  assert.deepEqual(first.poll(watch.id, cursor, 20, undefined, now + 660_000).rows.map(post => post.post_id), ['456']);
});

test('upgrades an existing watch database without deleting its evidence or restoring budget', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-events-migrate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'watch.sqlite');
  await writeFile(file, '', { mode: 0o600 });
  const now = Date.now();
  const old = new DatabaseSync(file);
  try {
    old.exec(`CREATE TABLE watches (
      id TEXT PRIMARY KEY, query TEXT NOT NULL, interval_ms INTEGER NOT NULL,
      runs_left INTEGER NOT NULL, next_run_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      last_status TEXT, cursor_key TEXT NOT NULL
    ) STRICT;`);
    old.prepare('INSERT INTO watches VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('prior-watch', 'retained query', 300_000, 0, now, now + 600_000, 'running', 'existing-cursor-key');
    old.exec(`CREATE TABLE evidence (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
      observed_at INTEGER NOT NULL, post_id TEXT NOT NULL, url TEXT NOT NULL, UNIQUE(watch_id, post_id)
    ) STRICT;`);
    old.prepare('INSERT INTO evidence (watch_id, observed_at, post_id, url) VALUES (?, ?, ?, ?)')
      .run('prior-watch', now, '123', 'https://x.com/example/status/123');
  } finally { old.close(); }
  const migrated = new WatchStore(file);
  t.after(() => migrated.close());
  const [saved] = migrated.list(now);
  assert.equal(saved.query, 'retained query');
  assert.equal(saved.runs_left, 0);
  assert.equal(saved.last_status, 'interrupted');
  assert.equal(migrated.poll(saved.id, null, 1, undefined, now).cursor.split('.')[0], '1');
});
