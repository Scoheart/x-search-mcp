import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client, fromJsonSchema } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { httpHeaders, modern, protocol, rpc } from './mcp-fixture.mjs';

const npm = process.env.npm_execpath;
assert.ok(npm, 'Run this check via npm run verify:package');
assert.ok(process.argv.length <= 3, 'Provide at most one artifact output directory');

const run = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(path.join(tmpdir(), 'x-search-package-'));
const artifactDir = process.argv[2];
const hostedPackage = '@scoheart/x-search-mcp-hosted';
const hostedDependencies = ['@alicloud/credentials', '@alicloud/kms20160120', '@alicloud/openapi-core', 'jose', 'openid-client'];
const fixtureEnv = {
  X_SEARCH_AUTH_MODE: 'oauth',
  X_SEARCH_AUTH_FILE: path.join(scratch, 'empty-auth.json'),
  X_SEARCH_LOG: 'off',
};

async function verifyStdio(command, version, appsEnabled) {
  const client = new Client({ name: 'x-search-package-check', version: '1.0.0' }, modern);
  const env = appsEnabled ? { ...fixtureEnv, X_SEARCH_APPS: 'on' } : fixtureEnv;
  try {
    await client.connect(new StdioClientTransport({ command, env }));
    assert.equal(client.getNegotiatedProtocolVersion(), protocol);
    assert.equal(client.getServerVersion()?.version, version);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ['x_search']);
    const search = tools[0];
    const uri = 'ui://x-search/evidence.html';
    if (appsEnabled) {
      assert.equal(search._meta?.ui?.resourceUri, uri);
      const view = (await client.readResource({ uri })).contents[0];
      assert.equal(view.mimeType, 'text/html;profile=mcp-app');
      assert.match(view.text, /Use selected sources/);
    } else {
      assert.equal(search._meta?.ui, undefined);
      await assert.rejects(client.readResource({ uri }));
    }
    const result = await client.callTool({ name: search.name, arguments: { query: 'Package verification with an empty auth store' } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.status, 'error');
    assert.equal(result.structuredContent.error.code, 'AUTH_REQUIRED');
    assert.deepEqual(result.structuredContent.action, { type: 'cli_login', command: 'x-search-mcp auth login' });
    const schema = fromJsonSchema(search.outputSchema);
    const validation = await schema['~standard'].validate(result.structuredContent);
    assert.equal(validation.issues, undefined, JSON.stringify(validation.issues));
    assert.notEqual(result.content[0].text, JSON.stringify(result.structuredContent));
    console.log(`Installed bin passed discovery and unauthenticated search on MCP ${protocol} (Apps ${appsEnabled ? 'on' : 'unset'})`);
  } finally {
    await client.close();
  }
}

async function verifyEvents(entry) {
  const token = 'package-check-http-token';
  const child = spawn(process.execPath, [entry, 'http', '--events', '--port', '0'], {
    env: { ...fixtureEnv, X_SEARCH_HTTP_TOKEN: token, X_SEARCH_EVENTS_DB: path.join(scratch, 'watches.sqlite') },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'exit');
  let timer;
  try {
    const url = await Promise.race([
      new Promise(resolve => {
        let diagnostics = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', data => {
          diagnostics += data;
          const match = /HTTP listening at (http:\/\/\S+)/.exec(diagnostics);
          if (match) resolve(match[1]);
        });
      }),
      exited.then(() => { throw new Error('Installed Events listener exited on startup'); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Installed Events listener timed out')), 5000); }),
    ]);
    const body = rpc(1, 'events/list');
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...httpHeaders(body), Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.events[0].name, 'x_search.evidence_found');
    assert.deepEqual(result.events[0].delivery, ['poll']);
    console.log('Installed HTTP entry passed MCP Events discovery');
  } finally {
    clearTimeout(timer);
    child.kill('SIGTERM');
    await exited;
  }
}

