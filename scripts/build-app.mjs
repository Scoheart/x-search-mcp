import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = new URL('../', import.meta.url);
const bundle = await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ['ui/evidence.ts'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  minify: true,
  metafile: true,
  target: 'es2022',
  write: false,
});
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const template = await readFile(new URL('ui/evidence.html', root), 'utf8');
await writeFile(new URL('dist/evidence.html', root), template.replace('<!-- app-bundle -->', () => script));

const packages = new Set();
for (const input of Object.keys(bundle.metafile.inputs)) {
  const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (match) packages.add(match[1]);
}
const notices = [];
for (const name of [...packages].sort()) {
  const directory = new URL(`node_modules/${name}/`, root);
  let license;
  for (const filename of ['LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
    try { license = await readFile(new URL(filename, directory), 'utf8'); break; } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!license) throw new Error(`No license file found for bundled package ${name}`);
  notices.push(`${name}\n\n${license.trim()}`);
}
await writeFile(new URL('dist/evidence-licenses.txt', root), notices.join('\n\n---\n\n') + '\n');
