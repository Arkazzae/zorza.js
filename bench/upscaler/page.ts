// The upscaler comparison of plan 0.9.0: Zorza's temporal upscaler against the pinned reference (fetch.sh, adapter.ts)
// on one device, both fed by the same engine drawing the same frames (colour, depth, velocity and jitter). One output
// size and ratio per page load, ?case=1080-2x | 1080-1.5x | 4k-1.5x. The truth of a pose is that pose drawn without
// upscaling or TAA on a canvas of twice the sides (4× MSAA at 1080p, none at 4K) and averaged down in linear light.
//   still         48 frames of a still camera
//   translated    the camera slides about one output pixel a frame; the error everywhere and on the truth's edges
//   disocclusion  a red box in front of the rails leaves in one frame: red pixels left where it was
//   steadiness    32 more frames of the still camera: how many pixels a frame change by more than 20 of 255 levels
//                 in some channel from the frame before (mean of the 32)
// GPU time (timestamps) is each side's compute passes plus the pass that writes its picture into the scene colour, the
// median over the sliding frames of two alternating rounds; the adapter's copies into the reference's exact-size inputs
// are reported apart. Memory is the textures and buffers each side makes, its outputs included; the velocity target
// the engine draws for both and the reference's input copies are reported apart.

import { box as boxGeometry } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Camera, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { createUpscaler } from '../../src/render/upscale.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, harness, readCanvas } from '../../examples/lifecycle/harness.ts';
import { ROW_MS, span, type Span } from '../../examples/lifecycle/row-window.ts';
import { boxDownsample, meanAbsError, neighbourhoodRange } from '../../examples/shared/temporal-measures.ts';
import { builder, finish, sphere } from '../../examples/shared/mesh-gen.ts';
import { bitmapTexture, checker } from '../../examples/shared/texture-gen.ts';
import { install, type Gpu } from './adapter.ts';

const CASES = {
  smoke: { width: 384, height: 216, scale: 0.5, msaa: true },
  '1080-2x': { width: 1920, height: 1080, scale: 0.5, msaa: true },
  '1080-1.5x': { width: 1920, height: 1080, scale: 2 / 3, msaa: true },
  '4k-1.5x': { width: 3840, height: 2160, scale: 2 / 3, msaa: false },
} as const;
const params = new URLSearchParams(location.search);
const picked = CASES[(params.get('case') ?? '1080-2x') as keyof typeof CASES];
const W = picked.width, H = picked.height, SETTLE = 48;
const median = (v: number[]): number => [...v].sort((a, b) => a - b)[v.length >> 1] ?? NaN;
const fix = (v: number): number => +v.toFixed(4);

async function content(): Promise<SceneContent> {
  const ball = builder();
  sphere(ball, 0.35, 32, 16, 4);
  const geometry = (name: string, g: ReturnType<typeof boxGeometry>, material: number) =>
    buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });
  const floor = buildMesh({ name: 'floor', positions: [-8, 0, -8, 8, 0, -8, 8, 0, 8, -8, 0, 8], uvs: [0, 0, 16, 0, 16, 16, 0, 16], indices: [0, 2, 1, 0, 3, 2], material: 0 });
  const statics: { mesh: number; position: [number, number, number] }[] = [
    { mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [0, 2, -3] },
    { mesh: 3, position: [-1.2, 0.35, -0.5] }, { mesh: 3, position: [1.3, 0.35, -1.2] },
  ];
  for (let i = 0; i < 11; i++) statics.push({ mesh: 2, position: [-1.5 + i * 0.3, 1, -1.8] });
  return {
    textures: [
      await bitmapTexture('tiles', 'color', 256, checker(8, 256, [200, 200, 190], [40, 45, 60])),
      await bitmapTexture('fine', 'color', 256, checker(32, 256, [220, 150, 60], [50, 70, 130])),
    ],
    // The wall closes the view: neither side is asked about the background's motion.
    meshes: [floor, geometry('wall', boxGeometry(40, 12, 0.2), 1), geometry('rail', boxGeometry(0.015, 2, 0.015), 2), finish(ball, 'ball', { material: 3 }), geometry('mover', boxGeometry(1.1, 1.1, 0.2), 4)],
    materials: [
      { name: 'floor', colorTexture: 0, roughness: 0.9 }, { name: 'wall', color: [0.12, 0.14, 0.18], roughness: 0.9 },
      { name: 'rail', color: [0.9, 0.9, 0.85], roughness: 0.6 }, { name: 'ball', colorTexture: 1, roughness: 0.5 },
      { name: 'red', color: [0.8, 0.03, 0.02], roughness: 0.7 },
    ],
    statics,
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.6], color: [1, 1, 1], intensity: 3, castShadows: false }],
  } as unknown as SceneContent;
}

