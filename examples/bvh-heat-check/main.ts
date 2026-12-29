// The traversal heat view (src/devtools/bvh-heat.ts) on a real card: a pinhole camera's rays through the closed room of
// gpu-rays-check, traced with counters, mapped by bvhHeat and drawn. Each pixel's node visits and triangle tests are
// held against the TypeScript traversal of the same rays. WebGPU only: ray queries are compute shaders.
//   node tools/build.ts && node tools/shot.ts --page examples/bvh-heat-check/index.html --frames 3

import { bvhHeat, type BvhCounter } from '../../src/devtools/bvh-heat.ts';
import { createGpuRays } from '../../src/gi/rays.ts';
import { STACK_SIZE } from '../../src/gi/trace/layout.ts';
import { expected } from '../gpu-rays-check/compare.ts';
import { buildScene, DESCRIPTIONS, setRay } from '../gpu-rays-check/scenes.ts';
import { check, finishChecks, frames, harness } from '../lifecycle/harness.ts';

const W = 160, H = 100;

/** One ray through each pixel's centre from inside the room, looking down its length. */
function cameraRays(): Float32Array {
  const rays = new Float32Array(W * H * 8), eye = [0.5, 2.2, 4.5];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d = [(x + 0.5) / W * 1.6 - 0.8, 0.5 - (y + 0.5) / H - 0.15, -1];
    const length = Math.hypot(d[0], d[1], d[2]);
    setRay(rays, y * W + x, eye, 0, d.map(v => v / length), 1e31);
  }
  return rays;
}

/** Black through red and yellow to white, over 0 to the image's largest value. */
function draw(values: Float32Array, max: number, label: string): void {
  const figure = document.createElement('figure'), canvas = document.createElement('canvas'), caption = document.createElement('figcaption');
  canvas.width = W; canvas.height = H;
  canvas.style.width = `${W * 4}px`;
  canvas.style.imageRendering = 'pixelated';
  const image = new ImageData(W, H);
  for (let i = 0; i < W * H; i++) {
    const t = max > 0 ? values[i] / max * 3 : 0;
    image.data.set([255 * Math.min(1, t), 255 * Math.min(1, Math.max(0, t - 1)), 255 * Math.min(1, Math.max(0, t - 2)), 255], i * 4);
  }
  canvas.getContext('2d')!.putImageData(image, 0, 0);
  caption.textContent = label;
  figure.append(canvas, caption);
  document.body.append(figure);
}

async function main(): Promise<void> {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  const scene = buildScene(DESCRIPTIONS.interior()), rays = cameraRays();
  const host = await createGpuRays(device, scene, { stats: true });
  const hits = await host.trace(rays, { originFront: true });
  const truth = expected(scene, rays, false, true);
  harness.stats.backend = 'webgpu';
  const counters: readonly [BvhCounter, number | null][] = [['visits', 0], ['triangles', 1], ['depth', null]];
  for (const [counter, at] of counters) {
    const image = bvhHeat(hits, W, counter);
    const measured = { max: image.max, mean: Math.round(image.mean * 100) / 100 };
    check(`${counter}: the image is ${W} by ${H}`, image.width === W && image.height === H, { width: image.width, height: image.height });
    check(`${counter}: rays differ, so the picture has structure`, image.max > image.mean * 1.2 && image.mean > 1, measured);
    if (at === null) check('depth: within the traversal stack', image.max <= STACK_SIZE, measured);
    else {
      // Rays through an edge shared by two surfaces may pop their nodes in another order.
      let differ = 0;
      for (let i = 0; i < W * H; i++) if (image.values[i] !== truth.work![i * 2 + at]) differ++;
      check(`${counter}: the counts of the TypeScript traversal`, differ <= W * H / 1000, { differ });
    }
    draw(image.values, image.max, `${image.unit}: mean ${measured.mean}, largest ${image.max}`);
  }
  check('no GPU errors', errors.length === 0, { errors: errors.join('; ') });
  host.destroy();
  device.destroy();
  finishChecks();
  void frames(() => { harness.frame++; return true; });
}

void main().catch(error => { harness.error = String(error); console.error(error); });
