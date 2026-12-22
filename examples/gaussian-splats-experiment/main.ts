// Gaussian splatting experiment (docs/development/experiments/gaussian-splats.md).
//   node tools/build.ts && node tools/shot.ts --page examples/gaussian-splats-experiment/index.html \
//     --mode origin --frames 3 --url-params "backend=webgl2&count=100000"
// ?case=engine draws through the engine's custom material definitions instead (engine-probe.ts).

import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';
import { analyticCases, SIZE } from './cases.ts';
import { packSplats } from './data.ts';
import { readSplatPly } from './ply.ts';
import { BLUR } from './project.ts';
import { difference, referenceImage } from './reference.ts';
import type { SplatRenderer, SplatView } from './renderer.ts';
import type { SortReply, SortRequest } from './sort-worker.ts';
import { DepthSorter } from './sort.ts';
import { syntheticScene, writeSplatPly } from './synthetic.ts';
import { createWebGl2Renderer } from './webgl2.ts';
import { createWebGpuRenderer } from './webgpu.ts';

const query = new URLSearchParams(location.search);
const backend = query.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const WIDTH = 1280, HEIGHT = 720;

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  return canvas;
}

async function renderer(canvas: HTMLCanvasElement): Promise<SplatRenderer> {
  return backend === 'webgl2' ? createWebGl2Renderer(canvas) : createWebGpuRenderer(canvas);
}

async function analytic(): Promise<void> {
  const canvas = canvasOf(SIZE, SIZE), r = await renderer(canvas);
  for (const c of analyticCases()) {
    r.setScene(packSplats(c.scene), c.scene.count, c.triangles);
    r.setOrder(c.order);
    const image = await r.read(c.view);
    const d = difference(image, referenceImage(c.scene, c.order, c.view, SIZE, SIZE, c.surface, c.skip));
    const mid = (128 * SIZE + 128) * 4;
    check(c.name, d.max <= 2, { max: d.max, compared: d.compared, centre: `${image[mid]},${image[mid + 1]},${image[mid + 2]}` });
  }
  check('no GPU errors (analytic)', r.errors().length === 0, { errors: r.errors().join('; ') });
  r.destroy();
  canvas.remove();
}

/** The camera on a circle about the scene, and the unit view direction. */
function orbit(degrees: number): { view: SplatView; forward: [number, number, number] } {
  const camera = createCamera({ fovY: 0.9, near: 0.05 }), a = degrees * Math.PI / 180;
  const eye = [5 * Math.sin(a), 1.6, 5 * Math.cos(a)];
  lookAt(camera, eye[0], eye[1], eye[2], 0, -0.2, 0);
  updateCamera(camera, WIDTH / HEIGHT);
  const d = [-eye[0], -0.2 - eye[1], -eye[2]], l = Math.hypot(...d);
  return {
    view: { viewProj: Float32Array.from(camera.viewProj), near: 0.05, blur: BLUR, background: [0.05, 0.06, 0.08] },
    forward: [d[0] / l, d[1] / l, d[2] / l],
  };
}

const median = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1];

async function workerRoundTrips(positions: Float32Array, count: number, times: number): Promise<Record<string, number> | string> {
  try {
    const worker = new Worker(new URL('./sort-worker.js', import.meta.url), { type: 'module' });
    worker.postMessage({ type: 'init', positions: positions.slice() } satisfies SortRequest);
    let order = new Uint32Array(count);
    const round: number[] = [], inside: number[] = [], post: number[] = [];
    for (let i = 0; i < times; i++) {
      const { forward } = orbit(i * 7);
      const start = performance.now();
      const reply = new Promise<SortReply>((resolve, reject) => {
        worker.onmessage = (e: MessageEvent<SortReply>) => resolve(e.data);
        worker.onerror = () => reject(new Error('the worker did not start'));
      });
      worker.postMessage({ type: 'sort', fx: forward[0], fy: forward[1], fz: forward[2], order } satisfies SortRequest, [order.buffer]);
      post.push(performance.now() - start);
      const data = await reply;
      order = data.order as Uint32Array<ArrayBuffer>;
      round.push(performance.now() - start);
      inside.push(data.milliseconds);
    }
    worker.terminate();
    return { roundTripMs: median(round), sortMs: median(inside), mainThreadPostMs: median(post) };
  } catch (error) {
    return String(error);
  }
}

