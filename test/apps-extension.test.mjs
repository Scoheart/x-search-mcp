import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { EnvHttpProxyAgent, MockAgent } from 'undici';
import { createServer, startHttp } from '../dist/src/index.js';
import { modern } from './mcp-fixture.mjs';

function setAppsMode(t, mode) {
  const previousMode = process.env.X_SEARCH_APPS;
  if (mode === undefined) delete process.env.X_SEARCH_APPS;
  else process.env.X_SEARCH_APPS = mode;
  t.after(() => {
    if (previousMode === undefined) delete process.env.X_SEARCH_APPS;
    else process.env.X_SEARCH_APPS = previousMode;
  });
}

test('x_search discovers a bundled MCP App with a closed network policy', async t => {
  setAppsMode(t, 'on');
  const token = 'fixture-app-http-token';
  const listener = await startHttp(createServer, { token, port: 0 });
  t.after(() => listener.close());
  const client = new Client({ name: 'apps-test', version: '1' }, modern);
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(listener.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }));

  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name), ['x_search']);
  const [tool] = tools;
  const uri = 'ui://x-search/evidence.html';
  assert.equal(tool._meta?.ui?.resourceUri, uri);
  const [view] = (await client.readResource({ uri })).contents;
  assert.equal(view.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(view._meta.ui.csp, { connectDomains: [], resourceDomains: [], frameDomains: [] });
  assert.match(view.text, /Use selected sources/);
  assert.match(view.text, /x-post:\/\/preview\//);
  assert.match(view.text, /ui\/update-model-context/);
  assert.doesNotMatch(view.text, /<script[^>]+src=/);
  const { resourceTemplates } = await client.listResourceTemplates();
  assert.ok(resourceTemplates.some(template => template.uriTemplate === 'x-post://preview/{postId}'));
  await assert.rejects(client.readResource({ uri: 'x-post://preview/not-a-post-id' }));
});

for (const mode of [undefined, 'off']) {
  test(`X_SEARCH_APPS=${mode ?? '(unset)'} exposes x_search without the evidence app or post previews`, async t => {
    setAppsMode(t, mode);
    const token = 'fixture-app-disabled-token';
    const listener = await startHttp(createServer, { token, port: 0 });
    t.after(() => listener.close());
    const client = new Client({ name: 'apps-disabled-test', version: '1' }, modern);
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(listener.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ['x_search']);
    assert.equal(tools[0]._meta?.ui, undefined);
    await assert.rejects(client.readResource({ uri: 'ui://x-search/evidence.html' }));
    await assert.rejects(client.readResource({ uri: 'x-post://preview/123' }));
  });
}

test('post preview reads a public embed and rejects content for a different post', async t => {
  setAppsMode(t, 'on');
  const mock = new MockAgent();
  mock.disableNetConnect();
  const original = EnvHttpProxyAgent.prototype.dispatch;
  EnvHttpProxyAgent.prototype.dispatch = (options, handler) => mock.dispatch(options, handler);
  t.after(async () => { EnvHttpProxyAgent.prototype.dispatch = original; await mock.close(); });
  const token = 'fixture-preview-token';
  const listener = await startHttp(createServer, { token, port: 0 });
  t.after(() => listener.close());
  const client = new Client({ name: 'post-preview-test', version: '1' }, modern);
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(listener.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }));

  const endpoint = mock.get('https://publish.x.com');
  const html = '<blockquote class="twitter-tweet"><p>Fixture post.</p></blockquote>';
  for (const [requested, returned] of [['123', '123'], ['456', '789']]) {
    const query = new URLSearchParams({ url: 'https://x.com/i/status/' + requested, omit_script: 'true', hide_thread: 'true', dnt: 'true' });
    endpoint.intercept({ method: 'GET', path: '/oembed?' + query }).reply(200, {
      type: 'rich', url: 'https://x.com/example/status/' + returned, author_name: 'Example', html,
    }, { headers: { 'content-type': 'application/json' } });
  }
  const { contents: [preview] } = await client.readResource({ uri: 'x-post://preview/123' });
  assert.deepEqual(JSON.parse(preview.text), { author: 'Example', html });
  await assert.rejects(client.readResource({ uri: 'x-post://preview/456' }));
  mock.assertNoPendingInterceptors();
});
