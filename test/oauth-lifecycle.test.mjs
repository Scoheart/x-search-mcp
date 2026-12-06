import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chmod, mkdtemp, readdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { httpHeaders, rpc } from './mcp-fixture.mjs';
import test from 'node:test';
import lockfile from 'proper-lockfile';
import { EnvHttpProxyAgent, MockAgent } from 'undici';

for (const key of Object.keys(process.env)) if (key.startsWith('X_SEARCH_') || key.startsWith('XAI_')) delete process.env[key];
const app = await import('../dist/src/index.js');
const serviceToken = 'test-only-http-service-access-credential';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-oauth-lifecycle-'));
  const file = path.join(directory, 'auth.json');
  const initial = { version: 1, client_id: 'synthetic-test-client', token_endpoint: 'https://auth.x.ai/oauth2/token',
    tokens: { access_token: 'synthetic-expired-access', refresh_token: 'synthetic-refresh' }, expires_at: Date.now() - 1000 };
  await writeFile(file, JSON.stringify(initial), { mode: 0o600 });
  Object.assign(process.env, { X_SEARCH_AUTH_MODE: 'oauth', X_SEARCH_AUTH_FILE: file, X_SEARCH_LOG: 'off' });
  const agent = new MockAgent();
  agent.disableNetConnect();
  const dispatch = EnvHttpProxyAgent.prototype.dispatch;
  EnvHttpProxyAgent.prototype.dispatch = function (options, handler) { return agent.dispatch(options, handler); };
  const originalLock = lockfile.lock;
  const acquisition = deferred();
  let work = 0;
  lockfile.lock = async (...args) => {
    work++;
    acquisition.resolve();
    try {
      const release = await originalLock(...args);
      return async () => { try { await release(); } finally { work--; } };
    } catch (error) { work--; throw error; }
  };
  const held = [];
  const gates = [];
  let service;
  const waitForIdle = async () => {
    for (let attempt = 0; work && attempt < 150; attempt++) await delay(10);
    assert.equal(work, 0, 'OAuth lock operations did not settle');
  };
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    for (const release of held) await release().catch(() => {});
    await service?.close();
    await waitForIdle();
    lockfile.lock = originalLock;
    EnvHttpProxyAgent.prototype.dispatch = dispatch;
    await agent.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    file, initial, acquisition, agent, gates, waitForIdle,
    async hold() {
      const release = await originalLock(file, { realpath: false, retries: 0 });
      let released = false;
      const once = async () => { if (!released) { released = true; await release(); } };
      held.push(once);
      return once;
    },
    async start() {
      service = await app.startHttp(app.createServer, { token: serviceToken, port: 0 });
      return service;
    },
  };
}

function query(service, signal) {
  const body = rpc(9, 'tools/call', {
    name: 'x_search', arguments: { query: 'synthetic lifecycle check' },
  });
  return fetch(service.url, { method: 'POST', signal, headers: {
    ...httpHeaders(body), authorization: `Bearer ${serviceToken}`,
  }, body: JSON.stringify(body) }).then(response => response.text()).catch(() => null);
}

test('real x_search shutdown cancels queued OAuth lock work before it can refresh later', async t => {
  const state = await fixture(t);
  const release = await state.hold();
  let refreshRequests = 0;
  state.agent.get('https://auth.x.ai').intercept({ method: 'POST', path: '/oauth2/token' }).reply(() => {
    refreshRequests++;
    return { statusCode: 200, data: { access_token: 'synthetic-rotated-access', refresh_token: 'synthetic-rotated-refresh', expires_in: 3600 } };
  });
  const service = await state.start();
  const pending = query(service);
  await state.acquisition.promise;
  await service.close();
  await release();
  await delay(550); // Beyond the lock policy's maximum retry delay: no late refresh may start.
  await state.waitForIdle();
  assert.equal(refreshRequests, 0, 'Cancelled x_search performed a later OAuth refresh');
  assert.deepEqual(JSON.parse(await readFile(state.file, 'utf8')), state.initial);
  await pending;
});

test('real x_search shutdown waits for an accepted token rotation to be saved atomically', async t => {
  const state = await fixture(t);
  const accepted = deferred(), reply = deferred();
  state.gates.push(reply);
  state.agent.get('https://auth.x.ai').intercept({ method: 'POST', path: '/oauth2/token' }).reply(async () => {
    accepted.resolve();
    await reply.promise;
    return { statusCode: 200, data: { access_token: 'synthetic-rotated-access', refresh_token: 'synthetic-rotated-refresh', expires_in: 3600 } };
  });
  const service = await state.start();
  const pending = query(service);
  await accepted.promise;
  let closed = false;
  const closing = service.close().then(() => { closed = true; });
  await setImmediate();
  assert.equal(closed, false, 'HTTP close resolved while OAuth rotation was still in flight');
  reply.resolve();
  await closing;
  const saved = JSON.parse(await readFile(state.file, 'utf8'));
  assert.equal(saved.tokens.refresh_token, 'synthetic-rotated-refresh');
  await state.waitForIdle();
  await pending;
});

