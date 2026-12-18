// The modules each reference start of the package has live, for the start barrels (tools/start-barrels.ts). Which code
// of a start is live is a fact of tree shaking that the import graph does not hold: a module that a start reaches
// statically can still be used by a lazy feature alone. A barrel that listed such a module would move it into the start
// of every stage that imports through the barrel. So the package build lists in a barrel only the modules this file
// names as live in every reference start that loads the barrel's root.
//
// The reference starts are what the first frame of a plain scene loads on each 3D backend (the "scene" kind of
// tools/check-package.ts) and what a 2D engine loads to draw one frame on each backend. Each is bundled by esbuild
// against the package built without barrels (so the list does not depend on what it feeds), and its files are those of
// the page's entry and of the start's dynamic imports, each with its static imports.
//
//   node tools/start-live.ts [--check] [--esbuild <path of esbuild's lib/main.js>]
//   node tools/start-live.ts --files <package dir> [--write-ceiling] [--esbuild <path>]
//
// The first writes tools/start-live.json, which tools/build-package.ts reads. With --check it writes nothing, names
// each module that differs from the committed list and exits 1: a step of the package job in
// .github/workflows/contributions.yml.
// A stage that moves code between a start and a lazy module does not have to commit the new list: whoever merges into
// dev runs the command, as with docs/reference/errors.md. A module that a stale list lets into a start shows in the
// start and first-frame limits of tools/check-package.ts.
// The second (run by tools/check-package.ts) bundles the reference starts against a built package, barrels and all,
// counts the files of each and holds the counts under tools/esbuild-start-ceiling.json (START_FILES_CEILING); it also
// evaluates each start's files in a fresh Node process in the order the page loads them, so a barrel cannot leave a
// module reading one that has not run.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readLiveStarts, START_LIVE_COMMAND, START_LIVE_ESBUILD, START_LIVE_FILE, type LiveStarts } from './start-barrels.ts';

const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Esbuild {
  version: string;
  build(o: Record<string, unknown>): Promise<{ warnings: { text: string }[]; metafile: Metafile }>;
}
interface Metafile {
  inputs: Record<string, { imports: { path: string; kind: string }[] }>;
  outputs: Record<string, { entryPoint?: string; imports: { path: string; kind: string }[]; inputs: Record<string, { bytesInOutput: number }> }>;
}

/** A reference start: the page's script and the package sources its start imports dynamically. */
interface ReferenceStart { readonly main: string; readonly dynamic: readonly string[] }

const page2d = (backend: string): string => `import { createEngine2D } from 'zorzajs/2d';
async function main() {
  const engine = await createEngine2D(document.querySelector('canvas'), { backend: '${backend}' });
  const scene = engine.createScene({ spriteCapacity: 4, clearColor: [0, 0, 0] });
  const texture = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 128, 0, 255]) });
  scene.addSprite({ texture, x: 0, y: 0, width: 16, height: 16 });
  engine.render(scene, engine.createCamera({ x: 0, y: 0 }));
}
main();
`;

/** The reference starts by name. The 3D ones are the first frame of check-package's "scene" kind. */
export async function referenceStarts(): Promise<Record<string, ReferenceStart>> {
  const { FIRST_FRAME_KINDS } = await import('./check-package.ts');
  const scene = FIRST_FRAME_KINDS.scene!;
  const backend3d = (b: string): string => scene.main.replace('await createEngine(canvas)', `await createEngine(canvas, { backend: '${b}' })`);
  return {
    '3d-webgpu': { main: backend3d('webgpu'), dynamic: scene.imports.webgpu!.flat() },
    '3d-webgl2': { main: backend3d('webgl2'), dynamic: scene.imports.webgl2!.flat() },
    '2d-webgpu': { main: page2d('webgpu'), dynamic: ['src/gpu/gpu.ts', 'src/2d/webgpu.ts'] },
    '2d-webgl2': { main: page2d('webgl2'), dynamic: ['src/2d/webgl2.ts'] },
  };
}

