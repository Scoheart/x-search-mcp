import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { EnvHttpProxyAgent, MockAgent } from 'undici';
import { modern } from './mcp-fixture.mjs';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('X_SEARCH_') || key.startsWith('XAI_')) delete process.env[key];
}
const { createStdioServer, startPersonalHttp } = await import('../dist/src/server.js');
const tokenEndpoint = 'https://auth.x.ai/oauth2/token';
const publicCode = 'DEMO-CODE';
const deviceCode = 'test-private-device-code';
const access = 'test-device-access-token';
const refresh = 'test-device-refresh-token';
const verificationUri = 'https://accounts.x.ai/oauth2/device';
const query = { query: 'synthetic test search' };

function approve() {
  return { action: 'accept', content: { authorize: true } };
}

async function fixture(t, onPrompt = approve, mode = 'stdio') {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-agent-auth-'));
  const file = path.join(directory, 'auth.json');
  Object.assign(process.env, { X_SEARCH_AUTH_MODE: 'oauth', X_SEARCH_AUTH_FILE: file, X_SEARCH_LOG: 'off' });
  const mock = new MockAgent();
  mock.disableNetConnect();
  const dispatch = EnvHttpProxyAgent.prototype.dispatch;
  EnvHttpProxyAgent.prototype.dispatch = function (options, handler) { return mock.dispatch(options, handler); };
  let clientTransport, server;
  if (mode === 'http') {
    const token = 'fixture-only-http-key';
    server = await startPersonalHttp({ token, port: 0, interactiveLogin: true });
    clientTransport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    });
  } else {
    const [local, transport] = InMemoryTransport.createLinkedPair();
    server = serveStdio(createStdioServer, { transport, legacy: 'reject' });
    clientTransport = local;
  }
  const client = new Client({ name: 'agent-auth-test', version: '1.0.0' }, {
    ...modern, ...(onPrompt ? { capabilities: { elicitation: { form: {} } } } : {}),
  });
  const prompts = [];
  if (onPrompt) {
    client.setRequestHandler('elicitation/create', async ({ params }) => {
      prompts.push(params);
      return onPrompt(params, file);
    });
  }
  t.after(async () => {
    await server.close();
    await client.close();
    EnvHttpProxyAgent.prototype.dispatch = dispatch;
    await mock.close();
    await rm(directory, { recursive: true, force: true });
  });
  await client.connect(clientTransport);
  return {
    server, file, mock, prompts,
    auth: mock.get('https://auth.x.ai'),
    call: (args = query) => client.callTool({ name: 'x_search', arguments: args }),
  };
}

function deviceAuthorization(auth, overrides = {}) {
  auth.intercept({ method: 'GET', path: '/.well-known/openid-configuration' }).reply(200, {
    token_endpoint: tokenEndpoint,
    device_authorization_endpoint: 'https://auth.x.ai/oauth2/device/code',
  });
  auth.intercept({ method: 'POST', path: '/oauth2/device/code' }).reply(200, {
    device_code: deviceCode,
    user_code: publicCode,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUri + '?user_code=' + publicCode,
    expires_in: 15,
    interval: 1,
    ...overrides,
  });
}

async function afterAuthorization(call) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const result = (await call()).structuredContent;
    if (result.status !== 'authorization_pending') return result;
    await delay(25);
  }
  assert.fail('Device authorization did not settle');
}

