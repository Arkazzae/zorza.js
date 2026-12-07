// GPU check of the WebGPU start-up probe (src/gpu/gpu.ts probeDevice; docs/development/plan-0.6.0.md, "Starting the
// engine"), on an HTMLCanvasElement and on an OffscreenCanvas each:
//   good          'auto' and 'webgpu' start WebGPU with nothing skipped;
//   wrong pixel   the probe's draw dropped (its pass keeps the clear): 'auto' starts WebGL 2 on the same canvas with
//                 the 'pixel' stage recorded, and a forced 'webgpu' throws WebGPU's error and leaves the canvas free;
//   bound         configure() throws after the WebGPU context was taken: both preferences throw the bound-canvas
//                 error, and the canvas gives no WebGL 2 context any more (a retry needs a fresh canvas).
// It also times probeDevice on fresh devices (harness stats: the first call, which compiles its pipeline, and the
// median of the rest). Run with
//   node tools/build.ts && node tools/shot.ts --page examples/startup-probe-check/index.html --frames 3

import { createEngine, type Engine } from '../../src/engine.ts';
import { probeDevice } from '../../src/gpu/gpu.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

type Kind = 'element' | 'offscreen';
const canvasOf = (kind: Kind): HTMLCanvasElement | OffscreenCanvas => {
  if (kind === 'offscreen') return new OffscreenCanvas(64, 48);
  const c = document.createElement('canvas');
  c.width = 64; c.height = 48;
  return c;
};

/** Runs `fn` with the probe's draw dropped: a pass whose pipeline is the probe's keeps its clear. */
async function withDroppedProbeDraw<T>(fn: () => Promise<T>): Promise<T> {
  const proto = GPURenderPassEncoder.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const setPipeline = proto.setPipeline, draw = proto.draw;
  const probing = new WeakSet<object>();
  proto.setPipeline = function (this: object, p: unknown) {
    if ((p as { label?: string }).label === 'zorza.probe') probing.add(this); else probing.delete(this);
    return setPipeline.call(this, p);
  };
  proto.draw = function (this: object, ...a: unknown[]) { return probing.has(this) ? undefined : draw.apply(this, a); };
  try { return await fn(); } finally { proto.setPipeline = setPipeline; proto.draw = draw; }
}

/** Runs `fn` with GPUCanvasContext.configure throwing: a failure after the canvas was bound to WebGPU. */
async function withRefusedConfigure<T>(fn: () => Promise<T>): Promise<T> {
  const proto = GPUCanvasContext.prototype as unknown as Record<string, unknown>;
  const configure = proto.configure;
  proto.configure = () => { throw new Error('configure refused (test)'); };
  try { return await fn(); } finally { proto.configure = configure; }
}

async function outcome(canvas: HTMLCanvasElement | OffscreenCanvas, backend: 'auto' | 'webgpu'): Promise<{ engine: Engine | null; error: string }> {
  try {
    return { engine: await createEngine(canvas, { backend }), error: '' };
  } catch (e) {
    return { engine: null, error: `${(e as Error).name}: ${(e as Error).message}` };
  }
}

async function main(): Promise<void> {
  for (const kind of ['element', 'offscreen'] as const) {
    for (const backend of ['auto', 'webgpu'] as const) {
      const good = await outcome(canvasOf(kind), backend);
      check(`good ${kind} ${backend}`, good.engine?.backend === 'webgpu' && good.engine.skippedBackends.length === 0, { backend: good.engine?.backend ?? 'none', error: good.error });
      good.engine?.destroy();
    }
    {
      const canvas = canvasOf(kind);
      const r = await withDroppedProbeDraw(() => outcome(canvas, 'auto'));
      const skipped = r.engine?.skippedBackends[0];
      check(`wrong pixel ${kind} auto`, r.engine?.backend === 'webgl2' && skipped?.stage === 'pixel' && /drew rgba\(255, 0, 0, 255\)/.test(skipped.message),
        { backend: r.engine?.backend ?? 'none', stage: skipped?.stage ?? 'none', message: skipped?.message ?? r.error });
      r.engine?.destroy();
    }
    {
      const canvas = canvasOf(kind);
      const r = await withDroppedProbeDraw(() => outcome(canvas, 'webgpu'));
      const free = (canvas.getContext('webgl2') as WebGL2RenderingContext | null) !== null;
      check(`wrong pixel ${kind} webgpu`, r.engine === null && /^EngineError: createEngine: WebGPU started, but the device drew rgba\(255, 0, 0, 255\)/.test(r.error) && free,
        { error: r.error, canvasFree: free });
    }
    for (const backend of ['auto', 'webgpu'] as const) {
      const canvas = canvasOf(kind);
      const r = await withRefusedConfigure(() => outcome(canvas, backend));
      const gl = canvas.getContext('webgl2') as WebGL2RenderingContext | null;
      check(`bound ${kind} ${backend}`, r.engine === null && /WebGPU failed after the canvas was bound to it \(configure\): configure refused \(test\).*fresh canvas/.test(r.error) && gl === null,
        { error: r.error, webgl2: gl !== null });
    }
  }
  // The probe's cost on fresh devices: the first call compiles its pipeline in a new process-wide cache state.
  const times: number[] = [];
  for (let k = 0; k < 9; k++) {
    const adapter = (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }))!;
    const device = await adapter.requestDevice();
    const t0 = performance.now();
    const result = await probeDevice(device);
    times.push(performance.now() - t0);
    device.destroy();
    if (result !== null) check(`probe ${k}`, false, { ...result });
  }
  const rest = times.slice(1).sort((a, b) => a - b);
  Object.assign(harness.stats, { probeFirstMs: +times[0].toFixed(3), probeMedianMs: +rest[rest.length >> 1].toFixed(3), probeMaxMs: +rest[rest.length - 1].toFixed(3) });
  // createEngine's start as a whole, for scale.
  const starts: number[] = [];
  for (let k = 0; k < 5; k++) {
    const t0 = performance.now();
    const e = await createEngine(canvasOf('element'), { backend: 'webgpu' });
    starts.push(performance.now() - t0);
    e.destroy();
  }
  starts.sort((a, b) => a - b);
  Object.assign(harness.stats, { createEngineMedianMs: +starts[2].toFixed(1) });
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
