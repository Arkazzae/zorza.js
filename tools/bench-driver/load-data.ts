// Assets of the generated scenes: the ~50 MB load scene (its GLB and the packs Zorza loads, made once per generator
// version), its KTX2 variant and the packs of each named tree, the glass and stream scenes' assets, and the cold-load
// cells (the file each engine loads and its asset sizes).
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAC_RELEASE_MANIFEST, type LoadScene } from '../bench/gate.ts';
import { hashTree } from './hash-and-load.ts';
import type { BenchOptions } from './options.ts';
import { encodePng } from '../bench/png.ts';
import { bytesFmt } from '../bench/report.ts';
import type { LoadSpec } from './run-cell.ts';
import { coldRows, type BenchTree } from '../bench/trees.ts';
import { BENCH, BUNDLES, DATA, ENGINE_ROOT, engineBuild, engineTrees, isStreamScene, OUT, VENDOR } from './suite-paths.ts';

interface LoadData { glb: string; packs: string[]; bytes: Record<string, number>; ktx2?: string }

export async function prepareLoadData(): Promise<LoadData> {
  const gen = await import(pathToFileURL(join(BENCH, 'gen', 'load-glb.ts')).href) as { writeLoadScene(dir: string): Promise<{ combined: string; parts: string[]; groups: string[][] }>; GENERATOR_VERSION: string };
  const stamp = join(DATA, 'version.txt');
  const have = await readFile(stamp, 'utf8').catch(() => '');
  const packDir = join(DATA, 'packs');
  if (have.trim() !== gen.GENERATOR_VERSION) {
    await rm(packDir, { recursive: true, force: true });
    const r = await gen.writeLoadScene(DATA);
    const args = [join(ENGINE_ROOT, 'tools', 'pack.ts'), '--out-dir', packDir];
    r.groups.forEach((g, i) => args.push('--group', `load-${i}`, ...g));
    const pack = spawnSync(process.execPath, args, { encoding: 'utf8' });
    if (pack.status !== 0) throw new Error(`tools/pack.ts failed:\n${pack.stdout}\n${pack.stderr}`);
    await writeFile(join(DATA, 'pack-log.txt'), pack.stdout + pack.stderr);
    await writeFile(stamp, gen.GENERATOR_VERSION);
  }
  const bytes: Record<string, number> = {};
  bytes['load.glb'] = (await stat(join(DATA, 'load.glb'))).size;
  const packs = (await readdir(packDir)).filter(f => f.endsWith('.bin')).sort();
  for (const f of packs) bytes[`packs/${f}`] = (await stat(join(packDir, f))).size;
  return { glb: '/data/load.glb', packs: packs.map(f => `/data/packs/${f}`), bytes };
}

export async function prepareLoadVariant(engines: readonly string[], data: LoadData): Promise<void> {
  if (!engines.some(engine => BUNDLES.includes(engine.split(':')[0]))) return;
  const { prepareKtx2Decoders, prepareKtx2LoadAsset } = await import(pathToFileURL(join(BENCH, 'gen', 'load-ktx2.ts')).href);
  await prepareKtx2Decoders(VENDOR, OUT, engines);
  const file = await prepareKtx2LoadAsset(DATA);
  data.ktx2 = `/data/${file}`;
  data.bytes[file] = (await stat(join(DATA, file))).size;
}

export function loadFile(scene: LoadScene, engine: string, data: LoadData, packs?: string): string {
  if (engineBuild(engine.split(':')[0]) === 'zorza') return packs ?? data.packs.join(',');
  if (scene !== 'load:ktx2' || engine === 'null') return data.glb;
  if (!data.ktx2) throw new Error(`missing KTX2 load data for ${engine}`);
  return data.ktx2;
}

async function loadAssetSizes(file: string): Promise<Record<string, number>> {
  return Object.fromEntries(await Promise.all(file.split(',').map(async url => {
    const path = url.slice('/data/'.length);
    return [path, (await stat(join(DATA, path))).size];
  })));
}

