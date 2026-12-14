// One physics run in Node, printed as JSON (tools/bench.ts --suite physics
// spawns one process per run, so module load and WebAssembly instantiation
// are measured cold every time).
//
//   node --expose-gc bench/physics/node-run.ts --engine rapier --scene pile1000 [--settings '{"iterations":2}'] [--seed N] [--steps N] [--heap | --analyze | --probe-geometry]
//
// --steps: limit a diagnostic to a scene prefix that includes every spawn.
// A partial run has complete=false and cannot qualify or enter a timing report.
// --heap: build pile1000, run 300 warm-up steps, then measure JS heap and
// ArrayBuffer (WebAssembly memory) growth over 2,000 steps between forced GCs.
// --analyze: the settle analysis of the scene (runner.ts analyzeScene: poses
// after every step, sleep, rest, impacts, lost bodies, residual overlap).
// --probe-geometry: how far a resting contact sinks below the nominal shapes:
// a plate resting flat on three box faces (the solver's penetration tolerance
// alone), on three upward box corners and on three upward thin-cylinder rims
// (tolerance plus any rounding of the collision shape).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeScene, runScene, type PhysicsAdapter, type Settings } from './runner.ts';
import type { PBody, PScene } from './scenes.ts';
import { buildPhysicsScene } from './scenes.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(HERE, '..', '.vendor', 'node_modules');
const vendor = (p: string): Promise<any> => import(pathToFileURL(join(VENDOR, p)).href);

export const PHYSICS_ENGINES = ['engine', 'rapier', 'rapier-simd', 'havok', 'jolt', 'cannon'] as const;

export async function loadPhysicsAdapter(id: string): Promise<PhysicsAdapter> {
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
  const { values } = parseArgs({ options: { steps: { type: 'string' }, engine: { type: 'string' }, scene: { type: 'string' }, settings: { type: 'string', default: '{}' }, heap: { type: 'boolean', default: false }, seed: { type: 'string', default: '1' }, analyze: { type: 'boolean', default: false }, diagnostics: { type: 'boolean', default: false }, 'pair-motion': { type: 'boolean', default: false }, 'probe-geometry': { type: 'boolean', default: false } } });
  const steps = values.steps === undefined ? undefined : Number(values.steps);
  if (steps !== undefined && (values.heap || values['probe-geometry'])) throw new Error('--steps requires a scene run');
  const settings = JSON.parse(values.settings) as Settings;
  const t0 = performance.now();
  const adapter = await loadPhysicsAdapter(values.engine!);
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
  if (values.analyze) {
    const diagnostics = values['pair-motion'] ? 'pairs' : values.diagnostics ? 'phases' : undefined;
    process.stdout.write(JSON.stringify(analyzeScene(adapter, values.scene!, settings, Number(values.seed), diagnostics, steps)) + '\n');
    return;
  }
  if (values['probe-geometry']) {
    process.stdout.write(JSON.stringify({ engine: adapter.id, ...probeGeometry(adapter, settings) }) + '\n');
    return;
  }
  const r = runScene(adapter, values.scene!, settings, Number(values.seed), steps);
  process.stdout.write(JSON.stringify({ ...r, loadMs: t1 - t0, initMs: t2 - t1, timeToFirstStepMs: (t2 - t0) + r.buildMs + r.firstStepMs }) + '\n');
}

/**
 * A plate resting on three static features: box faces (0.5 m boxes standing normally), box corners
 * (boxes standing on a vertex) and thin-cylinder rims (cylinders tilted 45°). On the nominal shapes
 * the plate rests at the feature's top. On the faces, how far it sinks is the solver's penetration
 * tolerance alone; on corners and rims a rounded collision shape adds to it.
 */
function probeGeometry(a: PhysicsAdapter, settings: Settings): Record<string, number> {
  const out: Record<string, number> = {};
  // Rotation taking (1,1,1)/√3 onto +y: a box standing on a corner, another corner on top.
  const d = 1 / Math.sqrt(3), ax = [-d, 0, d], l = Math.hypot(ax[0], ax[1], ax[2]), ang = Math.acos(d);
  const corner: [number, number, number, number] = [(ax[0] / l) * Math.sin(ang / 2), 0, (ax[2] / l) * Math.sin(ang / 2), Math.cos(ang / 2)];
  const rim: [number, number, number, number] = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
  for (const kind of ['boxFace', 'boxCorner', 'cylinderRim'] as const) {
    const box = kind !== 'cylinderRim', face = kind === 'boxFace';
    const spread = box ? 0.8 : 0.06, plateH = box ? 0.05 : 0.002, plateHalf = box ? 1.2 : 0.1;
    const top = face ? 0.25 : box ? Math.sqrt(3) * 0.25 : 0.0195 * Math.SQRT1_2 + 0.00165 * Math.SQRT1_2;
    const bodies: PBody[] = [];
    for (const [x, z] of [[1, 0], [-0.5, 0.866], [-0.5, -0.866]]) {
      bodies.push(box ? { shape: { kind: 'box', hx: 0.25, hy: 0.25, hz: 0.25 }, dynamic: false, p: [x * spread, 0, z * spread], q: face ? [0, 0, 0, 1] : corner, mass: 0 }
        : { shape: { kind: 'cylinder', r: 0.0195, hh: 0.00165 }, dynamic: false, p: [x * spread, 0, z * spread], q: rim, mass: 0 });
    }
    bodies.push({ shape: { kind: 'box', hx: plateHalf, hy: plateH, hz: plateHalf }, dynamic: true, p: [0, top + plateH + 0.001, 0], q: [0, 0, 0, 1], mass: box ? 10 : 0.05 });
    const scene: PScene = { name: `probe-${kind}`, bodies, joints: [], steps: 240, rays: null, watch: [], friction: 0.5, restitution: 0, check: 'none' };
    a.build(scene, settings);
    for (let s = 0; s < scene.steps; s++) a.step();
    const pose = new Float64Array(7);
    a.pose(bodies.length - 1, pose);
    out[`${kind}BelowMm`] = +(((top - (pose[1] - plateH)) * 1000).toFixed(3));
    a.dispose();
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
