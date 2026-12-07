import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const paths = ['package.json', 'packages/hosted/package.json', 'package-lock.json', 'server.json', 'examples/mcp.json']
  .map(file => new URL(file, root));
const contents = await Promise.all(paths.map(file => readFile(file, 'utf8')));
const manifests = contents.map(content => JSON.parse(content));
const [personal, hosted, lock, registry, example] = manifests;
const args = example.mcpServers['x-search'].args;
const launcherArg = args.findIndex(arg => arg.startsWith(`${personal.name}@`));
const entry = registry.packages.find(item => item.registryType === 'npm' && item.identifier === personal.name);
if (!entry || launcherArg < 0) throw new Error('Missing npm package version in the registry manifest or MCP example');

const versions = [
  [personal, 'version'],
  [hosted, 'version'],
  [lock, 'version'],
  [lock.packages[''], 'version'],
  [lock.packages['packages/hosted'], 'version'],
  [registry, 'version'],
  [entry, 'version'],
];
const current = personal.version;
if (versions.some(([object, key]) => object?.[key] !== current) || args[launcherArg] !== `${personal.name}@${current}`) {
  throw new Error('Package, lockfile, registry and example versions must match');
}

function parseVersion(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Expected a stable version, received "${version}"`);
  }
  const parts = version.split('.').map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new Error('Version component is too large');
  return parts;
}

const parts = parseVersion(current);
const [requested] = process.argv.slice(2);
if (!requested || process.argv.length !== 3) {
  throw new Error('Usage: npm run release:version -- <patch|minor|major|X.Y.Z|--check>');
}

if (requested === '--check') {
  console.log(current);
} else {
  const bump = ['major', 'minor', 'patch'].indexOf(requested);
  const next = bump < 0
    ? parseVersion(requested)
    : parts.map((value, index) => index < bump ? value : index === bump ? value + 1 : 0);
  const version = next.join('.');
  parseVersion(version);
  const difference = next.findIndex((value, index) => value !== parts[index]);
  if (difference < 0 || next[difference] < parts[difference]) throw new Error('New version must be greater than the current version');

  for (const [object, key] of versions) object[key] = version;
  args[launcherArg] = `${personal.name}@${version}`;
  const updated = [];
  try {
    for (const [index, file] of paths.entries()) {
      updated.push(index);
      await writeFile(file, JSON.stringify(manifests[index], null, 2) + '\n');
    }
  } catch (error) {
    const rollback = await Promise.allSettled(updated.map(index => writeFile(paths[index], contents[index])));
    const failures = rollback.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError([error, ...failures], 'Unable to restore all version files');
    throw error;
  }
  console.log(version);
}
