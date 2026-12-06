import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('X_SEARCH_') || key.startsWith('XAI_')) delete process.env[key];
}
const { listCallLogs, writeCallLog } = await import('../dist/src/call-log.js');

const syntheticKey = 'xai-synthetic_key_example_1234';
const syntheticBearer = 'synthetic.bearer.example';

async function logDirectory(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'x-search-call-log-'));
  process.env.X_SEARCH_LOG = 'debug';
  process.env.X_SEARCH_LOG_DIR = directory;
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function entry() {
  const query = `Example containing ${syntheticKey}`;
  const error = { code: 'FIXTURE', message: `Transport rejected Bearer ${syntheticBearer}`, status: 502 };
  return {
    started_at: new Date().toISOString(),
    elapsed_ms: 5,
    endpoint: 'https://api.x.ai/v1/responses',
    model: 'fixture',
    query,
    credential_source: 'api_key',
    billing_mode: 'api_metered',
    request: { input: [{ role: 'user', content: query }] },
    attempts: [{ http_status: 502, raw_response: { access_token: syntheticBearer }, error }],
    outcome: 'error',
    error,
  };
}

test('call log redacts recognizable credentials in query, request, responses and errors', async t => {
  await logDirectory(t);
  const file = await writeCallLog(entry());
  assert.ok(file);
  const bytes = await readFile(file, 'utf8');
  assert.equal(bytes.includes(syntheticKey), false);
  assert.equal(bytes.includes(syntheticBearer), false);
  const saved = JSON.parse(bytes);
  assert.equal(saved.debug.query, 'Example containing xai-[redacted]');
  assert.match(saved.attempts[0].error.message, /Bearer \[redacted\]/);
  assert.match(saved.error.message, /Bearer \[redacted\]/);
  assert.equal(saved.debug.responses[0].value.access_token, '[redacted]');
});

test('default metadata logging excludes prompts and upstream response bodies', async t => {
  await logDirectory(t);
  delete process.env.X_SEARCH_LOG;
  const sample = entry();
  sample.attempts[0].raw_response = { answer: 'PRIVATE-ANSWER' };
  const bytes = await readFile(await writeCallLog(sample), 'utf8');
  assert.equal(bytes.includes('Example containing'), false);
  assert.equal(bytes.includes('PRIVATE-ANSWER'), false);
  assert.equal(JSON.parse(bytes).requests, 1);
});

test('logging preserves an existing directory mode and makes the log file private', {
  skip: process.platform === 'win32',
}, async t => {
  const directory = await logDirectory(t);
  await chmod(directory, 0o755);
  const file = await writeCallLog(entry());
  assert.ok(file);
  assert.equal((await stat(directory)).mode & 0o777, 0o755);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

function removeOnFileLookup(t, file) {
  for (const method of ['stat', 'lstat']) {
    const original = fs.promises[method];
    t.mock.method(fs.promises, method, async (candidate, ...args) => {
      if (candidate === file) await rm(file, { force: true });
      return original(candidate, ...args);
    });
  }
}

test('a log disappearing during concurrent pruning does not hide the newly saved path', async t => {
  const directory = await logDirectory(t);
  process.env.X_SEARCH_LOG_KEEP = '1';
  t.after(() => { delete process.env.X_SEARCH_LOG_KEEP; });
  const previous = path.join(directory, 'call-previous.json');
  await writeFile(previous, '{}');
  removeOnFileLookup(t, previous);
  const file = await writeCallLog(entry());
  assert.ok(file);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).outcome, 'error');
});

test('log listing tolerates files removed after reading the directory', async t => {
  const directory = await logDirectory(t);
  const previous = path.join(directory, 'call-previous.json');
  const remaining = path.join(directory, 'call-remaining.json');
  await Promise.all([writeFile(previous, '{}'), writeFile(remaining, '{}')]);
  removeOnFileLookup(t, previous);
  assert.deepEqual((await listCallLogs()).files.map(log => log.file), [remaining]);
});