interface Run {
  readonly scene: Scene;
  readonly camera: Camera;
  step(): Promise<void>;
  read(): Uint8ClampedArray;
  close(): void;
}

let camera: Camera | null = null, clock = 0, gpu: Gpu;

/** A null mode draws the truth (twice the sides, no upscaler); 'bilinear' the ratio with no upscaler at all. */
async function run(mode: Gpu['mode'] | 'bilinear' | null): Promise<Run> {
  const canvas = document.createElement('canvas');
  const k = mode === null ? 2 : 1;
  canvas.width = W * k; canvas.height = H * k;
  document.body.append(canvas);
  Object.assign(gpu.bytes, { zorza: 0, zorzaVelocity: 0, reference: 0, conversion: 0 });
  if (mode !== null && mode !== 'bilinear') gpu.mode = mode;
  gpu.errors.length = 0;
  const reports: string[] = [];
  const msaa = mode === null && picked.msaa ? undefined : 1;
  const engine: Engine = await createEngine(canvas, { backend: 'webgpu', tier: 'medium', msaa, fixedDt: 1 / 60, onError: (m) => reports.push(m) });
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, taa: false, renderScale: mode === null ? 1 : picked.scale });
  const scene = await engine.createScene(await content());
  if (mode !== null && mode !== 'bilinear') await createUpscaler(scene, { maxBytes: 1 << 30 });
  const view = camera = engine.createCamera();
  lookAt(view, 0, 1.5, 3.6, 0, 0.7, -1);
  const step = async (): Promise<void> => {
    await new Promise(requestAnimationFrame);
    engine.frame(scene, view, clock += 1000 / 60);
  };
  if (mode === 'reference') {
    // The first upscaled frame tells the adapter the sizes; no frame is drawn until the reference is ready.
    gpu.core = null;
    for (let i = 0; i < 20 && gpu.core === null; i++) {
      await step();
      for (let j = 0; j < 600 && gpu.core === null && gpu.errors.length === 0 && i > 3; j++) await new Promise(requestAnimationFrame);
    }
    if (gpu.core === null) throw new Error(`the reference did not start: ${gpu.errors.join('; ')} ${reports.join('; ')}`);
  }
  return {
    scene, camera: view, step,
    read: () => readCanvas(canvas),
    close() {
      check(`${mode ?? 'truth'} drew clean`, engine.stats.gpuErrors === 0 && reports.length === 0 && gpu.errors.length === 0, { reports: [...reports, ...gpu.errors].join('; ').slice(0, 300) });
      engine.destroy();
      canvas.remove();
    },
  };
}

const slide = (c: Camera, f: number): void => {
  const x = -0.3 + f * 0.0125 * (384 / W);
  lookAt(c, x, 1.5, 3.6, x, 0.7, -1);
};
const addBox = (r: Run) => r.scene.add(4, { position: [0, 0.9, -0.7] });

async function settle(r: Run, frames: number, pose?: (f: number) => void): Promise<void> {
  for (let i = 0; i < frames; i++) {
    pose?.(i);
    await r.step();
  }
}

async function truth(pose: (r: Run) => void): Promise<Uint8ClampedArray> {
  const r = await run(null);
  pose(r);
  await settle(r, 2);
  const out = boxDownsample(r.read(), W, H, 2);
  r.close();
  return out;
}

function edges(ref: Uint8ClampedArray): Uint8Array {
  const range = neighbourhoodRange(ref, W, H), mask = new Uint8Array(W * H);
  for (let p = 0; p < W * H; p++) mask[p] = range[p] > 24 ? 1 : 0;
  return mask;
}

const red = (px: Uint8ClampedArray, mask: Uint8Array): number => {
  let n = 0;
  for (let p = 0; p < mask.length; p++) if (mask[p] && px[p * 4] > 2 * px[p * 4 + 1] + 20 && px[p * 4] > 2 * px[p * 4 + 2] + 20) n++;
  return n;
};

