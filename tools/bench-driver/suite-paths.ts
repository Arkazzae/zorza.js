// Paths, engine and bundle lists, and the state every part of one benchmark run shares: the named engine trees, the
// build being measured and the Chrome launch options, which tools/bench.ts sets from its command line.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RENDER_COMPARISONS, type GateReport } from '../bench/gate.ts';
import { isZorzaBackendRow, zorzaBackendParams } from '../bench/engines.ts';
import type { WebGlProfile } from '../bench/cross-engine.ts';
import type { BenchBuild, BenchTree } from '../bench/trees.ts';

export const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const BENCH = join(ENGINE_ROOT, 'bench');
// BENCH_OUT moves the build output (e.g. to test changes while a suite run is serving bench/.out).
export const OUT = process.env.BENCH_OUT ? resolve(process.env.BENCH_OUT) : join(BENCH, '.out');
export const DATA = join(BENCH, '.data');
export const VENDOR = join(BENCH, '.vendor');
/** The quality suite's reference models (bench/fetch-models.sh). */
export const MODELS = join(BENCH, '.models');

// `null` is the harness floor and a drift control (same work in every run); Babylon's WebGPU
// engine runs twice: default rendering and snapshot rendering (its documented WebGPU fast path).
// `zorza-webgl2` is the Zorza bundle on forced WebGL 2 (bench/engines.ts), beside the WebGPU `zorza` row.
export const ALL_ENGINES = ['null', 'zorza', 'zorza-webgl2', ...RENDER_COMPARISONS];
export const BUNDLES = ['three-webgpu', 'three-webgl', 'babylon-webgpu', 'babylon-webgl', 'playcanvas-webgpu', 'playcanvas-webgl'];
/** Physics bundles (bench/physics/entries): competitors for the browser runs, and the engine module for its size. */
export const PHYSICS_BUNDLES = ['rapier', 'rapier-simd', 'havok', 'jolt', 'cannon', 'engine-size'];
/**
 * Quality bundles (bench/quality/entries): the two reference engines with their glTF loaders, and
 * three.js's WebGLRenderer, which --references can put in place of one (bench/README.md, Fog).
 */
export const QUALITY_BUNDLES = ['three-webgpu', 'babylon-webgpu', 'three-webgl'];
export const isStreamScene = (value: string): boolean => value.split(':')[0] === 'stream';
export const AA_ENGINES = ['zorza-aa1', 'zorza-aa2', 'zorza-aa3'];

export let engineTrees = new Map<string, BenchTree>();
export function setEngineTrees(trees: Map<string, BenchTree>): void { engineTrees = trees; }
export const treeOf = (engine: string): BenchTree | undefined => engineTrees.get(engine.split(':')[0]);
export const engineBuild = (engine: string, trees = engineTrees): string => AA_ENGINES.includes(engine) || isZorzaBackendRow(engine) || trees.has(engine) ? 'zorza' : engine;
export type GateOptions = { mode: GateReport['mode']; marginsFile?: string; columns?: string[]; platform: 'linux' | 'darwin'; rerun?: string; strict: boolean };

/**
 * Engine and scene names may carry URL parameters after a colon, e.g.
 * `babylon-webgpu:snapshot=fast` or `static10k:merge=0`; the full string is
 * the key in the results.
 */
export function specQuery(engineSpec: string, sceneSpec: string, trees = engineTrees): string {
  const [engine, ep = ''] = engineSpec.split(':');
  const [scene, sp = ''] = sceneSpec.split(':');
  return [`engine=${engineBuild(engine, trees)}`, zorzaBackendParams(engine), `scene=${scene}`, ep, sp].filter(Boolean).join('&');
}

export function benchPageUrl(port: number, engine: string, scene: string, width: number, height: number): string {
  const tree = treeOf(engine);
  const prefix = tree ? `/trees/${tree.name}` : '';
  const stream = tree && isStreamScene(scene) ? `&streamDir=${encodeURIComponent('/stream-assets/' + tree.name)}` : '';
  return `http://127.0.0.1:${port}${prefix}/bench/pages/index.html?${specQuery(engine, scene)}&w=${width}&h=${height}${stream}`;
}

/** Frame counts: both modes stop and photograph frame `shot` before the measured windows. */
export interface Frames { shot: number; cpu: number; gpu: number; heap: number }
export const FULL: Frames = { shot: 180, cpu: 480, gpu: 240, heap: 900 };
export const QUICK: Frames = { shot: 180, cpu: 300, gpu: 150, heap: 900 };

/** The build being measured (engine tree hash and build time), stamped on every run record. */
export const currentBuild: BenchBuild = { engineHash: '?', builtAt: '?' };
export const launchOptions: { when?: string; cpuList?: string; webglProfile?: WebGlProfile } = {};
