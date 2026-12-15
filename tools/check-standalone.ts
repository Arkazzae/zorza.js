// Exercise a fresh extraction of the release ZIP, separately from the npm package checks.
// node tools/check-standalone.ts [--zip .shots/zorza-standalone.zip] [--package package]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  zip: { type: 'string', default: '.shots/zorza-standalone.zip' },
  package: { type: 'string', default: 'package' },
} });
const pkg = resolve(values.package), site = mkdtempSync(join(tmpdir(), 'zorza-extracted-'));
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));

try {
  execFileSync('unzip', ['-q', resolve(values.zip), '-d', site]);
  const read = (file: string): string => readFileSync(join(site, file), 'utf8');
  assert.equal(read('LICENSE'), readFileSync(join(pkg, 'LICENSE'), 'utf8'));
  assert.match(read('index.html'), /<canvas id="view"/);
  assert.match(read('index.html'), /<script type="module" src="\.\/main.js">/);
  assert.match(read('main.js'), /from '\.\/zorza\.min\.js'/);
  execFileSync(process.execPath, ['--check', 'main.js'], { cwd: site });

  async function check(file: string, entry: string) {
    const expected = await import(pathToFileURL(join(pkg, manifest.exports[entry].default)).href);
    const actual = await import(pathToFileURL(join(site, file)).href);
    assert.deepEqual(Object.keys(actual), Object.keys(expected), `${file} exports`);
    return actual;
  }
  for (const file of ['zorza.js', 'zorza.min.js']) {
    const { buildMesh, geometry } = await check(file, '.');
    assert.equal(buildMesh({ name: 'cube', ...geometry.box() }).name, 'cube');
  }
  const { Camera2D } = await check('zorza.2d.min.js', './2d');
  assert.equal(new Camera2D({ zoom: 2 }).zoom, 2);
  const { World } = await check('zorza.physics.min.js', './physics');
  const { World2D } = await check('zorza.physics2d.min.js', './physics2d');
  new World().step(1 / 60);
  new World2D().step(1 / 60);

  // Resolve the declarations as a consumer would, outside the package and repository.
  copyFileSync(join(site, 'main.js'), join(site, 'main.ts'));
  writeFileSync(join(site, 'consumer.ts'), `
import { createEngine } from './zorza.js';
import { createEngine2D } from './zorza.2d.min.js';
import { World } from './zorza.physics.min.js';
import { World2D } from './zorza.physics2d.min.js';
export const engines = [createEngine, createEngine2D];
new World().step(1 / 60);
new World2D().step(1 / 60);
`);
  writeFileSync(join(site, 'tsconfig.json'), JSON.stringify({
    files: ['main.ts', 'consumer.ts'],
    compilerOptions: { noEmit: true, strict: true, target: 'ES2023', module: 'preserve', moduleResolution: 'bundler', types: [] },
  }));
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', site], { cwd: site, stdio: 'inherit' });
  console.log('Standalone ZIP passed the demo, exports, CPU and declaration checks.');
} finally {
  rmSync(site, { recursive: true, force: true });
}
