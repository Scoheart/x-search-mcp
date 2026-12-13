import assert from 'node:assert/strict';
import test from 'node:test';
import { EnvHttpProxyAgent, MockAgent } from 'undici';
import { executeSearch } from '../dist/src/search.js';

function fixture(t) {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const dispatch = EnvHttpProxyAgent.prototype.dispatch;
  EnvHttpProxyAgent.prototype.dispatch = function (options, handler) {
    return mock.dispatch(options, handler);
  };
  t.after(async () => {
    EnvHttpProxyAgent.prototype.dispatch = dispatch;
    await mock.close();
  });
  return mock.get('https://api.x.ai');
}

const params = { query: 'synthetic search' };
const route = { method: 'POST', path: '/v1/responses' };
const success = { output_text: 'Result', citations: ['https://x.com/example/status/123'] };

process.env.X_SEARCH_LOG = 'off';
process.env.XAI_API_KEY = 'fixture-only-key';

test('a 5xx cannot trigger a second search POST with an unknown execution outcome', async t => {
  const api = fixture(t);
  api.intercept(route).reply(503, { error: 'fixture failure' });
  await assert.rejects(executeSearch(params, { authMode: 'api_key' }), { code: 'UPSTREAM_SERVER_ERROR' });
});

test('a definitive rate-limit response may grant one retry within the same budget', async t => {
  const api = fixture(t);
  api.intercept(route).reply(429, {}, { headers: { 'retry-after': '0' } });
  api.intercept(route).reply(200, success);
  const result = await executeSearch(params, { authMode: 'api_key' });
  assert.equal(result.usage.requests, 2);
});

test('Retry-After longer than the remaining deadline is reported without waiting', async t => {
  const api = fixture(t);
  api.intercept(route).reply(429, {}, { headers: { 'retry-after': '600' } });
  await assert.rejects(executeSearch(params, { authMode: 'api_key' }), {
    code: 'UPSTREAM_RATE_LIMITED', retryAfterMs: 600_000,
  });
});

test('the deadline covers time waiting for a managed credential', async t => {
  fixture(t);
  const previous = process.env.X_SEARCH_DEADLINE_MS;
  process.env.X_SEARCH_DEADLINE_MS = '100';
  t.after(() => {
    if (previous === undefined) delete process.env.X_SEARCH_DEADLINE_MS;
    else process.env.X_SEARCH_DEADLINE_MS = previous;
  });
  await assert.rejects(executeSearch(params, { resolveApiKey: () => new Promise(() => {}) }),
    { code: 'SEARCH_DEADLINE_EXCEEDED' });
});

test('gateway shares Retry-After across HTTP requests but not across listeners', async t => {
  const { startPersonalHttp } = await import('../dist/src/server.js');
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const api = fixture(t);
  api.intercept(route).reply(429, {}, { headers: { 'retry-after': '5' } });
  api.intercept(route).reply(200, success);
  async function listen() {
    const service = await startPersonalHttp({ gateway: true, token: 'test', port: 0 });
    t.after(() => service.close());
    const client = new Client({ name: 'gateway', version: '1' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(service.url), {
      requestInit: { headers: { Authorization: 'Bearer test' } },
    }));
    return async () => (await client.callTool({ name: 'x_search', arguments: params })).structuredContent;
  }
  const search = await listen();
  assert.equal((await search()).error.retry_after_ms, 5000);
  const blocked = await search();
  assert.equal(blocked.error.http_status, 429);
  assert.ok(blocked.error.retry_after_ms > 0 && blocked.error.retry_after_ms <= 5000);
  const other = await listen();
  assert.equal((await other()).answer, 'Result');
});
