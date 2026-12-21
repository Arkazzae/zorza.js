// The build the suites serve: the type-stripped engine and suite sources in bench/.out, each competitor's adapter
// bundle made with the vendored esbuild, Zorza's bundle and its split build, and the named engine trees; and the
// sizes of the render bundles for the `bundle` scene.
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from '../build.ts';
import { bundleSizes, largestInputs, splitCensus, type SplitMeta } from '../bench/bundles.ts';
import { hashTree } from './hash-and-load.ts';
import type { BenchOptions } from './options.ts';
import { bytesFmt, type Run } from '../bench/report.ts';
import { TREE_ADAPTER_DIRS, TREE_ADAPTER_ENTRY, treeAdapterEntry, type BenchBuild, type BenchTree } from '../bench/trees.ts';
import {
  BUNDLES, currentBuild, ENGINE_ROOT, engineBuild, engineTrees, OUT, PHYSICS_BUNDLES, QUALITY_BUNDLES, treeOf, VENDOR,
} from './suite-paths.ts';

export async function vendorVersions(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const p of ['three', '@babylonjs/core', '@babylonjs/loaders', 'playcanvas', 'esbuild']) {
    out[p] = JSON.parse(await readFile(join(VENDOR, 'node_modules', p, 'package.json'), 'utf8')).version;
  }
  return out;
}

interface BundleJob { id: string; entry: string; outfile: string; tree?: BenchTree }

/** Where the split build of the Zorza bundle goes (bundles.ts splitCensus): its entry, chunks/ and meta.json. */
function splitDir(tree?: BenchTree): string {
  return join(tree?.output ?? OUT, 'bench', 'bundles', 'zorza-split');
}

function renderBundle(id: string, tree?: BenchTree): BundleJob {
  return {
    id,
    entry: join(OUT, 'bench', 'adapters', `${id}.js`),
    outfile: join(tree?.output ?? OUT, 'bench', 'bundles', `${id}.js`),
    tree,
  };
}

async function buildSuite(parts: { render: boolean; physics: boolean; quality?: boolean; bundle?: boolean }): Promise<{ ms: number; warnings: string[]; bundleBytes: Record<string, number> }> {
  const t0 = performance.now();
  if (!(await stat(join(VENDOR, 'node_modules')).catch(() => null))) throw new Error('bench/.vendor is missing: run sh bench/fetch-vendors.sh');
  // build() prunes everything in outDir it did not emit, so bundles are written after it.
  // Serve the suite sources without mirroring the results archive into every browser build.
  const suites = ['adapters', 'gen', 'geometry', 'harness', 'pages', 'physics', 'physics2d', 'quality', 'render2d', 'shared'];
  // examples/shared: the viewer's demo scenes, which the Zorza adapter draws for `viewer-materials`.
  const r = await build({ root: ENGINE_ROOT, outDir: OUT, dirs: ['src', 'shaders', 'tools/bench', 'examples/shared', ...suites.map(dir => 'bench/' + dir)] });
  const warnings = [...r.warnings];
  const jobs = [
    ...(parts.bundle ? [renderBundle('zorza')] : []),
    ...(parts.render ? BUNDLES : []).map(id => renderBundle(id)),
    ...(parts.physics ? PHYSICS_BUNDLES : []).map(id => ({ id: `physics-${id}`, entry: join(OUT, 'bench', 'physics', 'entries', `${id}.js`), outfile: join(OUT, 'bench', 'bundles', `physics-${id}.js`) })),
    ...(parts.quality ? QUALITY_BUNDLES : []).map(id => ({ id: `quality-${id}`, entry: join(OUT, 'bench', 'quality', 'entries', `${id}.js`), outfile: join(OUT, 'bench', 'bundles', `quality-${id}.js`) })),
  ];
  const bundleBytes = await buildBundles(jobs, warnings);
  if (parts.physics) {
    // Havok's WebAssembly is a separate file, served next to its bundle.
    await writeFile(join(OUT, 'bench', 'bundles', 'HavokPhysics.wasm'), await readFile(join(VENDOR, 'node_modules/@babylonjs/havok/lib/esm/HavokPhysics.wasm')));
  }
  return { ms: Math.round(performance.now() - t0), warnings, bundleBytes };
}