export async function prepareTreeLoadData(tree: Pick<BenchTree, 'name' | 'root'>): Promise<string> {
  const parts = (await readdir(DATA)).filter(name => /^load-part\d+\.glb$/.test(name)).sort();
  if (!parts.length) throw new Error('no generated load-scene GLBs found');
  const packTreeHash = await hashTree(['src', 'tools'], tree.root);
  const relativeDir = `tree-packs/${packTreeHash}`;
  const packDir = join(DATA, relativeDir);
  await mkdir(packDir, { recursive: true });
  const files = parts.map((_, index) => `load-${index}.bin`);
  const assetVersion = await readFile(join(DATA, 'version.txt'), 'utf8');
  const marker = join(packDir, 'version.txt');
  const complete = await readFile(marker, 'utf8').catch(() => '');
  if (complete !== assetVersion || !(await Promise.all(files.map(name => stat(join(packDir, name)).catch(() => null)))).every(file => file?.size)) {
    const args = [join(tree.root, 'tools', 'pack.ts'), '--out-dir', packDir];
    parts.forEach((name, index) => args.push('--group', `load-${index}`, join(DATA, name)));
    const pack = spawnSync(process.execPath, args, { encoding: 'utf8' });
    if (pack.status !== 0) throw new Error(`${tree.name} packer failed:\n${pack.error?.message ?? pack.stderr}`);
    await writeFile(marker, assetVersion);
  }
  return files.map(name => `/data/${relativeDir}/${name}`).join(',');
}

/** Pack once per checkout. A row keeps its full name for scheduling, URLs and reports. */
export async function coldPacks(engines: readonly string[], trees = engineTrees, prepare = prepareTreeLoadData): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const packed = new Map<string, string>();
  if (!trees.size) return files;
  for (const engine of engines) {
    const base = engine.split(':')[0];
    if (engineBuild(base, trees) !== 'zorza') continue;
    const tree = trees.get(base) ?? { name: 'zorza', root: ENGINE_ROOT };
    if (!packed.has(tree.name)) packed.set(tree.name, await prepare(tree));
    files.set(engine, packed.get(tree.name)!);
  }
  return files;
}

export async function prepareSceneAssets(options: BenchOptions): Promise<void> {
  const { values, suite, hasGlass, hasStream } = options;
  if ((suite === 'render' || suite === 'all') && (hasGlass || values.probe?.split(',')[1]?.split(':')[0] === 'glass')) {
    const { prepareGlassData } = await import(pathToFileURL(join(BENCH, 'gen', 'glass-glb.ts')).href);
    await prepareGlassData(join(OUT, 'glass-assets'), join(ENGINE_ROOT, 'tools', 'pack.ts'), encodePng);
  }
  if ((suite === 'render' || suite === 'all') && (hasStream || isStreamScene(values.probe?.split(',')[1] ?? ''))) {
    const { prepareStreamData } = await import(pathToFileURL(join(BENCH, 'gen', 'stream-glb.ts')).href);
    const directory = join(OUT, 'stream-assets');
    const packers = [{ directory, packer: join(ENGINE_ROOT, 'tools', 'pack.ts') }];
    for (const tree of engineTrees.values()) {
      packers.push({ directory: join(directory, tree.name), packer: join(tree.root, 'tools', 'pack.ts') });
    }
    await prepareStreamData(directory, packers);
  }
}

export type LoadCells = Map<LoadScene, Map<string, Pick<LoadSpec, 'file' | 'assets'>>>;

export async function planLoadCells(options: BenchOptions): Promise<{ loadEngines: string[]; loadCells: LoadCells }> {
  const { doLoad, defaultReleaseRows, releaseRows, engines, doKtx2, loadScenes, loadReps } = options;
  const loadEngines = doLoad ? coldRows(defaultReleaseRows ? releaseRows(MAC_RELEASE_MANIFEST.coldEngines) : engines, engineTrees) : [];
  const loadCells = new Map<LoadScene, Map<string, Pick<LoadSpec, 'file' | 'assets'>>>();
  if (doLoad) {
    const loadData = await prepareLoadData();
    if (doKtx2) await prepareLoadVariant(loadEngines, loadData);
    const alternateLoads = await coldPacks(loadEngines);
    const sizesByFile = new Map<string, Record<string, number>>();
    for (const scene of loadScenes) {
      const cells = new Map<string, Pick<LoadSpec, 'file' | 'assets'>>();
      for (const engine of loadEngines) {
        const file = loadFile(scene, engine, loadData, alternateLoads.get(engine));
        if (engine !== 'null' && !sizesByFile.has(file)) sizesByFile.set(file, await loadAssetSizes(file));
        cells.set(engine, { file, assets: engine === 'null' ? {} : sizesByFile.get(file)! });
      }
      loadCells.set(scene, cells);
    }
    console.log(`bench: load data ${Object.entries(loadData.bytes).map(([k, v]) => `${k} ${bytesFmt(v)}`).join(', ')}`);
    console.log(`bench: ${loadReps} cold launch(es) per engine, scene and resolution`);
  }
  return { loadEngines, loadCells };
}
