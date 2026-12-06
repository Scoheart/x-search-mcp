import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, fromJsonSchema, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createManagedSearchServer, createServer, createStdioServer, HttpError, startHttp } from '../dist/src/index.js';
import { modern, protocol } from './mcp-fixture.mjs';

const settingsUrl = 'https://mcp.example.test/settings';
const httpToken = 'test-only-service-credential-for-contract';

async function connect(t, transport) {
  const client = new Client({ name: 'contract-test', version: '1.0.0' }, modern);
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(client.getNegotiatedProtocolVersion(), protocol);
  return client;
}

async function connectLocal(t, factory) {
  const [clientTransport, transport] = InMemoryTransport.createLinkedPair();
  const service = serveStdio(factory, { transport, legacy: 'reject' });
  t.after(() => service.close());
  return connect(t, clientTransport);
}

async function callWithContract(client, definition, args = {}) {
  const result = await client.callTool({ name: definition.name, arguments: args });
  const schema = fromJsonSchema(definition.outputSchema);
  const verdict = await schema['~standard'].validate(result.structuredContent);
  assert.equal(verdict.issues, undefined, JSON.stringify(verdict.issues));
  assert.notEqual(result.content[0].text, JSON.stringify(result.structuredContent));
  return result;
}

function searchResult() {
  return {
    status: 'complete',
    search_execution: 'observed',
    model: 'fixture',
    answer: 'Public post summary.',
    sources: [{ kind: 'x_post', url: 'https://x.com/demo/status/123', post_id: '123', handle: 'demo' }],
    truncated: false,
    elapsed_ms: 10,
    usage: { requests: 1, x_search_calls: 1, x_posts_fetched: null, x_users_fetched: null, input_tokens: 20, output_tokens: null },
  };
}

test('stdio publishes one tool with strict inputs and typed validation errors', async t => {
  const client = await connectLocal(t, createStdioServer);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['x_search']);
  const [search] = tools;
  assert.equal(search.inputSchema.additionalProperties, false);
  assert.equal(search.inputSchema.properties.auth_mode, undefined);
  assert.ok(search.inputSchema.properties.detail);
  const invalid = await callWithContract(client, search, { query: 'fixture', from_date: '2026-02-30' });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.error.code, 'INVALID_ARGUMENT');
});

test('managed HTTP publishes one tool with a typed Settings action for unbound users', async t => {
  let invoked = 0;
  const factory = () => createManagedSearchServer(async ({ query }) => {
    invoked++;
    if (query === 'unbound') throw new HttpError('XAI_KEY_REQUIRED', 'Bind your key in Settings.', 409);
    return searchResult();
  }, settingsUrl);
  const service = await startHttp(factory, { token: httpToken, port: 0 });
  t.after(() => service.close());
  const transport = new StreamableHTTPClientTransport(new URL(service.url), {
    requestInit: { headers: { Authorization: `Bearer ${httpToken}` } },
  });
  const client = await connect(t, transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['x_search']);
  const [search] = tools;
  assert.equal(search.inputSchema.properties.auth_mode, undefined);
  const invalid = await client.callTool({ name: search.name, arguments: { query: 'fixture', auth_mode: 'oauth' } });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /auth_mode/);
  assert.equal(invoked, 0);
  const good = await callWithContract(client, search, { query: 'fixture' });
  assert.equal(good.isError, undefined);
  assert.deepEqual(good.structuredContent, searchResult());
  const denied = await callWithContract(client, search, { query: 'unbound' });
  assert.equal(denied.structuredContent.error.code, 'XAI_KEY_REQUIRED');
  assert.deepEqual(denied.structuredContent.action, { type: 'bind_key', url: settingsUrl });
  assert.equal(invoked, 2);
});

test('personal HTTP uses the same search schema', async t => {
  const client = await connectLocal(t, createServer);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['x_search']);
  assert.ok(tools[0].inputSchema.properties.detail);
  assert.ok(tools[0].outputSchema);
});
