// GPU check of the progressive path tracer (zorzajs/gi/gpu createPathTracer): the direct light and the furnaces against
// closed forms, the converged image against a brute-force CPU image, convergence with and without the denoiser, restarts,
// leaks of a closed room, an image past one dimension's workgroup limit and paths per second. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/gi-path-check/index.html --mode origin --frames 5 --timeout 300
// With `backend=webgl2` it checks the refusal. A failed check sets __zorza.error.

import { createPathTracer, type PathImage, type PathTracer } from '../../src/gi/gpu.ts';
import { check, fail, finishChecks, harness } from '../lifecycle/harness.ts';
import { cpuImage, direction, furnaceAlbedo, lobe, sphereRadiance, type View } from './reference.ts';
import { innerSphere, rectangle, room, solid, type Vec3 } from './scenes.ts';

const round = (v: number): number => Number(v.toPrecision(5));
const canvas = document.getElementById('view') as HTMLCanvasElement;

async function refusal(): Promise<void> {
  const gl = document.createElement('canvas').getContext('webgl2');
  let message = '';
  try {
    await createPathTracer(gl as unknown as GPUDevice, { meshes: [room([-1, -1, -1], [1, 1, 1], [0.5, 0.5, 0.5])] }, { width: 4, height: 4 });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  check('WebGL 2 is refused with a message that says why', /WebGPU device.*WebGL 2/.test(message), { message });
}

async function image(tracer: PathTracer, view: View, samples: number, denoise = false): Promise<PathImage> {
  await tracer.accumulate(view, samples);
  return tracer.read({ denoise });
}

/** RMS of the difference over the RMS of the reference. */
function error(a: ArrayLike<number>, reference: ArrayLike<number>): number {
  let sum = 0, scale = 0;
  for (let i = 0; i < reference.length; i++) {
    sum += (a[i] - reference[i]) ** 2;
    scale += reference[i] ** 2;
  }
  return Math.sqrt(sum / scale);
}

const mean = (a: ArrayLike<number>, channel: number): number => {
  let sum = 0;
  for (let i = channel; i < a.length; i += 3) sum += a[i];
  return sum / (a.length / 3);
};

/** A point light over a floor with a plate between them: every pixel has a closed form, 0 in the plate's shadow. */
async function direct(device: GPUDevice): Promise<void> {
  const albedo: Vec3 = [0.8, 0.5, 0.25], light: Vec3 = [0.3, 2, -0.2];
  const floor = { ...rectangle([-4, 0, 4], [8, 0, 0], [0, 0, -8]), albedo };
  // The plate is above the camera, so no pixel sees it.
  const plate = { ...rectangle([0.2, 1.5, -0.6], [0, 0, 0.5], [0.5, 0, 0]), albedo: [0, 0, 0] as Vec3, doubleSided: true };
  const view: View = { position: [0, 1.2, 1.5], target: [0, 0, 0], up: [0, 1, 0], fovY: 0.9 };
  const width = 96, height = 64;
  const tracer = await createPathTracer(device, { meshes: [floor, plate], lights: [{ kind: 'point', position: light, intensity: 6 }] },
    { width, height, bounces: 0 });
  const got = await image(tracer, view, 256);
  const expected = new Float64Array(width * height * 3), edge = new Uint8Array(width * height);
  const value = (x: number, y: number): number => {
    const d = direction(view, width, height, x, y), t = -view.position[1] / d[1];
    const hit: Vec3 = [view.position[0] + d[0] * t, 0, view.position[2] + d[2] * t];
    // Shadowed where the segment to the light crosses the plate's rectangle at y = 1.5.
    const s = (1.5 - hit[1]) / (light[1] - hit[1]);
    const sx = hit[0] + (light[0] - hit[0]) * s, sz = hit[2] + (light[2] - hit[2]) * s;
    if (sx >= 0.2 && sx <= 0.7 && sz >= -0.6 && sz <= -0.1) return 0;
    const to = light.map((v, a) => v - hit[a]) as Vec3, far = Math.hypot(...to);
    const vl = -(d[0] * to[0] + d[1] * to[1] + d[2] * to[2]) / far;
    return 6 / (far * far) * (to[1] / far) * lobe(vl) / Math.PI;
  };
  let worst = 0, shadowed = 0;
  for (let p = 0; p < width * height; p++) {
    const x = p % width, y = Math.floor(p / width);
    // The mean over the pixel on an 8 × 8 grid; a pixel the shadow's edge crosses is left out.
    let sum = 0, lit = 0;
    for (let k = 0; k < 64; k++) sum += value(x + (k % 8 + 0.5) / 8, y + (Math.floor(k / 8) + 0.5) / 8) / 64;
    // Points out to the pixel's border and half a step past it.
    for (let k = 0; k < 121; k++) if (value(x + (k % 11 - 1) / 8 * 1, y + (Math.floor(k / 11) - 1) / 8) > 0) lit++;
    edge[p] = lit > 0 && lit < 121 ? 1 : 0;
    if (lit === 0) shadowed++;
    for (let c = 0; c < 3; c++) {
      expected[p * 3 + c] = sum * albedo[c];
      if (!edge[p]) worst = Math.max(worst, Math.abs(got.radiance[p * 3 + c] - expected[p * 3 + c]));
    }
  }
  const scale = Math.max(...expected);
  check('direct light and its shadow match the closed form at every pixel', worst < 0.004 * scale && shadowed > 20,
    { worstOverPeak: round(worst / scale), shadowedPixels: shadowed, samples: got.samples[0] });
  tracer.destroy();
}

async function furnace(device: GPUDevice): Promise<void> {
  // A white-furnace pair: a floor under a uniform sky keeps the lobe's directional albedo.
  const sky: Vec3 = [1, 1, 1];
  const floor = { ...rectangle([-50, 0, 50], [100, 0, 0], [0, 0, -100]), albedo: [1, 1, 1] as Vec3 };
  const down: View = { position: [0, 1, 0], target: [0, 0, 0], up: [0, 0, -1], fovY: 0.02 };
  const open = await createPathTracer(device, { meshes: [floor], sky }, { width: 32, height: 32, bounces: 4 });
  const sunk = await image(open, down, 8192);
  const expected = furnaceAlbedo();
  check('a white floor under a uniform sky reflects the lobe\'s directional albedo',
    Math.abs(mean(sunk.radiance, 0) / expected - 1) < 0.003, { measured: round(mean(sunk.radiance, 0)), expected: round(expected) });
  open.destroy();
  // A glowing sphere, seen from its centre along the normal: every bounce counts.
  const e: Vec3 = [1, 0.5, 0.25], rho = 0.6;
  const sphere = innerSphere(2, 48, [rho, rho, rho], e);
  const closed = await createPathTracer(device, { meshes: [sphere] }, { width: 32, height: 32, bounces: 16 });
  const inside = await image(closed, { position: [0, 0, 0], target: [0, 0, -1], up: [0, 1, 0], fovY: 0.3 }, 4096);
  for (let c = 0; c < 3; c++) {
    const want = sphereRadiance(e[c], rho), got = mean(inside.radiance, c);
    check(`the glowing sphere sums its series, channel ${c}`, Math.abs(got / want - 1) < 0.005, { measured: round(got), expected: round(want) });
  }
  closed.destroy();
}

/** A closed room with a red and a green wall, two blocks and one lamp: against the CPU image, and convergence. */
async function converge(device: GPUDevice): Promise<void> {
  const shell = room([-1, -1, -1], [1, 1, 1], [0.7, 0.7, 0.7]);
  const meshes = [
    shell,
    { ...rectangle([-0.999, -1, -1], [0, 2, 0], [0, 0, 2]), albedo: [0.7, 0.1, 0.1] as Vec3 },
    { ...rectangle([0.999, -1, 1], [0, 2, 0], [0, 0, -2]), albedo: [0.1, 0.6, 0.1] as Vec3 },
    solid([-0.6, -1, -0.5], [-0.1, 0.1, 0], [0.7, 0.7, 0.7]),
    solid([0.15, -1, -0.1], [0.65, -0.45, 0.4], [0.3, 0.3, 0.8]),
    solid([-0.25, 0.98, -0.25], [0.25, 0.99, 0.25], [0, 0, 0], [6, 5, 4]),
  ];
  const lamp = { position: [0, 0.8, 0] as Vec3, intensity: 0.6, color: [1, 0.9, 0.8] as Vec3 };
  const view: View = { position: [0, 0, 0.95], target: [0, -0.15, 0], up: [0, 1, 0], fovY: 1.3 };
  const width = 40, height = 30;
  const scene = { meshes, lights: [{ kind: 'point' as const, ...lamp }] };
  const tracer = await createPathTracer(device, scene, { width, height, bounces: 3, seed: 7 });
  const other = await createPathTracer(device, scene, { width, height, bounces: 3, seed: 1234 });
  const reference = (await image(other, view, 32768)).radiance;
  const start = performance.now();
  const cpu = cpuImage(meshes, [lamp], [0, 0, 0], view, width, height, 1024, 4);
  const cpuSeconds = (performance.now() - start) / 1000;
  const rows: Record<string, number>[] = [];
  for (const samples of [1, 4, 16, 64, 256, 1024, 4096]) {
    const raw = await image(tracer, view, samples);
    const denoised = await tracer.read({ denoise: true });
    rows.push({ samples: raw.samples[0], raw: round(error(raw.radiance, reference)), denoised: round(error(denoised.radiance, reference)) });
  }
  harness.stats.convergence = rows;
  const at = (n: number): Record<string, number> => rows.find(r => r.samples === n)!;
  check('the error falls about as 1/√samples', at(1024).raw < 0.3 * at(64).raw && at(4096).raw < 0.6 * at(1024).raw, { rows: JSON.stringify(rows) });
  check('the denoiser lowers the error at low sample counts', at(4).denoised < 0.5 * at(4).raw && at(16).denoised < 0.7 * at(16).raw,
    { raw4: at(4).raw, denoised4: at(4).denoised, raw16: at(16).raw, denoised16: at(16).denoised });
  // The CPU image at 1024 samples carries its own noise; the means compare without it.
  const means = [0, 1, 2].map(c => mean(reference, c) / mean(cpu, c));
  check('the converged image agrees with the brute-force CPU image', means.every(r => Math.abs(r - 1) < 0.01) && error(reference, cpu) < 0.08,
    { meanRatio: JSON.stringify(means.map(round)), rms: round(error(reference, cpu)), cpuSeconds: round(cpuSeconds) });
  // A restart repeats the first samples bit for bit, whatever restarted it.
  tracer.reset();
  await tracer.accumulate(view, 1);
  const first = (await tracer.read()).radiance;
  const same = (a: Float32Array, b: Float32Array): boolean => a.every((v, i) => Object.is(v, b[i]));
  await tracer.accumulate(view, 9);
  tracer.setSky([0, 0, 0]);
  await tracer.accumulate(view, 1);
  const afterScene = await tracer.read();
  await tracer.accumulate({ ...view, position: [0.1, 0, 0.95] }, 1);
  const moved = await tracer.read();
  await tracer.accumulate(view, 1);
  const back = await tracer.read();
  check('a reset, a scene change and a camera move restart at a fresh first sample',
    same(afterScene.radiance, first) && moved.samples[0] === 1 && !same(moved.radiance, first) && same(back.radiance, first),
    { samplesAfterMove: moved.samples[0] });
  tracer.setLight(0, { kind: 'point', ...lamp, intensity: 0 });
  tracer.setMeshEmission(5, [0, 0, 0]);
  tracer.step(view);
  const dark = await tracer.read();
  check('the light and emission setters reach the kernel', dark.radiance.every(v => v === 0), { mean: mean(dark.radiance, 0) });
  const before = tracer.samples;
  const controller = new AbortController();
  controller.abort();
  let aborted = false;
  await tracer.accumulate(view, 100, controller.signal).catch(() => { aborted = true; });
  check('an aborted signal stops accumulating', aborted && tracer.samples === before, { before, after: tracer.samples });
  tracer.destroy();
  other.destroy();
  // The picture: denoised at 64 samples.
  const shown = await createPathTracer(device, scene, {
    width: canvas.width, height: canvas.height, bounces: 3, format: navigator.gpu.getPreferredCanvasFormat(), exposure: 1.5,
  });
  const context = canvas.getContext('webgpu') as GPUCanvasContext;
  context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
  await shown.accumulate(view, 64);
  shown.present(context.getCurrentTexture().createView(), { denoise: true });
  shown.destroy();
}

/** A closed room under a bright sky with a lamp outside: any light inside came through a crack. */
async function leaks(device: GPUDevice): Promise<void> {
  const meshes = [
    room([-2.3, 0, -3.1], [2.7, 2.9, 1.9], [0.8, 0.8, 0.8]),
    solid([-0.5, 0, -1], [0.3, 0.9, -0.2], [0.8, 0.8, 0.8]),
  ];
  const tracer = await createPathTracer(device, {
    meshes, sky: [100, 100, 100], lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], intensity: 100 }],
  }, { width: 512, height: 512, bounces: 8, pathsPerStep: 262144 });
  const got = await image(tracer, { position: [0.9, 1.3, 1.1], target: [-0.6, 0.5, -1.4], up: [0, 1, 0], fovY: 1.5 }, 64);
  let lit = 0, escaped = 0;
  for (let p = 0; p < 512 * 512; p++) {
    if (got.radiance[p * 3] !== 0) lit++;
    escaped += got.escaped[p];
  }
  const paths = 512 * 512 * 64;
  harness.stats.leaks = { paths, litPixels: lit, escapedPrimary: escaped, meanRadiance: mean(got.radiance, 0) };
  // The room holds no light of its own, so a lit pixel means a ray left through an edge.
  check('a closed room stays dark', escaped === 0 && lit < 512 * 512 * 0.001, harness.stats.leaks as Record<string, number>);
  tracer.destroy();
}