async function installTarball(profile, workspace) {
  const consumer = path.join(scratch, profile);
  const npmWorkspace = workspace ? ['--workspace', workspace] : [];
  const { stdout } = await run(process.execPath, [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', scratch, ...npmWorkspace], {
    cwd: project, timeout: 120_000,
  });
  const [packed] = JSON.parse(stdout);
  const archive = path.join(scratch, packed.filename);
  await mkdir(consumer);
  await run(process.execPath, [npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', archive], {
    cwd: consumer, timeout: 120_000,
  });
  const installed = path.join(consumer, 'node_modules', ...packed.name.split('/'));
  const manifest = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));
  assert.equal(manifest.version, packed.version);
  return { packed, archive, consumer, installed, manifest };
}

async function verifyPersonal({ consumer, installed, manifest }) {
  for (const hostedDependency of hostedDependencies) {
    assert.equal(manifest.dependencies[hostedDependency], undefined, `${hostedDependency} belongs to the hosted installation`);
    assert.equal(existsSync(path.join(consumer, 'node_modules', hostedDependency)), false);
  }
  assert.equal(existsSync(path.join(installed, 'dist', 'src', 'multi-user')), false);
  assert.equal(existsSync(path.join(installed, 'dist', 'packages', 'hosted')), false);
  const executable = process.platform === 'win32' ? 'x-search-mcp.cmd' : 'x-search-mcp';
  const launcher = path.join(consumer, 'node_modules', '.bin', executable);
  const registry = JSON.parse(await readFile(path.join(installed, 'server.json'), 'utf8'));
  assert.equal(registry.name, manifest.mcpName);
  assert.equal(registry.version, manifest.version);
  assert.equal(registry.packages[0].version, manifest.version);
  assert.equal(registry.packages[0].identifier, manifest.name);
  assert.equal(registry.packages[0].transport.type, 'stdio');
  await verifyStdio(launcher, manifest.version, false);
  await verifyStdio(launcher, manifest.version, true);
  await verifyEvents(path.join(installed, manifest.bin['x-search-mcp']));
}

async function verifyHosted({ consumer, installed, manifest }) {
  assert.equal(manifest.name, hostedPackage);
  for (const name of hostedDependencies) {
    assert.ok(manifest.dependencies[name], `Hosted installation requires ${name}`);
    assert.ok(existsSync(path.join(consumer, 'node_modules', name)));
  }
  assert.equal(existsSync(path.join(consumer, 'node_modules', '@scoheart', 'x-search-mcp')), false);
  assert.ok(existsSync(path.join(installed, 'dist', 'multi-user.md')));
  const entry = path.join(installed, manifest.bin['x-search-mcp-hosted']);
  const { stdout } = await run(process.execPath, [entry, '--help'], { env: fixtureEnv, timeout: 5000 });
  assert.match(stdout, /Usage: x-search-mcp-hosted/);
  await assert.rejects(run(process.execPath, [entry], { env: fixtureEnv, timeout: 5000 }), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /X_SEARCH_MULTI_USER_PUBLIC_URL/);
    return true;
  });
  await run(process.execPath, ['--test', 'test/multi-user-http.test.mjs'], {
    cwd: project, env: { ...process.env, X_SEARCH_HOSTED_TEST_ROOT: installed }, timeout: 30_000,
  });
  console.log('Installed hosted package passed CLI checks, MCP OAuth, user isolation, and credential settings');
}

try {
  await run(process.execPath, [npm, 'run', 'build'], { cwd: project, timeout: 120_000 });
  const personal = await installTarball('personal');
  await verifyPersonal(personal);
  const hosted = await installTarball('hosted', hostedPackage);
  assert.equal(hosted.manifest.version, personal.manifest.version);
  await verifyHosted(hosted);

  if (artifactDir) {
    await mkdir(artifactDir, { recursive: true });
    for (const { archive, packed } of [personal, hosted]) {
      const destination = path.resolve(artifactDir, packed.filename);
      await copyFile(archive, destination, constants.COPYFILE_EXCL);
      console.log(`Verified tarball saved to ${destination}`);
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