async function buildBundles(jobs: readonly BundleJob[], warnings: string[]): Promise<Record<string, number>> {
  const esbuild = await import(pathToFileURL(join(VENDOR, 'node_modules/esbuild/lib/main.js')).href) as {
    build(o: Record<string, unknown>): Promise<{ warnings: { text: string }[] }>;
  };
  // Zorza's bundles hold its modules as the package ships them (tools/production.ts). Loaded only to build them: the
  // TypeScript compiler it needs is no dependency of merging or reporting.
  const production = jobs.some(j => j.id === 'zorza') ? (await import('../production.ts')).productionPlugin : null;
  const bundleBytes: Record<string, number> = {};
  for (const { id, entry, outfile, tree } of jobs) {
    // Resolve the engines from bench/.vendor only. For three's WebGPU build, bare 'three'
    // (imported by the addons) is the WebGPU entry, as three's own WebGPU examples map it.
    const vendorResolve = {
      name: 'vendor',
      setup(b: { onResolve(o: { filter: RegExp }, cb: (args: { path: string; kind: string; importer: string; pluginData?: unknown }) => unknown): void; resolve(p: string, o: Record<string, unknown>): Promise<unknown> }) {
        if (tree) b.onResolve({ filter: /^\.{1,2}\// }, args => {
          const path = relative(OUT, resolve(dirname(args.importer), args.path));
          if (path.startsWith(`src${sep}`) || path.startsWith(`shaders${sep}`)) return { path: join(tree.output, path) };
        });
        b.onResolve({ filter: /^(three|@babylonjs\/|playcanvas|@dimforge\/|cannon-es|jolt-physics)/ }, async args => {
          if (args.pluginData === 'vendor') return undefined; // our own b.resolve below: let esbuild resolve it
          const path = id.endsWith('three-webgpu') && args.path === 'three' ? 'three/webgpu' : args.path;
          return b.resolve(path, { resolveDir: VENDOR, kind: args.kind, pluginData: 'vendor' });
        });
      },
    };
    if (!(await stat(entry).catch(() => null))) { warnings.push(`${id}: no adapter entry ${relative(ENGINE_ROOT, entry)}`); continue; }
    const plugins = id === 'zorza' && production ? [vendorResolve, production([tree?.output ?? OUT])] : [vendorResolve];
    let res;
    try {
      res = await esbuild.build({
        entryPoints: [entry], outfile,
        bundle: true, format: 'esm', minify: true, target: 'es2022', platform: 'browser', legalComments: 'none',
        // Emscripten builds import node: modules on a Node-only branch.
        external: ['node:*'],
        logLevel: 'silent', plugins, conditions: ['production'],
      });
    } catch (e) { warnings.push(`${id}: bundle failed: ${(e as Error).message.split('\n').slice(0, 3).join(' ')}`); continue; }
    for (const w of res.warnings) warnings.push(`${id}: ${w.text}`);
    bundleBytes[id] = (await stat(outfile)).size;
    // Zorza's bundle is also built with code splitting, as an application bundler that keeps dynamic imports lazy does:
    // the census then counts what a page starting each backend downloads (bundles.ts splitCensus).
    if (id === 'zorza') {
      const outdir = splitDir(tree);
      await rm(outdir, { recursive: true, force: true });
      try {
        const split = await esbuild.build({
          entryPoints: [entry], outdir, absWorkingDir: ENGINE_ROOT, entryNames: '[name]', chunkNames: 'chunks/[name]-[hash]',
          bundle: true, splitting: true, format: 'esm', minify: true, target: 'es2022', platform: 'browser', legalComments: 'none',
          external: ['node:*'], metafile: true,
          logLevel: 'silent', plugins, conditions: ['production'],
        }) as { warnings: { text: string }[]; metafile: SplitMeta };
        for (const w of split.warnings) warnings.push(`${id} (split): ${w.text}`);
        await writeFile(join(outdir, 'meta.json'), JSON.stringify(split.metafile));
      } catch (e) { warnings.push(`${id}: split bundle failed: ${(e as Error).message.split('\n').slice(0, 3).join(' ')}`); }
    }
  }
  return bundleBytes;
}