test('declining native consent leaves every upstream device request unstarted', async t => {
  const { auth, call, file, mock, prompts } = await fixture(t, () => ({ action: 'decline' }));
  deviceAuthorization(auth);
  const result = await call();
  assert.equal(result.structuredContent.error.code, 'AUTHORIZATION_DECLINED');
  assert.deepEqual(prompts.map(params => params.mode), ['form']);
  assert.equal(mock.pendingInterceptors().length, 2);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('x_search asks for consent, reuses the device grant, and searches after the credential is saved', async t => {
  const { file, mock, auth, call, prompts } = await fixture(t);
  deviceAuthorization(auth);
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(400, { error: 'authorization_pending' });
  auth.intercept({ method: 'POST', path: '/oauth2/token', body: body =>
    new URLSearchParams(body.toString()).get('device_code') === deviceCode,
  }).reply(200, { access_token: access, refresh_token: refresh, expires_in: 3600 });
  mock.get('https://api.x.ai').intercept({
    method: 'POST', path: '/v1/responses', headers: { authorization: 'Bearer ' + access },
    body: body => JSON.parse(body).input[0].content === query.query,
  }).reply(200, { output_text: 'Found a public post.', citations: ['https://x.com/test/status/123'] });

  const pending = (await call()).structuredContent;
  assert.equal(pending.status, 'authorization_pending');
  assert.deepEqual(prompts.map(params => params.mode), ['form']);
  assert.equal(pending.action.url, verificationUri + '?user_code=' + publicCode);
  assert.equal(pending.action.user_code, publicCode);
  assert.equal(JSON.stringify(pending).includes(deviceCode), false);
  assert.deepEqual((await call()).structuredContent, pending);
  assert.equal(prompts.length, 1);
  const result = await afterAuthorization(call);
  assert.deepEqual(result.sources.map(source => source.post_id), ['123']);
  assert.equal(JSON.stringify(result).includes(access), false);
  assert.equal(JSON.stringify(result).includes(refresh), false);
  assert.equal(JSON.stringify(result).includes(file), false);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  mock.assertNoPendingInterceptors();
});

test('a client without elicitation gets the direct CLI sign-in action', async t => {
  const { call, auth, mock } = await fixture(t, null);
  deviceAuthorization(auth);
  const result = await call();
  assert.equal(result.structuredContent.error.code, 'AUTH_REQUIRED');
  assert.deepEqual(result.structuredContent.action, { type: 'cli_login', command: 'x-search-mcp auth login' });
  assert.equal(mock.pendingInterceptors().length, 2);
});

test('loopback HTTP resumes Grok sign-in across distinct modern HTTP requests', async t => {
  const { call, auth, mock, prompts } = await fixture(t, approve, 'http');
  deviceAuthorization(auth);
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, {
    access_token: access, refresh_token: refresh, expires_in: 3600,
  });
  mock.get('https://api.x.ai').intercept({ method: 'POST', path: '/v1/responses' }).reply(200, {
    output_text: 'From the authorized search.', citations: ['https://x.com/test/status/123'],
  });
  assert.equal((await call()).structuredContent.status, 'authorization_pending');
  const result = await afterAuthorization(call);
  assert.deepEqual(prompts.map(params => params.mode), ['form']);
  assert.deepEqual(result.sources.map(source => source.post_id), ['123']);
  mock.assertNoPendingInterceptors();
});

test('invalid_grant requires sign-in and entitlement failures stay distinct', async t => {
  const { file, mock, auth, call } = await fixture(t, null);
  const existing = { version: 1, client_id: 'test-client', token_endpoint: tokenEndpoint,
    tokens: { access_token: 'old', refresh_token: 'expired' }, expires_at: Date.now() - 1000 };
  await writeFile(file, JSON.stringify(existing), { mode: 0o600 });
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(400, { error: 'invalid_grant' });
  assert.equal((await call()).structuredContent.error.code, 'AUTH_REQUIRED');

  existing.expires_at = Date.now() + 3_600_000;
  await writeFile(file, JSON.stringify(existing), { mode: 0o600 });
  mock.get('https://api.x.ai').intercept({ method: 'POST', path: '/v1/responses' }).reply(403, {});
  const forbidden = await call();
  assert.equal(forbidden.structuredContent.error.code, 'UPSTREAM_FORBIDDEN');
  assert.equal(forbidden.structuredContent.action, undefined);
  mock.assertNoPendingInterceptors();
});

test('device authorization refuses an untrusted verification host without returning a browser prompt', async t => {
  const { mock, auth, call, prompts } = await fixture(t);
  deviceAuthorization(auth, { verification_uri: 'https://x.ai.invalid/device?private=' + deviceCode });
  const result = await call();
  assert.equal(result.structuredContent.error.code, 'DEVICE_LOGIN_INVALID_RESPONSE');
  assert.equal(JSON.stringify(result).includes('x.ai.invalid'), false);
  assert.equal(JSON.stringify(result).includes(deviceCode), false);
  assert.deepEqual(prompts.map(params => params.mode), ['form']);
  mock.assertNoPendingInterceptors();
});

test('invalid expiry in a device token grant fails without writing an auth file', async t => {
  const { auth, call, file, mock } = await fixture(t);
  deviceAuthorization(auth);
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, {
    access_token: access, refresh_token: refresh, expires_in: 'invalid seconds',
  });
  assert.equal((await call()).structuredContent.status, 'authorization_pending');
  assert.equal((await afterAuthorization(call)).error.code, 'DEVICE_LOGIN_INVALID_RESPONSE');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  mock.assertNoPendingInterceptors();
});