async function main(): Promise<void> {
  gpu = await install(new URL('./reference-core.js', import.meta.url).href, () => camera!.near);
  const still = await truth(() => {}), moved = await truth((r) => slide(r.camera, SETTLE - 1));
  const boxed = await truth((r) => { addBox(r); });
  const table: Record<string, Record<string, number>> = {};
  const only = params.get('only') === 'ours' ? ['ours'] as const : ['ours', 'reference'] as const;
  harness.stats.table = table;
  const times: Record<Gpu['mode'], number[]> = { ours: [], reference: [] }, copies: Record<Gpu['mode'], number[]> = { ours: [], reference: [] }, conversion: number[] = [];
  const names = { ours: 'zorza', reference: 'reference' } as const;
  for (const mode of only) {
    const row: Record<string, number> = (table[names[mode]] = {});
    let r = await run(mode);
    await settle(r, SETTLE);
    let px = r.read();
    row.stillError = fix(meanAbsError(px, still));
    row.stillEdgeError = fix(meanAbsError(px, still, edges(still)));
    row.ownBytes = mode === 'ours' ? gpu.bytes.zorza : gpu.bytes.reference;
    row.velocityBytes = gpu.bytes.zorzaVelocity;
    row.conversionBytes = gpu.bytes.conversion;
    // Frame to frame, the camera still.
    let last = px, changed = 0;
    for (let f = 0; f < 32; f++) {
      await settle(r, 1);
      const next = r.read();
      for (let i = 0; i < next.length; i += 4) {
        if (Math.max(Math.abs(next[i] - last[i]), Math.abs(next[i + 1] - last[i + 1]), Math.abs(next[i + 2] - last[i + 2])) > 20) changed++;
      }
      last = next;
    }
    row.unsteadyPixels = Math.round(changed / 32);
    r.close();

    r = await run(mode);
    await settle(r, SETTLE, (f) => slide(r.camera, f));
    px = r.read();
    row.movedError = fix(meanAbsError(px, moved));
    row.movedEdgeError = fix(meanAbsError(px, moved, edges(moved)));
    r.close();

    r = await run(mode);
    const box = addBox(r);
    await settle(r, SETTLE);
    box.remove();
    await settle(r, 1);
    const where = edges(still).map(() => 0);
    for (let p = 0; p < W * H; p++) where[p] = Math.abs(boxed[p * 4] - still[p * 4]) > 40 ? 1 : 0;
    row.redLeft = red(r.read(), where);
    row.boxPixels = red(boxed, where);
    r.close();
  }
  // The floor both must beat: the raster stretched to the output.
  const plain = await run('bilinear');
  await settle(plain, 2);
  const stretched = plain.read();
  table.bilinear = { stillError: fix(meanAbsError(stretched, still)), stillEdgeError: fix(meanAbsError(stretched, still, edges(still))) };
  plain.close();
  // Time: two alternating rounds, the first frames of each left out.
  const windows: Record<Gpu['mode'], Span[]> = { ours: [], reference: [] };
  for (let round = 0; round < 2; round++) {
    for (const mode of round === 0 ? only : [...only].reverse()) {
      const r = await run(mode);
      await settle(r, 8, (f) => slide(r.camera, f));
      gpu.times.length = gpu.copyTimes.length = gpu.conversionTimes.length = 0;
      // At least 120 frames, and half of ROW_MS in each round.
      const count = span(windows[mode]);
      for (let f = 0, long = false; f < 120 || !long; f++) {
        await settle(r, 1, () => slide(r.camera, f % SETTLE));
        long = count() >= ROW_MS / 2;
      }
      times[mode].push(...gpu.times);
      copies[mode].push(...gpu.copyTimes);
      if (mode === 'reference') conversion.push(...gpu.conversionTimes);
      r.close();
    }
  }
  for (const mode of only) {
    const row = table[names[mode]];
    row.computeMs = fix(median(times[mode]) / 1e6);
    row.copyMs = fix(median(copies[mode]) / 1e6);
    row.gpuMs = fix(row.computeMs + row.copyMs);
    row.samples = times[mode].length;
  }
  harness.stats.rows = only.map((mode) => ({ name: names[mode], ms: table[names[mode]].gpuMs, samples: table[names[mode]].samples, windows: windows[mode] }));
  if (table.reference) table.reference.conversionMs = fix(median(conversion) / 1e6);
  check('every side was measured', only.every((mode) => times[mode].length > 50 && copies[mode].length > 50 && table[names[mode]].ownBytes > 0), { table: JSON.stringify(table) });
}

try {
  await main();
} catch (error) {
  check('the page ran', false, { error: error instanceof Error ? `${error.message} ${error.stack?.slice(0, 400)}` : String(error) });
}
finishChecks();
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
