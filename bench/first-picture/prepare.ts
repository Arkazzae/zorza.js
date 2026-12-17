// Builds the pages whose time to the first picture bench/first-picture/run.ts measures, from the npm package of this
// tree, as an application meets it:
//   starters     the six generator templates (tools/init/templates.ts) in JavaScript and TypeScript, each a Vite
//                production build with the relative base the generator's build script uses (12 builds);
//   first-frame  the pages of the kinds in tools/check-package.ts FIRST_FRAME_KINDS, built in the same groups as the
//                package check builds them, with the files they fetch beside them (as test/tools/first-frame-loading
//                .test.ts makes them).
//
//   node bench/first-picture/prepare.ts --out <dir>
//
// <dir> gets package/ (tools/build-package.ts), the tarball, vite/ (a project with the tarball, Vite and the pinned
// Rolldown installed) and site/, which run.ts serves. Writes site/workloads.json: each page, its kind and the colour
// the page shows where the canvas has not presented yet.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FIRST_FRAME_KINDS, ROLLDOWN_VERSION, VITE_VERSION, firstFrameGroups } from '../../tools/check-package.ts';
import { starterFiles, templates } from '../../tools/init/templates.ts';
import { encodePng } from '../../tools/png.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { buildPack } from '../../src/pack/build.ts';
import { foliageGlb } from '../gen/compressed-pack.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** A page run.ts measures: its path under site/, what it is, and the page colour around and under an unpresented canvas. */
export interface Workload { name: string; group: 'starter' | 'first-frame'; page: string; background: [number, number, number] }

/** The starters' body colour (#101927); a canvas that has not presented is transparent over it. */
export const STARTER_BACKGROUND: [number, number, number] = [16, 25, 39];
/** The first-frame pages have no style: white. */
export const PAGE_BACKGROUND: [number, number, number] = [255, 255, 255];

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (exit ${r.status}):\n${r.stderr || r.stdout || r.error?.message}`);
  return r.stdout;
}

function main(): void {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  if (!values.out) throw new Error('usage: node bench/first-picture/prepare.ts --out <dir>');
  const out = resolve(values.out);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const started = performance.now();

  run(process.execPath, [join(ROOT, 'tools/build-package.ts'), '--out', join(out, 'package')], ROOT);
  const version = (JSON.parse(readFileSync(join(out, 'package', 'package.json'), 'utf8')) as { version: string }).version;
  run('npm', ['pack', join(out, 'package'), '--pack-destination', out, '--loglevel=error'], out);
  const tarball = join(out, readdirSync(out).find(f => f.endsWith('.tgz'))!);
  const project = join(out, 'vite');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'first-picture', version: '0.0.0', private: true, type: 'module' }));
  run('npm', ['install', tarball, `vite@${VITE_VERSION}`, `rolldown@${ROLLDOWN_VERSION}`, '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--loglevel=error'], project);

  const site = join(out, 'site');
  const builds: { root: string; config: string; outDir: string }[] = [];
  const workloads: Workload[] = [];
  for (const template of templates) {
    for (const lang of ['js', 'ts'] as const) {
      const name = `${template}-${lang}`, root = join(project, 'starters', name);
      mkdirSync(root, { recursive: true });
      for (const [file, text] of Object.entries(starterFiles('demo', template, lang, version))) {
        if (file === 'index.html' || file === `main.${lang}`) writeFileSync(join(root, file), text);
      }
      // The generator's build script: `vite build --base ./`.
      writeFileSync(join(root, 'vite.config.js'), `export default { base: './' };\n`);
      builds.push({ root, config: join(root, 'vite.config.js'), outDir: join(site, 'starters', name) });
      workloads.push({ name: `starter ${name}`, group: 'starter', page: `starters/${name}/index.html`, background: STARTER_BACKGROUND });
    }
  }
  const data = firstFrameData();
  const groups = Object.entries(firstFrameGroups(FIRST_FRAME_KINDS));
  for (const [group, kinds] of groups) {
    const root = join(project, 'first-frame', group);
    mkdirSync(root, { recursive: true });
    for (const kind of kinds) {
      writeFileSync(join(root, `${kind}.html`), `<!doctype html>\n<html><head><meta charset="utf-8"><title>check</title></head>\n<body><canvas></canvas><script type="module" src="./${kind}.js"></script></body></html>\n`);
      writeFileSync(join(root, `${kind}.js`), FIRST_FRAME_KINDS[kind]!.main);
      workloads.push({ name: kind, group: 'first-frame', page: `first-frame/${group}/${kind}.html`, background: PAGE_BACKGROUND });
    }
    const input = Object.fromEntries(kinds.map(kind => [kind, join(root, `${kind}.html`)]));
    writeFileSync(join(root, 'vite.config.js'), `export default { base: './', build: { rolldownOptions: { input: ${JSON.stringify(input)} } } };\n`);
    builds.push({ root, config: join(root, 'vite.config.js'), outDir: join(site, 'first-frame', group) });
  }
  const list = join(project, 'builds.json');
  writeFileSync(list, JSON.stringify({ vite: join(project, 'node_modules', 'vite', 'bin', 'vite.js'), cwd: project, builds }));
  const done = JSON.parse(run(process.execPath, [join(ROOT, 'tools/first-frame-build.ts'), list], project, { ...process.env, NODE_ENV: 'production' })) as { outDir: string; status: number; output: string }[];
  const failed = done.filter(b => b.status !== 0);
  if (failed.length > 0) throw new Error(failed.map(b => `${b.outDir}:\n${b.output}`).join('\n'));
  for (const [group] of groups) for (const [file, bytes] of Object.entries(data)) writeFileSync(join(site, 'first-frame', group, file), bytes);
  writeFileSync(join(site, 'workloads.json'), `${JSON.stringify({ version, workloads }, null, 2)}\n`);
  console.log(`first-picture: ${workloads.length} pages from ${builds.length} Vite builds of zorzajs ${version} in ${((performance.now() - started) / 1000).toFixed(1)} s, in ${site}`);
}

/** The files the first-frame pages fetch, as test/tools/first-frame-loading.test.ts writes them. */
function firstFrameData(): Record<string, Uint8Array> {
  const png = encodePng({ width: 4, height: 4, rgba: new Uint8Array(64).fill(200) });
  const foliage = [{ file: 'foliage.glb', bytes: foliageGlb() }];
  return {
    'albedo.png': png,
    'sprite.png': png,
    // One 4 × 4 block of each family the blocks page may pick.
    'bark-bc.bin': new Uint8Array(16),
    'bark-astc.bin': new Uint8Array(16),
    'bark-etc2.bin': new Uint8Array(16),
    'level.bin': buildPack(foliage, { codecs: nodeCodecs }).bytes,
    'level-bc.bin': buildPack(foliage, { compress: ['bc'], codecs: nodeCodecs }).bytes,
    'irradiance.bin': new Uint8Array(new Float32Array(2 * 2 * 2 * 6 * 3).fill(0.36).buffer),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
