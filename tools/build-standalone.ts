// Bundle the compiled npm package for static hosting. Each entry stands alone.
// node tools/build-package.ts
// node tools/build-standalone.ts [--package package] [--esbuild path/to/esbuild] [--out .shots/zorza-standalone.zip]
import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  package: { type: 'string', default: 'package' },
  esbuild: { type: 'string', default: join(root, 'bench/.vendor/node_modules/.bin/esbuild') },
  out: { type: 'string', default: '.shots/zorza-standalone.zip' },
} });
const pkg = resolve(values.package), out = resolve(values.out), esbuild = resolve(values.esbuild);
const read = (file: string): string => readFileSync(join(pkg, file), 'utf8');
const manifest = JSON.parse(read('package.json'));
const pin = JSON.parse(readFileSync(join(root, 'bench/vendor-package.json'), 'utf8')).dependencies.esbuild;
if (!out.endsWith('.zip')) throw new Error('--out must name a new .zip file');
if (manifest.name !== 'zorzajs' || !manifest.exports['.']?.default) throw new Error('Build the npm package with node tools/build-package.ts first');
if (execFileSync(esbuild, ['--version'], { encoding: 'utf8' }).trim() !== pin) throw new Error(`Expected esbuild ${pin}`);

const entries = [
  ['zorza', '.'], ['zorza.min', '.'], ['zorza.2d.min', './2d'],
  ['zorza.physics.min', './physics'], ['zorza.physics2d.min', './physics2d'],
] as const;
const work = mkdtempSync(join(tmpdir(), 'zorza-standalone-'));
const site = join(work, 'site'), archive = join(work, 'standalone.zip');
try {
  mkdirSync(site);
  for (const [name, subpath] of entries) {
    const entry = manifest.exports[subpath];
    if (!entry?.default?.startsWith('./dist/src/') || !entry.types?.endsWith('.d.ts')) throw new Error(`Missing compiled entry ${subpath}`);
    const meta = join(work, 'meta.json');
    execFileSync(esbuild, [entry.default, '--bundle', '--format=esm', '--platform=browser', '--target=es2022',
      '--legal-comments=inline', `--banner:js=/*! Zorza.js ${manifest.version} | MIT | See LICENSE */`,
      ...name.endsWith('.min') ? ['--minify'] : [], `--outfile=${join(site, name)}.js`, `--metafile=${meta}`,
    ], { cwd: pkg, stdio: 'inherit' });
    const outputs = Object.values<{ imports: unknown[] }>(JSON.parse(readFileSync(meta, 'utf8')).outputs);
    if (outputs.length !== 1 || outputs[0].imports.length) throw new Error(`${name}.js is not self-contained`);
    const target = entry.types.replace(/^\.\/dist\//, './types/').replace(/\.d\.ts$/, '.js');
    writeFileSync(join(site, name + '.d.ts'), `export * from '${target}';\n`);
  }

  // Keep the relative declaration graph intact, including triple-slash WebGPU references.
  const dist = join(pkg, 'dist');
  for (const file of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.d.ts')) continue;
    const source = join(file.parentPath, file.name), target = join(site, 'types', relative(dist, source));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  copyFileSync(join(pkg, 'LICENSE'), join(site, 'LICENSE'));
  // Ship the same cube that tools/check-package.ts type-checks in the installed README.
  const cube = /<!-- first-mesh -->\r?\n\r?\n```js\r?\n([\s\S]*?)\r?\n```/.exec(read('README.md'))?.[1];
  if (!cube?.includes("from 'zorzajs'")) throw new Error('Expected the JavaScript first-mesh example in the package README');
  writeFileSync(join(site, 'main.js'), cube.replace("from 'zorzajs'", "from './zorza.min.js'") + '\n');
  writeFileSync(join(site, 'index.html'), `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zorza.js · Spinning cube</title>
<style>body { margin: 0 } canvas { display: block; width: 100vw; height: 100vh }</style>
<canvas id="view" aria-label="Spinning red cube"></canvas>
<script type="module" src="./main.js"></script>
`);

  // Sorted files and fixed timestamps make two builds from the same package comparable.
  const files = readdirSync(site, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
    .map(f => relative(site, join(f.parentPath, f.name))).sort();
  for (const file of files) utimesSync(join(site, file), 946684800, 946684800);
  execFileSync('zip', ['-qX', archive, '-@'], { cwd: site, input: files.join('\n') + '\n', env: { ...process.env, TZ: 'UTC' } });
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(archive, out, constants.COPYFILE_EXCL);
  console.log(`Built ${out} from zorzajs@${manifest.version} with esbuild ${pin}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
