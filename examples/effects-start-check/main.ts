// GPU check of post effects turned on around the start: bloom, auto exposure and depth of field turned on before
// createScene, between createScene and the first frame, and at frame 30. Each case draws the same number of frames
// at a fixed step, so the last picture is the converged one; the page reports, per case, the frame from which the
// effects' passes draw (the labels a render pass sets), a hash of the last picture and the late compiles. The cases
// must agree with each other, compile nothing late, and agree with the same page on an older engine (compare the
// hashes of two runs). A last case turns no effect on and times engine.frame on the CPU for frames 2 to 60, which run
// while the effects nobody asked for compile in the background (stats.cpu: median and worst, ms).
// Run with
//   node tools/build.ts && node tools/shot.ts --page examples/effects-start-check/index.html --frames 3

import { createEngine } from '../../src/engine.ts';
import { aimCamera, CONTENT, W, H } from '../direct-check/scene.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const FIXED_DT = 0.5, FRAMES = 80;
type When = 'before' | 'between' | 'frame 30';

// The pipelines each render pass sets, by label: which passes a frame drew.
let used: string[] = [];
const setPipeline = GPURenderPassEncoder.prototype.setPipeline;
GPURenderPassEncoder.prototype.setPipeline = function (this: GPURenderPassEncoder, pipeline: GPURenderPipeline): void {
  used.push(pipeline.label);
  setPipeline.call(this, pipeline);
};
const drewEffects = (labels: readonly string[]): boolean =>
  labels.some((l) => l.startsWith('bloom.')) && labels.some((l) => l.startsWith('post.exposure')) && labels.some((l) => l.startsWith('post.dof'));

const nextFrame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve));

function hash(px: Uint8ClampedArray): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < px.length; i++) h = Math.imul(h ^ px[i], 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

async function run(when: When): Promise<{ firstEffectFrame: number; onAt: number; late: number; pixels: Uint8ClampedArray; ms: number }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend: 'webgpu', tier: 'high', fixedDt: FIXED_DT });
  if (engine.backend !== 'webgpu') throw new Error(`effects-start-check: the engine started ${engine.backend}`);
  let onAtMs = 0;
  const on = (): void => {
    Object.assign(engine.post, { bloom: 0.08, autoExposure: true, depthOfField: true, focusDistance: 4, aperture: 0.08 });
    onAtMs = performance.now();
  };
  try {
    if (when === 'before') on();
    const scene = await engine.createScene(CONTENT, { mergeStatics: false });
    if (when === 'between') on();
    const camera = engine.createCamera();
    aimCamera(camera);
    let firstEffectFrame = -1, pixels: Uint8ClampedArray | null = null, ms = -1;
    const onAt = when === 'frame 30' ? 30 : 0;
    for (let f = 0; f < FRAMES; f++) {
      if (f === 30 && when === 'frame 30') on();
      used = [];
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      if (firstEffectFrame < 0 && drewEffects(used)) { firstEffectFrame = f; ms = performance.now() - onAtMs; }
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
      await nextFrame();
    }
    const late = engine.stats.lateCompiles;
    scene.destroy();
    return { firstEffectFrame, onAt, late, pixels: pixels!, ms };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** engine.frame's CPU time for frames 2 to 60 of a scene with no effect on, one frame per animation frame. */
async function cpuFrames(): Promise<{ median: number; worst: number; late: number; slowest: string }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend: 'webgpu', tier: 'high', fixedDt: FIXED_DT });
  try {
    const scene = await engine.createScene(CONTENT, { mergeStatics: false });
    const camera = engine.createCamera();
    aimCamera(camera);
    const times: number[] = [], frameMs: number[] = [];
    for (let f = 0; f < 60; f++) {
      const t0 = performance.now();
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      if (f > 0) times.push(performance.now() - t0);
      if (f > 0) frameMs[f] = performance.now() - t0;
      await nextFrame();
    }
    times.sort((a, b) => a - b);
    const late = engine.stats.lateCompiles;
    scene.destroy();
    // The five slowest frames, as frame:ms, to tell a one-off from a run of slow frames.
    const slowest = frameMs.map((ms, f) => [f, ms]).filter((x) => x[1] !== undefined).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([f, ms]) => `${f}:${ms.toFixed(1)}`).join(' ');
    return { median: times[times.length >> 1], worst: times[times.length - 1], late, slowest };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function main(): Promise<void> {
  const results: Record<string, unknown>[] = [];
  (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza.stats.cases = results;
  // First, while the browser has compiled none of the engine's pipelines yet.
  const cpu = await cpuFrames();
  (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza.stats.cpu = cpu;
  check('frames 2 to 60 compile nothing late', cpu.late === 0, { late: cpu.late });
  const pictures = new Map<When, Uint8ClampedArray>();
  for (const when of ['before', 'between', 'frame 30'] as const) {
    const r = await run(when);
    pictures.set(when, r.pixels);
    const framesToEffect = r.firstEffectFrame < 0 ? -1 : r.firstEffectFrame - r.onAt + 1;
    results.push({ when, framesToEffect, msToEffect: Math.round(r.ms), late: r.late, hash: hash(r.pixels) });
    check(`${when}: the effects draw and nothing compiles late`, r.firstEffectFrame >= 0 && r.late === 0, { when, framesToEffect, late: r.late });
  }
  const before = pictures.get('before')!;
  for (const when of ['between', 'frame 30'] as const) {
    const d = diffImages(before, pictures.get(when)!, W);
    check(`${when}: the last picture is the one of effects on before createScene`, d.pixels === 0, { when, pixels: d.pixels, maxDiff: d.maxDiff, at: d.at });
  }
  check('effects on before createScene draw in the first frame', results[0].framesToEffect === 1, { framesToEffect: results[0].framesToEffect as number });
  finishChecks();
  // tools/shot.ts waits for frames after ready.
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  (globalThis as unknown as { __zorza: { error: string } }).__zorza.error = String(e instanceof Error ? e.stack ?? e.message : e);
});