const posixPath = (p: string): string => p.split(sep).join('/');
/** A metafile input as a path of the package (`dist/src/a.js`), or null for the page. */
const packagePath = (input: string): string | null => {
  const at = posixPath(input).lastIndexOf('/dist/');
  return at < 0 ? null : posixPath(input).slice(at + 1);
};

/** One reference start bundled: the build's metafile and the start's files (output paths), the page's entry first. */
interface BundledStart { readonly name: string; readonly start: ReferenceStart; readonly metafile: Metafile; readonly entry: string; readonly dynamic: readonly string[]; readonly files: ReadonlySet<string> }

/**
 * Bundles each reference start against the package in `packageDir` as an application would: esbuild with code
 * splitting, minified, in a project whose node_modules/zorzajs is the package. With `write` the files are written
 * under the project, which `use` gets; it is removed afterwards.
 */
async function bundleStarts<T>(packageDir: string, esbuild: Esbuild, write: boolean, use: (project: string, starts: BundledStart[]) => Promise<T>): Promise<T> {
  if (esbuild.version !== START_LIVE_ESBUILD) throw new Error(`start-live: esbuild ${esbuild.version}, not ${START_LIVE_ESBUILD}`);
  const project = await mkdtemp(join(tmpdir(), 'zorza-start-live-'));
  try {
    await mkdir(join(project, 'node_modules'));
    await symlink(resolve(packageDir), join(project, 'node_modules', 'zorzajs'), 'dir');
    await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'zorza-start-live', private: true, type: 'module' }));
    const starts: BundledStart[] = [];
    for (const [name, start] of Object.entries(await referenceStarts())) {
      await writeFile(join(project, `${name}.js`), start.main);
      const { metafile, warnings } = await esbuild.build({
        entryPoints: { app: join(project, `${name}.js`) }, outdir: join(project, 'out', name), absWorkingDir: project, write,
        bundle: true, splitting: true, minify: true, treeShaking: true, format: 'esm', target: 'es2022', platform: 'browser',
        metafile: true, logLevel: 'silent',
      });
      if (warnings.length > 0) throw new Error(`start-live: esbuild warned on ${name}: ${warnings.map(w => w.text).join('; ')}`);
      const outputs = metafile.outputs;
      const entry = Object.keys(outputs).find(k => outputs[k]!.entryPoint !== undefined && packagePath(outputs[k]!.entryPoint!) === null)!;
      const dynamic = start.dynamic.map(source => {
        const target = `dist/${source.replace(/\.ts$/, '.js')}`;
        const key = Object.keys(outputs).find(k => outputs[k]!.entryPoint !== undefined && packagePath(outputs[k]!.entryPoint!) === target);
        if (key === undefined) throw new Error(`start-live: ${name} has no dynamic import of ${target}`);
        return key;
      });
      const files = new Set<string>();
      for (let todo = [entry, ...dynamic], k = todo.pop(); k !== undefined; k = todo.pop()) {
        if (files.has(k)) continue;
        files.add(k);
        for (const i of outputs[k]!.imports) if (i.kind === 'import-statement') todo.push(i.path);
      }
      starts.push({ name, start, metafile, entry, dynamic, files });
    }
    return await use(project, starts);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