/**
 * More than 65,535 workgroups, the limit of one dimension: the image takes 68,000 and its largest step 65,536. A small
 * floor under a plain sky, so every pixel above the horizon has the sky's radiance from its first sample.
 */
async function large(device: GPUDevice): Promise<void> {
  const width = 2560, height = 1700;
  if (Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize) < width * height * 64) return;
  const tracer = await createPathTracer(device, { meshes: [{ ...rectangle([-1, 0, 1], [2, 0, 0], [0, 0, -2]), albedo: [0.5, 0.5, 0.5] }], sky: [0.25, 0.5, 1] },
    { width, height, bounces: 1, pathsPerStep: 4194304 });
  const view: View = { position: [0, 1, 4], target: [0, 1, 0], up: [0, 1, 0], fovY: 1 };
  await tracer.accumulate(view, 1);
  for (const denoise of [false, true]) {
    const got = await tracer.read({ denoise });
    // The top row and the middle one see the sky; the last pixel is the last a step traces.
    const sky = [0, width * (height / 4), width * height - 1].every((p, k) =>
      got.samples[p] >= 1 && (k === 2 || Math.abs(got.radiance[p * 3 + 2] - 1) < 1e-3));
    let untraced = 0, black = 0;
    for (let p = 0; p < width * height; p++) {
      if (got.samples[p] === 0) untraced++;
      if (got.radiance[p * 3 + 2] === 0) black++;
    }
    check(`an image above 65,535 workgroups is traced whole${denoise ? ', denoised too' : ''}`,
      sky && untraced === 0 && black < width * height * 0.01, { untraced, black });
  }
  tracer.destroy();
}