test('device login does not replace credentials saved by another process while it was pending', async t => {
  const newer = { version: 1, client_id: 'test-client', token_endpoint: tokenEndpoint,
    tokens: { access_token: 'newer', refresh_token: 'newer-refresh' }, expires_at: Date.now() + 3_600_000 };
  const { file, mock, auth, call, server } = await fixture(t);
  deviceAuthorization(auth);
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, {
    access_token: access, refresh_token: refresh, expires_in: 3600,
  });
  assert.equal((await call()).structuredContent.status, 'authorization_pending');
  await writeFile(file, JSON.stringify(newer), { mode: 0o600 });
  // The next search should use the peer's credential while the old poll cannot overwrite it.
  mock.get('https://api.x.ai').intercept({
    method: 'POST', path: '/v1/responses', headers: { authorization: 'Bearer newer' },
  }).reply(200, { output_text: 'Peer credential used.' });
  assert.equal((await call()).structuredContent.answer, 'Peer credential used.');
  const deadline = Date.now() + 3000;
  while (mock.pendingInterceptors().length && Date.now() < deadline) await delay(25);
  await server.close();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), newer);
  mock.assertNoPendingInterceptors();
});

test('closing the listener stops an outstanding device grant', async t => {
  const { file, auth, mock, call, server } = await fixture(t);
  deviceAuthorization(auth, { interval: 4 });
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, { access_token: access, expires_in: 3600 });
  assert.equal((await call()).structuredContent.status, 'authorization_pending');
  await server.close();
  assert.equal(mock.pendingInterceptors().length, 1);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('slow_down defers the next poll beyond the device code deadline', async t => {
  const { file, mock, auth, call } = await fixture(t);
  deviceAuthorization(auth, { expires_in: 3 });
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(400, { error: 'slow_down' });
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, { access_token: access, expires_in: 3600 });
  const pending = (await call()).structuredContent;
  assert.equal(pending.status, 'authorization_pending');
  // A timer can complete while the wall clock still reports one millisecond remaining.
  const expiresAt = Date.parse(pending.action.expires_at);
  const now = Date.now;
  t.mock.method(Date, 'now', () => Math.min(now(), expiresAt - 1));
  assert.equal((await afterAuthorization(call)).error.code, 'DEVICE_LOGIN_EXPIRED');
  assert.equal(mock.pendingInterceptors().length, 1);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('gateway device login is separate from search, deduplicates polling, persists, cancels and disconnects', async t => {
  const { auth, file, mock } = await fixture(t);
  const deviceToken = 'fixture-device-management-only-token-123';
  const token = 'fixture-search-token';
  await assert.rejects(startPersonalHttp({ gateway: true, port: 0, token: deviceToken, deviceToken }), /separate/);
  const service = await startPersonalHttp({ gateway: true, port: 0, token, deviceToken });
  t.after(() => service.close());
  const send = (method, bearer = deviceToken, headers = {}) => fetch(service.url + '/device-auth', {
    method, headers: { authorization: `Bearer ${bearer}`, ...headers },
  });
  const action = async method => {
    const res = await send(method);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.text();
    for (const secret of [deviceCode, access, refresh, deviceToken, file]) assert.ok(!body.includes(secret));
    return JSON.parse(body);
  };
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) assert.equal((await send(method, token)).status, 401);
  assert.equal((await send('POST', deviceToken, { origin: 'http://localhost' })).status, 401);
  assert.deepEqual(await action('GET'), { phase: 'idle', connected: false });
  deviceAuthorization(auth);
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(200, { access_token: access, refresh_token: refresh, expires_in: 3600 });
  const wait = async phase => {
    for (let i = 0; i < 100; i++) { const state = await action('GET'); if (state.phase === phase) return state; await delay(25); }
    assert.fail(`Did not reach ${phase}`);
  };
  await action('POST');
  const challenge = await wait('pending');
  assert.equal(challenge.userCode, publicCode);
  assert.equal(challenge.verificationUrl, verificationUri + '?user_code=' + publicCode);
  assert.deepEqual(await action('POST'), challenge);
  assert.deepEqual(await wait('idle'), { phase: 'idle', connected: true });
  deviceAuthorization(auth);
  await action('POST'); await wait('pending');
  assert.deepEqual(await action('PATCH'), { phase: 'idle', connected: true });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).tokens.access_token, access);
  deviceAuthorization(auth);
  auth.intercept({ method: 'POST', path: '/oauth2/token' }).reply(400, { error: 'access_denied' });
  await action('POST');
  assert.deepEqual(await wait('denied'), { phase: 'denied', connected: true });
  assert.deepEqual(await action('DELETE'), { phase: 'idle', connected: false });
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  mock.assertNoPendingInterceptors();
});