async function scene(): Promise<void> {
  const count = Number(query.get('count') ?? 100000), rest = Number(query.get('rest') ?? 45);
  const canvas = canvasOf(WIDTH, HEIGHT), r = await renderer(canvas);
  const file = writeSplatPly(syntheticScene(count), rest);
  // A wall through the scene: splats stand before and behind it.
  const wall = [[-0.9, -1.2], [0.9, -1.2], [0.9, 0.4], [-0.9, -1.2], [0.9, 0.4], [-0.9, 0.4]];
  const triangles = new Float32Array(wall.flatMap(([x, y]) => [x + 1.2, y, 0.9, 0.35, 0.12, 0.1]));
  const first = orbit(0);

  const t0 = performance.now();
  const parsed = readSplatPly(file, { maxSplats: count });
  const t1 = performance.now();
  const packed = packSplats(parsed);
  const t2 = performance.now();
  r.setScene(packed, count, triangles);
  const sorter = new DepthSorter(count), order = new Uint32Array(count);
  sorter.sort(parsed.positions, ...first.forward, order);
  const t3 = performance.now();
  r.setOrder(order);
  r.draw(first.view);
  await r.finish();
  const t4 = performance.now();

  const parsedBytes = parsed.positions.byteLength + parsed.covariances.byteLength + parsed.colors.byteLength;
  const bytes = {
    file: file.byteLength, parsed: parsedBytes, packed: packed.byteLength, sorter: sorter.bytes + order.byteLength,
    gpu: r.gpuBytes,
    // All of it is live at once at the end of the upload when the caller keeps the file until then.
    peakCpu: file.byteLength + parsedBytes + packed.byteLength + sorter.bytes + order.byteLength,
    keptCpu: parsed.positions.byteLength + sorter.bytes + order.byteLength,
  };

  const sorts: number[] = [];
  for (let i = 0; i < 21; i++) {
    const { forward } = orbit(i * 17);
    const start = performance.now();
    sorter.sort(parsed.positions, ...forward, order);
    sorts.push(performance.now() - start);
  }

  // Sorting error: a view turned `degrees` from the one the order was made for, against the same view sorted for it.
  const stale: Record<string, unknown> = {};
  const exact = new Uint32Array(count);
  for (let i = 0; i < count; i++) exact[i] = i;
  const f = first.forward, p = parsed.positions;
  const depthOf = (i: number): number => f[0] * p[i * 3] + f[1] * p[i * 3 + 1] + f[2] * p[i * 3 + 2];
  exact.sort((a, b) => depthOf(b) - depthOf(a));
  sorter.sort(p, ...f, order);
  r.setOrder(order);
  const quantised = await r.read(first.view);
  r.setOrder(exact);
  stale.quantisedAgainstExact = difference(quantised, await r.read(first.view));
  for (const degrees of [0.5, 1, 2, 5, 15, 45, 180]) {
    const turned = orbit(degrees);
    sorter.sort(p, ...first.forward, order);
    r.setOrder(order);
    const old = await r.read(turned.view);
    sorter.sort(p, ...turned.forward, order);
    r.setOrder(order);
    stale[`${degrees}deg`] = difference(old, await r.read(turned.view));
  }

  // Frame time: the draw alone with a current order, then with a sort on the main thread and an upload each frame.
  sorter.sort(p, ...first.forward, order);
  r.setOrder(order);
  const frames = count > 500000 ? 30 : 120;
  r.draw(first.view);
  await r.finish();
  const drawStart = performance.now();
  for (let i = 0; i < frames; i++) r.draw(first.view);
  await r.finish();
  const drawMs = (performance.now() - drawStart) / frames;
  const timed: number[] = [];
  if ('gpuMilliseconds' in r) {
    for (let i = 0; i < 15; i++) {
      const ms = await (r as Awaited<ReturnType<typeof createWebGpuRenderer>>).gpuMilliseconds(first.view);
      if (ms !== null) timed.push(ms);
    }
  }
  const views = Array.from({ length: frames }, (_, i) => orbit(i * 1.5));
  const turnStart = performance.now();
  for (const v of views) {
    sorter.sort(p, ...v.forward, order);
    r.setOrder(order);
    r.draw(v.view);
  }
  await r.finish();
  const turningMs = (performance.now() - turnStart) / frames;
  const worker = await workerRoundTrips(p, count, 15);

  check('no GPU errors (scene)', r.errors().length === 0, { errors: r.errors().join('; ') });
  Object.assign(harness.stats, {
    backend, adapter: r.adapter, count, restProperties: rest,
    load: { parseMs: t1 - t0, packMs: t2 - t1, uploadAndSortMs: t3 - t2, firstFrameMs: t4 - t3, totalMs: t4 - t0 },
    bytes, sortMs: { median: median(sorts), max: Math.max(...sorts) }, worker,
    frameMs: { draw: drawMs, drawSortAndUpload: turningMs, gpuTimestamp: timed.length ? median(timed) : null },
    stale,
  });
  // Leave the picture on the canvas.
  sorter.sort(p, ...first.forward, order);
  r.setOrder(order);
  r.draw(first.view);
}

try {
  if (query.get('case') === 'engine') await (await import('./engine-probe.ts')).engineProbe(backend);
  else {
    harness.stats.checks = checks;
    await analytic();
    await scene();
  }
  finishChecks();
  // tools/shot.ts waits for frames to advance.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
} catch (error) {
  fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
  harness.ready = true;
}