/** The live modules of each reference start of the package in `packageDir`, which must have no barrels. */
export async function liveStarts(packageDir: string, esbuild: Esbuild): Promise<LiveStarts> {
  if (existsSync(join(packageDir, 'dist', 'barrels'))) throw new Error(`start-live: ${packageDir} has barrels; build the package without them`);
  return await bundleStarts(packageDir, esbuild, false, async (project, bundled) => {
    const starts: Record<string, { loaded: string[]; live: string[] }> = {};
    for (const { name, start, metafile, files } of bundled) {
      // Loaded: the modules the page and the dynamic imports reach through static imports, taken from the input graph,
      // because a module with no code of its own (a file of re-exports such as the package's index) is in no output.
      // Live: the modules with code in the start's files.
      const inputs = metafile.inputs;
      const inputOf = new Map(Object.keys(inputs).map(k => [packagePath(k) ?? k, k]));
      const loaded = new Set<string>(), live = new Set<string>();
      const seen = new Set<string>();
      const from = [join(project, `${name}.js`), ...start.dynamic.map(s => `dist/${s.replace(/\.ts$/, '.js')}`)]
        .map(p => inputOf.get(p) ?? inputOf.get(relative(project, p)) ?? p);
      for (let todo = [...from], k = todo.pop(); k !== undefined; k = todo.pop()) {
        if (seen.has(k)) continue;
        if (inputs[k] === undefined) throw new Error(`start-live: ${name}: ${k} is not an input of the build`);
        seen.add(k);
        const p = packagePath(k);
        if (p !== null) loaded.add(p);
        for (const i of inputs[k]!.imports) if (i.kind === 'import-statement') todo.push(i.path);
      }
      for (const k of files) {
        for (const [input, { bytesInOutput }] of Object.entries(metafile.outputs[k]!.inputs)) {
          const p = packagePath(input);
          if (p === null || bytesInOutput === 0) continue;
          if (!loaded.has(p)) throw new Error(`start-live: ${name}: ${p} has code in a start file but no static import reaches it`);
          live.add(p);
        }
      }
      starts[name] = { loaded: [...loaded].sort(), live: [...live].sort() };
    }
    return { starts };
  });
}

/** What startFiles found for one reference start: its file count and, when its files did not evaluate, why. */
export interface StartFiles { readonly files: number; readonly evaluation: string | null }

/**
 * The number of files each reference start of the package in `packageDir` loads under esbuild, and whether those
 * files evaluate in a fresh Node process in the order the page loads them: the page's static imports, then each
 * dynamic import of the start. A start whose modules a barrel reordered so that one reads another before it has run
 * fails there. The page's own script, which needs a browser, is not run.
 */