test('OAuth rotation keeps a configured parent directory mode and a private credential file', {
  skip: process.platform === 'win32',
}, async t => {
  const state = await fixture(t);
  const directory = path.dirname(state.file);
  await chmod(directory, 0o755);
  state.agent.get('https://auth.x.ai').intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, {
    access_token: 'synthetic-rotated-access',
    refresh_token: 'synthetic-rotated-refresh',
    expires_in: 3600,
  });
  assert.equal(await app.getValidOAuthAccessToken(), 'synthetic-rotated-access');
  assert.equal((await stat(directory)).mode & 0o777, 0o755);
  assert.equal((await stat(state.file)).mode & 0o777, 0o600);
});

test('HTTP returns the search deadline while an accepted rotation can still finish', async t => {
  const state = await fixture(t);
  const previous = process.env.X_SEARCH_DEADLINE_MS;
  process.env.X_SEARCH_DEADLINE_MS = '250';
  t.after(() => {
    if (previous === undefined) delete process.env.X_SEARCH_DEADLINE_MS;
    else process.env.X_SEARCH_DEADLINE_MS = previous;
  });
  const accepted = deferred(), reply = deferred();
  state.gates.push(reply);
  state.agent.get('https://auth.x.ai').intercept({ method: 'POST', path: '/oauth2/token' }).reply(async () => {
    accepted.resolve();
    await reply.promise;
    return { statusCode: 200, data: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 } };
  });

  const service = await state.start();
  const pending = query(service);
  await accepted.promise;
  const body = await Promise.race([pending, delay(1500).then(() => null)]);
  assert.ok(body, 'HTTP held the tool result until the token response');
  assert.equal(JSON.parse(body).result.structuredContent.error.code, 'SEARCH_DEADLINE_EXCEEDED');
  reply.resolve();
  await service.close();
  assert.equal(JSON.parse(await readFile(state.file, 'utf8')).tokens.refresh_token, 'fixture-refresh');
});

test('an invalid OAuth refresh response leaves the existing credential intact', async t => {
  const state = await fixture(t);
  const auth = state.agent.get('https://auth.x.ai');
  for (const reply of [
    { access_token: 42, expires_in: 3600 },
    { access_token: 'fixture-access', expires_in: 'invalid seconds' },
    { access_token: 'fixture-access', refresh_token: { value: 'fixture-refresh' }, expires_in: 3600 },
  ]) {
    auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, reply);
    await assert.rejects(app.getValidOAuthAccessToken(), { code: 'OAUTH_INVALID_TOKEN_RESPONSE' });
    assert.deepEqual(JSON.parse(await readFile(state.file, 'utf8')), state.initial);
  }
  state.agent.assertNoPendingInterceptors();
});

test('OAuth refresh accepts a numeric string expiry and retains an omitted refresh token', async t => {
  const state = await fixture(t);
  state.agent.get('https://auth.x.ai').intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, {
    access_token: 'synthetic-rotated-access', expires_in: '3600',
  });
  const started = Date.now();
  assert.equal(await app.getValidOAuthAccessToken(), 'synthetic-rotated-access');
  const saved = JSON.parse(await readFile(state.file, 'utf8'));
  assert.equal(saved.tokens.refresh_token, state.initial.tokens.refresh_token);
  assert.ok(saved.expires_at >= started + 3_600_000);
});

test('a malformed saved access token does not count as an available credential', async t => {
  const state = await fixture(t);
  const corrupt = { ...state.initial, tokens: { ...state.initial.tokens, access_token: 42 }, expires_at: Date.now() + 3_600_000 };
  await writeFile(state.file, JSON.stringify(corrupt), { mode: 0o600 });
  assert.equal(app.getAuthStatus().hasOAuth, false);
  await assert.rejects(app.getValidOAuthAccessToken(), { code: 'AUTH_REQUIRED' });
});

test('a failed OAuth credential replacement cleans up its temporary file', async t => {
  const state = await fixture(t);
  state.agent.get('https://auth.x.ai').intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, {
    access_token: 'synthetic-rotated-access', expires_in: 3600,
  });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === state.file) throw Object.assign(new Error('Synthetic replacement failure'), { code: 'EACCES' });
    return rename(source, destination);
  });
  await assert.rejects(app.getValidOAuthAccessToken(), { code: 'EACCES' });
  assert.deepEqual(JSON.parse(await readFile(state.file, 'utf8')), state.initial);
  assert.deepEqual(await readdir(path.dirname(state.file)), ['auth.json']);
});