async function throughput(device: GPUDevice): Promise<void> {
  const meshes = [room([-4, 0, -4], [4, 3, 4], [0.6, 0.6, 0.6], [0.1, 0.1, 0.1]), solid([-1, 0, -1], [0, 1, 0], [0.5, 0.5, 0.5])];
  const tracer = await createPathTracer(device, { meshes, lights: [{ kind: 'point', position: [1, 2, 1], intensity: 4 }] },
    { width: 1280, height: 720, bounces: 3, pathsPerStep: 1280 * 720 });
  const view: View = { position: [2, 1.5, 3], target: [0, 0.5, 0], up: [0, 1, 0], fovY: 1 };
  await tracer.accumulate(view, 2);
  const start = performance.now();
  await tracer.accumulate(view, 34);
  const ms = (performance.now() - start) / 32;
  harness.stats.throughput = { pixels: 1280 * 720, bounces: 3, msPerSample: round(ms), millionPathsPerSecond: round(1280 * 720 / ms / 1000) };
  tracer.destroy();
}

try {
  if (new URLSearchParams(location.search).get('backend') === 'webgl2') {
    harness.stats.backend = 'webgl2';
    await refusal();
  } else {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('No WebGPU adapter');
    const device = await adapter.requestDevice({
      requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize },
    });
    device.addEventListener('uncapturederror', e => fail((e as GPUUncapturedErrorEvent).error.message));
    harness.stats.backend = 'webgpu';
    harness.stats.adapter = `${adapter.info.vendor} ${adapter.info.architecture} ${adapter.info.description}`;
    await direct(device);
    await furnace(device);
    await converge(device);
    await leaks(device);
    await large(device);
    await throughput(device);
  }
} catch (e) {
  fail(e instanceof Error ? e.stack ?? e.message : String(e));
}
document.getElementById('report')!.textContent = JSON.stringify(harness.stats, null, 1);
finishChecks();
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
tick();
