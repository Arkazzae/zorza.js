// One physics run in Node, printed as JSON (tools/bench.ts --suite physics
// spawns one process per run, so module load and WebAssembly instantiation
// are measured cold every time).
//
//   node --expose-gc bench/physics/node-run.ts --engine rapier --scene pile1000 [--settings '{"iterations":2}'] [--heap]
//
// --heap: build pile1000, run 300 warm-up steps, then measure JS heap and
// ArrayBuffer (WebAssembly memory) growth over 2,000 steps between forced GCs.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runScene, type PhysicsAdapter, type Settings } from './runner.ts';
import { buildPhysicsScene } from './scenes.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(HERE, '..', '.vendor', 'node_modules');
const vendor = (p: string): Promise<any> => import(pathToFileURL(join(VENDOR, p)).href);

export const PHYSICS_ENGINES = ['engine', 'rapier', 'rapier-simd', 'havok', 'jolt', 'cannon'] as const;

async function load(id: string): Promise<PhysicsAdapter> {
  switch (id) {
    case 'engine': return (await import('./adapters/engine.ts')).createAdapter();
    case 'rapier': return (await import('./adapters/rapier.ts')).createRapierAdapter((await vendor('@dimforge/rapier3d-compat/dist/rapier.mjs')).default, 'rapier');
    case 'rapier-simd': return (await import('./adapters/rapier.ts')).createRapierAdapter((await vendor('@dimforge/rapier3d-simd-compat/dist/rapier.mjs')).default, 'rapier-simd');
    case 'havok': {
      const wasmBinary = readFileSync(join(VENDOR, '@babylonjs/havok/lib/esm/HavokPhysics.wasm'));
      return (await import('./adapters/havok.ts')).createHavokAdapter((await vendor('@babylonjs/havok/lib/esm/HavokPhysics_es.js')).default, { wasmBinary });
    }
    case 'jolt': return (await import('./adapters/jolt.ts')).createJoltAdapter((await vendor('jolt-physics/dist/jolt-physics.wasm-compat.js')).default);
    case 'cannon': return (await import('./adapters/cannon.ts')).createCannonAdapter(await vendor('cannon-es/dist/cannon-es.js'));
    default: throw new Error(`unknown physics engine ${id}`);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { engine: { type: 'string' }, scene: { type: 'string' }, settings: { type: 'string', default: '{}' }, heap: { type: 'boolean', default: false } } });
  const settings = JSON.parse(values.settings) as Settings;
  const t0 = performance.now();
  const adapter = await load(values.engine!);
  const t1 = performance.now();
  await adapter.init();
  const t2 = performance.now();
  const gc = (globalThis as { gc?: () => void }).gc;
  if (values.heap) {
    const scene = buildPhysicsScene('pile1000');
    adapter.build(scene, settings);
    // Warm-up (pile settling, JIT tiers) so the window measures steady state, not code objects.
    for (let i = 0; i < 300; i++) adapter.step();
    gc?.(); gc?.();
    const m0 = process.memoryUsage();
    for (let i = 0; i < 2000; i++) adapter.step();
    const m1 = process.memoryUsage();
    gc?.(); gc?.();
    const m2 = process.memoryUsage();
    process.stdout.write(JSON.stringify({
      engine: adapter.id, heap: true, steps: 2000, gcAvailable: !!gc,
      heapGrowthBytes: m2.heapUsed - m0.heapUsed, heapPeakDeltaBytes: m1.heapUsed - m0.heapUsed,
      arrayBufferGrowthBytes: m2.arrayBuffers - m0.arrayBuffers, externalGrowthBytes: m2.external - m0.external, rssGrowthBytes: m2.rss - m0.rss,
    }) + '\n');
    return;
  }
  const r = runScene(adapter, values.scene!, settings);
  process.stdout.write(JSON.stringify({ ...r, loadMs: t1 - t0, initMs: t2 - t1, timeToFirstStepMs: (t2 - t0) + r.buildMs + r.firstStepMs }) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
