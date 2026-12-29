// GPU time of the whole frame with and without waters, at 1920 × 1080: `only=bench` of the page. A timing run, not a
// check: nothing here passes or fails, the numbers land in stats.bench. One row per case, the median of 120 frames or of
// as many as take ROW_MS.
// A case under water has the camera below the surface.
import { createEngine, lookAt } from '../../src/index.ts';
import { createWaters, type Water } from '../../src/water/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { harness } from '../lifecycle/harness.ts';
import { timer } from '../lifecycle/gpu-timer.ts';
import { ROW_MS, span, type Span } from '../lifecycle/row-window.ts';
import { panel } from '../weather-check/shared.ts';

/** `pools` side by side over one bed, before a wall; `rings` live on each of them. */
async function measure(backend: 'webgpu' | 'webgl2', pools: number, rings: number, under: boolean): Promise<Record<string, unknown>> {
  const canvas = document.createElement('canvas');
  canvas.width = 1920; canvas.height = 1080; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  engine.resize(1920, 1080, 1);
  Object.assign(engine.post, { dynamicResolution: false, renderScale: 1 });
  const bed = buildMesh({ name: 'bed', material: 1, positions: [-12, -0.6, -4, 12, -0.6, -4, 12, -0.6, 6, -12, -0.6, 6],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
  const scene = await engine.createScene({
    textures: [], materials: [{ color: [0.1, 0.4, 0.15] }, { color: [0.4, 0.4, 0.4] }],
    meshes: [panel('wall', 12, 2), bed],
    statics: [{ mesh: 0, position: [0, 0.5, -4] }, { mesh: 1 }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.5], intensity: 2.5 }],
  });
  // Eight fill the view's width; fewer are wider, so every case covers the same share of the picture.
  const width = 20 / Math.max(pools, 1);
  const waters: readonly Water[] = pools === 0 ? [] : (await createWaters(scene, Array.from({ length: pools }, (_, i) => ({
    bounds: [-10 + i * width, -3, -10 + (i + 1) * width - 0.1, 5] as const, rings: { life: 1e6, speed: 1e-6, wavelength: 0.5 },
  })))).list;
  for (const water of waters) for (let i = 0; i < rings; i++) {
    const [x0, z0, x1, z1] = water.bounds;
    water.ripple(x0 + (x1 - x0) * ((i % 4) + 0.5) / 4, z0 + (z1 - z0) * (Math.floor(i / 4) + 0.5) / 8);
  }
  const camera = engine.createCamera({ near: 0.1, far: 60, fovY: Math.PI / 3 });
  if (under) lookAt(camera, 0, -0.3, 4, 0, -0.45, -2); else lookAt(camera, 0, 4, 9, 0, -0.5, 0);
  const clock = timer(canvas, engine);
  let time = 0, errors = 0;
  const first = engine.stats.frame + 1;
  const windows: Span[] = [], count = span(windows);
  // The first 30 frames warm up and the last 10 give the counted ones' timings time to arrive.
  let until = 160;
  for (let i = 0; i < until; i++) {
    await new Promise(requestAnimationFrame);
    clock.begin(first + i);
    engine.frame(scene, camera, time += 1000 / 60);
    clock.end();
    errors += engine.stats.gpuErrors;
    // The last counted frame adds another while the row is short.
    if (i >= 30 && i < until - 10 && count() < ROW_MS && i === until - 11) until++;
  }
  const times = clock.result.samples.filter(s => s.frame >= first + 30 && s.frame < first + until - 10).map(s => s.ms).sort((a, b) => a - b);
  clock.close();
  const name = `${under ? 'under, ' : ''}pools ${pools}, rings ${rings}`;
  const ms = times[times.length >> 1] ?? null;
  const row = { name, backend, pools, rings, under, samples: times.length, p50: ms, ms, windows, errors };
  scene.destroy();
  engine.destroy();
  canvas.remove();
  return row;
}

export async function bench(backend: 'webgpu' | 'webgl2'): Promise<void> {
  harness.stats.backend = backend;
  const rows: Record<string, unknown>[] = [];
  harness.stats.bench = rows;
  for (const [pools, rings, under] of [[0, 0, false], [1, 0, false], [3, 0, false], [3, 32, false], [0, 0, true], [1, 0, true]] as const) {
    // A card left idle while a row is set up falls to a lower clock: wake it with a row that is not reported.
    await measure(backend, 1, 0, false);
    rows.push(await measure(backend, pools, rings, under));
  }
}
