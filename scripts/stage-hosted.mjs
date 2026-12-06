import assert from 'node:assert/strict';
import { copyFile, cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const build = new URL('dist/', root);
const hosted = new URL('packages/hosted/', root);
const staged = new URL('dist/', hosted);
const personalManifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
const hostedManifest = JSON.parse(await readFile(new URL('package.json', hosted), 'utf8'));
assert.equal(hostedManifest.version, personalManifest.version);
assert.equal(hostedManifest.engines.node, personalManifest.engines.node);
for (const [name, version] of Object.entries(personalManifest.dependencies)) {
  assert.equal(hostedManifest.dependencies[name], version, `Match the personal dependency version for ${name}`);
}

await rm(staged, { recursive: true, force: true });
const stagedCore = new URL('src/', staged);
await mkdir(stagedCore, { recursive: true });
await mkdir(new URL('packages/', staged));
await cp(new URL('packages/hosted/', build), new URL('packages/hosted/', staged), { recursive: true });
for (const file of await readdir(new URL('src/', build), { withFileTypes: true })) {
  if (file.isFile()) await copyFile(new URL(`src/${file.name}`, build), new URL(file.name, stagedCore));
}
for (const file of ['package.json', 'evidence.html', 'evidence-licenses.txt']) {
  await copyFile(new URL(file, build), new URL(file, staged));
}
await copyFile(new URL('LICENSE', root), new URL('LICENSE', staged));
await copyFile(new URL('THIRD_PARTY_NOTICES.md', root), new URL('THIRD_PARTY_NOTICES.md', staged));
await copyFile(new URL('docs/multi-user.md', root), new URL('multi-user.md', staged));