export async function startFiles(packageDir: string, esbuild: Esbuild): Promise<Record<string, StartFiles>> {
  return await bundleStarts(packageDir, esbuild, true, async (project, bundled) => {
    const out: Record<string, StartFiles> = {};
    for (const { name, metafile, entry, dynamic, files } of bundled) {
      const order = [...metafile.outputs[entry]!.imports.filter(i => i.kind === 'import-statement').map(i => i.path), ...dynamic];
      const script = join(project, `evaluate-${name}.js`);
      await writeFile(script, order.map(p => `await import(${JSON.stringify(pathToFileURL(join(project, p)).href)});\n`).join(''));
      const r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
      out[name] = { files: files.size, evaluation: r.status === 0 ? null : (r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n').slice(0, 6).join('\n') };
    }
    return out;
  });
}

/**
 * The committed ceiling on the files of each reference start under esbuild; it only moves down (--write-ceiling). Between
 * releases it keeps four files of headroom over the measured count, because stages add lazy modules; it is lowered to
 * the measured figures at release time, as the byte ceilings are.
 */
export const START_FILES_CEILING = 'tools/esbuild-start-ceiling.json';

/**
 * The outcome of the file counts against the ceiling: problems (a start above its ceiling, or one whose files did not
 * evaluate) and, with `write`, the lowered ceiling to write. A ceiling is never raised.
 */
export function startFilesProblems(ceiling: Record<string, number> | null, measured: Record<string, StartFiles>): { problems: string[]; lower: Record<string, number> | null } {
  const problems: string[] = [];
  let lowered = false;
  const next: Record<string, number> = {};
  for (const [name, m] of Object.entries(measured)) {
    if (m.evaluation !== null) problems.push(`${name}: its files do not evaluate in the order the page loads them:\n    ${m.evaluation.replaceAll('\n', '\n    ')}`);
    const limit = ceiling?.[name];
    if (limit === undefined) { problems.push(`${name}: ${START_FILES_CEILING} has no ceiling for it`); continue; }
    if (m.files > limit) problems.push(`${name}: ${m.files} files under esbuild ${START_LIVE_ESBUILD}, above the ceiling of ${limit}`);
    if (m.files < limit) lowered = true;
    next[name] = Math.min(limit, m.files);
  }
  return { problems, lower: lowered ? next : null };
}

/** Loads esbuild's JavaScript API from `main` (its lib/main.js), by default the one in bench/.vendor. */
export async function loadEsbuild(main = join(ENGINE_ROOT, 'bench', '.vendor', 'node_modules', 'esbuild', 'lib', 'main.js')): Promise<Esbuild> {
  if (!existsSync(main)) throw new Error(`start-live: no esbuild at ${main} (sh bench/fetch-vendors.sh, or --esbuild <lib/main.js>)`);
  return await import(pathToFileURL(main).href) as Esbuild;
}

/** The list for the repository at `root`: its package built without barrels, its reference starts bundled. */
export async function currentLiveStarts(root: string, esbuild: Esbuild): Promise<LiveStarts> {
  const { buildPackage } = await import('./build-package.ts');
  const out = await mkdtemp(join(tmpdir(), 'zorza-start-live-package-'));
  try {
    await buildPackage({ root, outDir: out, barrels: false });
    return await liveStarts(out, esbuild);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

/** The file's text for a list: one module per line, so a change reads as a diff of module names. */
export function formatLiveStarts(list: LiveStarts): string {
  return `${JSON.stringify(list, null, 2)}\n`;
}

/** What differs between the committed list and a measured one: per start, each module that is in one and not the other. */
export function liveStartsDiff(committed: LiveStarts | null, measured: LiveStarts): string[] {
  const out: string[] = [];
  if (committed === null) return [`${START_LIVE_FILE} is missing`];
  for (const name of new Set([...Object.keys(committed.starts), ...Object.keys(measured.starts)])) {
    const a = committed.starts[name], b = measured.starts[name];
    if (a === undefined || b === undefined) { out.push(`${name}: ${a === undefined ? 'not in' : 'only in'} ${START_LIVE_FILE}`); continue; }
    for (const field of ['loaded', 'live'] as const) {
      const was = new Set(a[field]), now = new Set(b[field]);
      for (const m of now) if (!was.has(m)) out.push(`${name}: ${m} is now ${field}`);
      for (const m of was) if (!now.has(m)) out.push(`${name}: ${m} is no longer ${field}`);
    }
  }
  return out;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: {
    check: { type: 'boolean', default: false }, esbuild: { type: 'string' }, files: { type: 'string' }, 'write-ceiling': { type: 'boolean', default: false },
  } });
  const esbuild = await loadEsbuild(values.esbuild);
  if (values.files !== undefined) {
    const path = join(ENGINE_ROOT, START_FILES_CEILING);
    const ceiling = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, number> : null;
    const measured = await startFiles(values.files, esbuild);
    const { problems, lower } = startFilesProblems(ceiling, measured);
    const counts = Object.entries(measured).map(([n, m]) => `${n} ${m.files}`).join(', ');
    if (problems.length > 0) { console.error(`start-live: files of the reference starts under esbuild (${counts}):\n  ${problems.join('\n  ')}`); return 1; }
    if (lower !== null && values['write-ceiling']) {
      await writeFile(path, `${JSON.stringify(lower, null, 2)}\n`);
      console.log(`start-live: files ${counts}, evaluated in Node; wrote ${START_FILES_CEILING}`);
    } else {
      console.log(`start-live: files ${counts}, evaluated in Node${lower === null ? '' : `; lower ${START_FILES_CEILING} with --write-ceiling`}`);
    }
    return 0;
  }
  const measured = await currentLiveStarts(ENGINE_ROOT, esbuild);
  if (values.check) {
    const diff = liveStartsDiff(readLiveStarts(ENGINE_ROOT), measured);
    if (diff.length === 0) { console.log(`start-live: ${START_LIVE_FILE} is current`); return 0; }
    console.error(`start-live: ${START_LIVE_FILE} is stale; run ${START_LIVE_COMMAND}\n  ${diff.join('\n  ')}`);
    return 1;
  }
  await writeFile(join(ENGINE_ROOT, START_LIVE_FILE), formatLiveStarts(measured));
  const counts = Object.entries(measured.starts).map(([n, s]) => `${n} ${s.live.length} live of ${s.loaded.length}`).join(', ');
  console.log(`start-live: wrote ${relative(process.cwd(), join(ENGINE_ROOT, START_LIVE_FILE))} (${counts})`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main().then(code => { process.exitCode = code; });