export async function buildEngineTrees(skip: boolean, bundles: boolean,
  warn: (message: string) => void = console.warn): Promise<void> {
  const isFile = async (path: string): Promise<boolean> => (await stat(path).catch(() => null))?.isFile() === true;
  const isDir = async (path: string): Promise<boolean> => (await stat(path).catch(() => null))?.isDirectory() === true;
  for (const tree of engineTrees.values()) {
    if (!await isFile(join(tree.root, 'src', 'engine.ts'))) throw new Error(`--zorza-tree ${tree.name} does not contain src/engine.ts: ${tree.root}`);
    // The tree's own adapter and what it imports (trees.ts TREE_ADAPTER); a tree without one uses this checkout's.
    tree.ownAdapter = await isFile(join(tree.root, 'bench', 'adapters', 'zorza.ts'));
    const own: string[] = [];
    if (tree.ownAdapter) for (const dir of TREE_ADAPTER_DIRS) if (await isDir(join(tree.root, dir))) own.push(dir);
    if (tree.ownAdapter) {
      const [ours, theirs] = await Promise.all([ENGINE_ROOT, tree.root].map(root => readFile(join(root, 'bench', 'harness', 'adapter.ts'), 'utf8').catch(() => '')));
      if (ours !== theirs) console.warn(`bench: ${tree.name} has another bench/harness/adapter.ts than this checkout: its adapter must still fit this harness`);
    }
    const engineHash = await hashTree(['src', 'shaders', ...own], tree.root);
    const infoFile = join(tree.output, 'build-info.json');
    if (skip) {
      const info = JSON.parse(await readFile(infoFile, 'utf8').catch(() => '{}')) as Partial<BenchBuild>;
      if (info.engineHash !== engineHash || typeof info.builtAt !== 'string') {
        throw new Error(`--skip-build cannot find the current build for ${tree.name} (${engineHash})`);
      }
      tree.build = { engineHash, builtAt: info.builtAt };
    } else {
      const result = await build({ root: tree.root, outDir: tree.output, dirs: ['src', 'shaders', ...own] });
      // build() removes what it did not emit, so the entry and the bundles are written after it.
      if (tree.ownAdapter) {
        await mkdir(join(tree.output, dirname(TREE_ADAPTER_ENTRY)), { recursive: true });
        await writeFile(join(tree.output, TREE_ADAPTER_ENTRY), treeAdapterEntry());
      }
      if (bundles) await buildBundles([renderBundle('zorza', tree)], result.warnings);
      for (const warning of result.warnings) warn(`bench: ${tree.name} build warning: ${warning}`);
      tree.build = { engineHash, builtAt: new Date().toISOString() };
      await writeFile(infoFile, JSON.stringify(tree.build));
    }
    console.error(`bench: ${tree.name} tree ${engineHash}`);
  }
}

export async function measureBundles(engines: readonly string[]): Promise<Run[]> {
  const sizesByFile = new Map<string, Awaited<ReturnType<typeof bundleSizes>>>();
  const runs: Run[] = [];
  for (const engine of engines) {
    if (engine === 'null') continue;
    const tree = treeOf(engine);
    const id = engineBuild(engine.split(':')[0]);
    if (id !== 'zorza' && !BUNDLES.includes(id)) throw new Error(`no render bundle for ${engine}`);
    const file = renderBundle(id, tree).outfile;
    let bundle = sizesByFile.get(file);
    if (bundle === undefined) {
      bundle = await bundleSizes(file).catch((err: Error) => {
        throw new Error(`cannot measure ${engine} bundle at ${file}: ${err.message}. Build with --scenes bundle.`);
      });
      sizesByFile.set(file, bundle);
    }
    // Zorza's split build: the entry, and what a start of each backend downloads (bundles.ts splitCensus).
    let split: unknown;
    if (id === 'zorza') {
      const metaFile = join(splitDir(tree), 'meta.json');
      const meta = JSON.parse(await readFile(metaFile, 'utf8').catch(() => 'null')) as SplitMeta | null;
      if (meta === null) throw new Error(`cannot measure ${engine}'s split bundle: no ${metaFile}. Build with --scenes bundle.`);
      const census = await splitCensus(ENGINE_ROOT, meta, 'bench/adapters/zorza.js');
      split = {
        ...census,
        largest: {
          ...(census.webgpu ? { webgpu: largestInputs(meta, census.webgpu.files) } : {}),
          ...(census.webgl2 ? { webgl2: largestInputs(meta, census.webgl2.files) } : {}),
        },
      };
    }
    runs.push({ engine, scene: 'bundle', width: 0, height: 0, rep: 0, ok: true, bundle, ...(split ? { split } : {}),
      engineTree: tree?.name, ...(tree?.build ?? currentBuild) });
  }
  return runs;
}

export async function buildBench(options: BenchOptions): Promise<string> {
  const { values, suite, doBundles } = options;
  // The engine is built once per suite run; the hash names the src/ + shaders/ that were measured.
  let engineHash = await hashTree(['src', 'shaders']);
  let builtAt = new Date().toISOString();
  if (values['skip-build']) {
    const info = JSON.parse(await readFile(join(OUT, 'build-info.json'), 'utf8').catch(() => '{}'));
    engineHash = info.engineHash ?? `unknown (current tree ${engineHash})`;
    builtAt = info.builtAt ?? '?';
  } else {
    // Only the bundles the chosen suite needs (the type-stripped tree is always built).
    const b = await buildSuite(suite === 'quality' ? { render: false, physics: false, quality: true } : { render: suite !== 'physics', physics: suite !== 'render', bundle: doBundles });
    await writeFile(join(OUT, 'build-info.json'), JSON.stringify({ engineHash, builtAt, bundleBytes: b.bundleBytes }));
    for (const w of b.warnings) console.warn(`bench: build warning: ${w}`);
    console.log(`bench: built in ${b.ms} ms; bundles ${Object.entries(b.bundleBytes).map(([k, v]) => `${k} ${bytesFmt(v)}`).join(', ')}`);
  }
  currentBuild.engineHash = engineHash;
  currentBuild.builtAt = builtAt;
  await buildEngineTrees(!!values['skip-build'], doBundles);
  return engineHash;
}
