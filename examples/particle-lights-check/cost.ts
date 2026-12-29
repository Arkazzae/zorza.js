// Cost of lighting 50,000 particles of 2 cm at 1920 × 1080. The small area keeps the cost of shading pixels low.
// node tools/build.ts && node tools/shot.ts --timed --timeout 300 --page examples/particle-lights-check/index.html --url-params "cost=1&rounds=3&backend=webgpu"
import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type LightDesc, type Scene } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, fail, harness } from '../lifecycle/harness.ts';
import { ROW_MS, span, type Span } from '../lifecycle/row-window.ts';

type Backend = 'webgpu' | 'webgl2';
const COUNT = 50000, WARM = 60, FRAMES = 150;
type Variant = { lit: boolean; shadows: boolean; lamps: number; forces: boolean };
const VARIANTS: Record<string, Variant> = {
  unlit: { lit: false, shadows: true, lamps: 0, forces: false },
  lit: { lit: true, shadows: false, lamps: 0, forces: false },
  'lit, four lamps': { lit: true, shadows: false, lamps: 4, forces: false },
  'lit, sun shadowed': { lit: true, shadows: true, lamps: 0, forces: false },
  'lit, sun shadowed, four forces': { lit: true, shadows: true, lamps: 0, forces: true },
};

interface Run { total: number[]; main: number[]; errors: number; windows: Span[] }

/** A zero GPU time is a measurement. An absent sample has no median. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  return Number(values[values.length >> 1].toFixed(3));
}

async function run(backend: Backend, name: string, v: Variant): Promise<Run> {
  const canvas = document.createElement('canvas');
  canvas.width = 1920; canvas.height = 1080;
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh';
  document.body.append(canvas);
  let engine: Engine | undefined, scene: Scene | undefined;
  try {
    engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60, onError: fail });
    if (engine.backend !== backend) throw new Error(`${name}: requested ${backend}, got ${engine.backend}`);
    const cube = box(1, 1, 1);
    const lamps: LightDesc[] = Array.from({ length: v.lamps }, (_, i) => ({ kind: 'point', position: [(i % 2) * 3 - 1.5, 2.2, i > 1 ? 1 : -1], range: 6, intensity: 4 }));
    scene = await engine.createScene({
      meshes: [buildMesh({ name: 'box', positions: cube.positions, normals: cube.normals, uvs: cube.uvs, indices: cube.indices })],
      materials: [{ name: 'm' }], textures: [], statics: [{ mesh: 0, position: [0, -1, 0], scale: [8, 1, 8] }],
      lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], intensity: 2, castShadows: v.shadows }, ...lamps],
    }, { particles: [{ name: 'd', capacity: COUNT, maxEmitters: 1, life: 200, size: 0.02, shape: { kind: 'box', size: [3, 2, 1] }, lit: v.lit, forces: v.forces }] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 1.5, 6, 0, 1, 0);
    scene.addEmitter('d', { position: [0, 1, 0] }).burst(COUNT);
    if (v.forces) {
      const forces = scene.particles?.forces;
      if (!forces) throw new Error(`${name}: missing particle forces`);
      forces.set(0, { kind: 'push', position: [-1, 1, 0], reach: 1.5, strength: 0.6 });
      forces.set(1, { kind: 'push', position: [1, 1, 0], reach: 1.5, strength: -0.4 });
      forces.set(2, { kind: 'swirl', position: [0, 1, 0], reach: 4, strength: 0.8 });
      forces.set(3, { kind: 'swirl', position: [0, 1, 0], axis: [1, 0, 0], reach: 4, strength: 0.3 });
    }
    const total: number[] = [], main: number[] = [], windows: Span[] = [], count = span(windows);
    // Stop even if a background tab never gets its next animation frame.
    let pending = 0, rejectFrame: (error: Error) => void;
    const timeout = setTimeout(() => {
      cancelAnimationFrame(pending);
      rejectFrame(new Error(`${name}: animation did not finish in 60 seconds`));
    }, 60_000);
    try {
      let t = 0, last = 0;
      // Leave out the warm-up, then count at least FRAMES and half a clock window for each round.
      for (let f = 0, long = false; f < WARM + FRAMES || !long; f++) {
        engine.frame(scene, camera, (t += 1000 / 60));
        await new Promise<number>((resolve, reject) => {
          rejectFrame = reject;
          pending = requestAnimationFrame(resolve);
        });
        if (harness.error) throw new Error(`${name}: ${harness.error}`);
        const stats = engine.stats, sample = stats.gpuSampleFrame ?? 0;
        if (f >= WARM) long = count() >= ROW_MS / 2;
        if (f >= WARM && sample > 0 && sample !== last) {
          const gpu = stats.gpuMs;
          if (!Number.isFinite(gpu.total) || (backend === 'webgpu' && !Number.isFinite(gpu.main))) throw new Error(`${name}: invalid GPU sample ${sample}`);
          total.push(gpu.total);
          if (backend === 'webgpu') main.push(gpu.main);
        }
        last = sample;
      }
    } finally {
      clearTimeout(timeout);
    }
    return { total, main, errors: engine.stats.gpuErrors, windows };
  } finally {
    scene?.destroy();
    engine?.destroy();
    canvas.remove();
  }
}

/** Whole-frame and main-pass GPU times in milliseconds. WebGL 2 times only the whole frame, so main is null there. */
export async function measureCost(backend: Backend, rounds: number): Promise<Record<string, unknown>> {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error(`rounds must be an integer from 1 to 10, got ${rounds}`);
  const all = new Map<string, Run>(), names = Object.keys(VARIANTS);
  for (let round = 0; round < rounds; round++) {
    // Reverse the order each round to spread any drift in the card's clock between the variants.
    for (const name of round % 2 ? [...names].reverse() : names) {
      const one = await run(backend, name, VARIANTS[name]);
      const sum = all.get(name) ?? { total: [], main: [], errors: 0, windows: [] };
      sum.total.push(...one.total);
      sum.main.push(...one.main);
      sum.errors += one.errors;
      sum.windows.push(...one.windows);
      all.set(name, sum);
      harness.frame++;
    }
  }
  return Object.fromEntries([...all].map(([name, a]) => {
    const total = median(a.total);
    check(`${name}: GPU samples and no errors`, total !== null && a.errors === 0, { samples: a.total.length, errors: a.errors });
    return [name, { ms: total, total, main: median(a.main), samples: a.total.length, errors: a.errors, windows: a.windows }];
  }));
}
