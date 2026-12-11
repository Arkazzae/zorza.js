// Stage only the public weather-map app and its harness against an npm tarball.
import { build } from '../../../tools/build.ts';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [tarball, work] = process.argv.slice(2).map(path => resolve(path));
if (!tarball || !work) throw new Error('Provide a local zorzajs tarball and a new stage directory');
await mkdir(work);
const site = join(work, 'site');
await mkdir(site);
function run(executable, args) {
  const result = spawnSync(executable, args, { cwd: site, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message);
  return result.stdout.trim();
}
run('npm', ['install', '--offline', '--ignore-scripts', '--no-fund', '--no-audit', tarball]);
const installed = await realpath(join(site, 'node_modules/zorzajs'));
const publicImports = {
  '../../src/engine.js': 'zorzajs',
  '../../src/index.js': 'zorzajs',
  '../../src/scene/orbit.js': 'zorzajs',
  '../../src/asset/pack-reader.js': 'zorzajs/asset',
  '../../src/asset/primitives.js': 'zorzajs/geometry',
  '../../src/asset/mesh-builder.js': 'zorzajs/geometry',
  '../../src/input/picking.js': 'zorzajs/input',
};
const names = [...new Set(Object.values(publicImports))];
const urls = JSON.parse(run(process.execPath, ['--input-type=module', '-e',
  `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(name => [name, import.meta.resolve(name)]))))`]));
const imports = {};
for (const [name, url] of Object.entries(urls)) {
  const file = await realpath(fileURLToPath(url));
  if (!relative(installed, file).startsWith('dist/')) throw new Error(`${name} resolved outside the installed package`);
  imports[name] = '/' + relative(site, file);
}

const compiled = join(work, 'compiled');
await build({ root: process.cwd(), outDir: compiled, dirs: ['examples/weather-map', 'examples/lifecycle'] });
const example = 'examples/weather-map';
const app = 'src/weather-map';
for (const path of [example, app, 'examples/lifecycle']) await mkdir(join(site, path), { recursive: true });
await copyFile(join(compiled, 'examples/lifecycle/harness.js'), join(site, 'examples/lifecycle/harness.js'));
await copyFile(join(compiled, example, 'weather.zpack'), join(site, app, 'weather.zpack'));
let source = await readFile(join(compiled, example, 'main.js'), 'utf8');
for (const [file, name] of Object.entries(publicImports)) source = source.replaceAll(`'${file}'`, `'${name}'`);
if (source.includes('../../src/')) throw new Error('Weather map still imports repository engine sources');
source = source.replace("'../lifecycle/harness.js'", "'/examples/lifecycle/harness.js'");
await writeFile(join(site, app, 'main.js'), source);

const html = await readFile(join(compiled, example, 'index.html'), 'utf8');
// shot.ts records stacks whose URL contains /src/ or /shaders/. Put the unchanged app
// module under its own known prefix so the analysis can recover app-attributed stacks.
await writeFile(join(site, example, 'index.html'), html.replace('<script type="module" src="./main.js">',
  `<script type="importmap">${JSON.stringify({ imports })}</script>\n<script type="module" src="/${app}/main.js">`));
console.log(JSON.stringify({ site, installed, imports }));
