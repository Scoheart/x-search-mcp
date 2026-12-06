import assert from 'node:assert/strict';
import test from 'node:test';
import { EnvHttpProxyAgent, MockAgent } from 'undici';
import { executeSearch } from '../dist/src/search.js';

const post = 'https://x.com/demo/status/123';
const secondPost = 'https://x.com/demo/status/456';

async function searchFixture(t, body, input = {}) {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const dispatch = EnvHttpProxyAgent.prototype.dispatch;
  const previousLogSetting = process.env.X_SEARCH_LOG;
  const previousKey = process.env.XAI_API_KEY;
  process.env.X_SEARCH_LOG = 'off';
  process.env.XAI_API_KEY = 'fixture-not-a-real-api-key';
  EnvHttpProxyAgent.prototype.dispatch = function (options, handler) {
    return mock.dispatch(options, handler);
  };
  t.after(async () => {
    EnvHttpProxyAgent.prototype.dispatch = dispatch;
    if (previousLogSetting === undefined) delete process.env.X_SEARCH_LOG;
    else process.env.X_SEARCH_LOG = previousLogSetting;
    if (previousKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previousKey;
    await mock.close();
  });
  mock.get('https://api.x.ai').intercept({
    method: 'POST', path: '/v1/responses', body: raw => JSON.parse(raw.toString()).tools[0].type === 'x_search',
  }).reply(200, body, { headers: { 'content-type': 'application/json' } });
  const result = await executeSearch({ query: 'synthetic search', ...input }, { authMode: 'api_key' });
  mock.assertNoPendingInterceptors();
  return result;
}

test('collects all visible assistant blocks in order and only valid source URLs', async t => {
  const result = await searchFixture(t, {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    citations: [`  ${post}  `, 'https://user:pass@example.test/private', 'data:text/plain,secret', null],
    sources: [post, secondPost],
    output: [
      { type: 'message', role: 'assistant', content: [
        { type: 'output_text', text: ' First paragraph. ', annotations: [{ type: 'url_citation', url: post, start_index: 2, end_index: 9 }] },
        { type: 'output_text', text: 'Second paragraph.', annotations: [{ type: 'url_citation', url: secondPost, title: 123, start_index: -1 }] },
      ] },
      { type: 'reasoning', content: [{ text: 'Internal notes' }] },
      { type: 'custom_tool_call', id: 'xs_test1', name: 'x_keyword_search', input: '{"query":"demo"}' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Third paragraph.' }] },
    ],
  });
  assert.equal(result.answer, 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.');
  assert.deepEqual(result.sources, [
    { kind: 'x_post', url: post, post_id: '123', handle: 'demo', cited_in_answer: true },
    { kind: 'x_post', url: secondPost, post_id: '456', handle: 'demo' },
  ]);
  assert.equal(result.usage.x_search_calls, 1);
  assert.equal(result.status, 'partial');
});

test('keeps the canonical answer and handles malformed optional output nodes', async t => {
  const result = await searchFixture(t, {
    output_text: ' Canonical answer. ',
    status: {},
    output: [
      null, 42, { type: 'reasoning', content: [{ text: 'Internal notes' }] },
      { type: 'custom_tool_call', call_id: 123, name: 'x_search', arguments: { query: 'demo' } },
      { type: 'message', role: 'assistant', content: [
        null, { type: 'output_text', text: 'Duplicate answer.', annotations: [null, { type: 'url_citation', citation: { url: post } }] },
      ] },
    ],
  });
  assert.equal(result.answer, 'Canonical answer.');
  assert.deepEqual(result.sources.map(item => item.url), [post]);
  assert.equal(result.usage.x_search_calls, 1);
  assert.equal(result.status, 'complete');
});

test('a different server-side tool does not imply that X Search executed', async t => {
  const result = await searchFixture(t, {
    output_text: 'No search citation.',
    output: [{ type: 'custom_tool_call', call_id: 'misc_01', name: 'other_tool', arguments: false }],
  });
  assert.equal(result.usage.x_search_calls, null);
  assert.equal(result.status, 'unverified');
  assert.deepEqual(result.sources, []);
});

test('a post citation alone preserves the source but leaves search execution unknown', async t => {
  const result = await searchFixture(t, { status: 'completed', output_text: 'Cited answer.', citations: [post] });
  assert.equal(result.search_execution, 'unknown');
  assert.equal(result.status, 'unverified');
  assert.equal(result.sources[0].url, post);
});

test('reported X item counts are search evidence even without tool call entries', async t => {
  const result = await searchFixture(t, {
    citations: [post],
    usage: { server_side_tool_usage_details: { x_posts_fetched: 1, x_users_fetched: 0 } },
  });
  assert.equal(result.usage.x_posts_fetched, 1);
  assert.equal(result.usage.x_search_calls, null);
  assert.equal(result.search_execution, 'observed');
  assert.equal(result.answer, '');
  assert.equal(result.status, 'complete');
});

test('an HTTP 200 application error has a safe message for personal clients', async t => {
  const upstreamDiagnostic = 'xAI diagnostics with credential-looking content';
  await assert.rejects(searchFixture(t, { status: 'failed', error: { message: upstreamDiagnostic } }), error => {
    assert.equal(error.code, 'UPSTREAM_SERVER_ERROR');
    assert.equal(error.status, 200);
    assert.equal(error.message.includes(upstreamDiagnostic), false);
    return true;
  });
});

test('search returns canonical post evidence without returning the raw upstream tool arguments', async t => {
  const result = await searchFixture(t, {
    output_text: 'Fixture answer with a cited post.',
    citations: ['https://twitter.com/Demo/status/123?utm_source=fixture', 'https://x.com/i/web/status/123', 'https://example.com/context'],
    output: [
      { type: 'custom_tool_call', id: 'xs_1', name: 'x_keyword_search', arguments: { query: 'internal query' } },
      { type: 'message', role: 'assistant', content: [{
        type: 'output_text', text: 'Fixture answer with a cited post.',
        annotations: [{ type: 'url_citation', url: 'https://x.com/Demo/status/123', start_index: 0, end_index: 15 }],
      }] },
    ],
  });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.sources, [
    { kind: 'x_post', url: 'https://x.com/Demo/status/123', post_id: '123', handle: 'Demo', cited_in_answer: true },
    { kind: 'web', url: 'https://example.com/context' },
  ]);
  assert.equal(result.usage.x_search_calls, 1);
  assert.equal(JSON.stringify(result).includes('internal query'), false);
});

test('concise and detailed results enforce different budgets without splitting Unicode', async t => {
  const input = { output_text: '字😀'.repeat(1800),
    citations: Array.from({ length: 30 }, (_, i) => 'https://x.com/demo/status/' + (100 + i)) };
  const result = await searchFixture(t, input);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.answer) <= 3000);
  assert.equal(result.answer.includes('\ufffd'), false);
  assert.equal(result.sources.length, 8);
});

test('detailed results retain a longer answer and more sources', async t => {
  const input = { output_text: '字😀'.repeat(1800),
    citations: Array.from({ length: 20 }, (_, i) => 'https://x.com/demo/status/' + (100 + i)) };
  const result = await searchFixture(t, input, { detail: 'detailed' });
  assert.equal(result.truncated, false);
  assert.equal(result.answer, input.output_text);
  assert.equal(result.sources.length, 20);
});
