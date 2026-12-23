// GPU check of bakeLightmapsGpu (zorzajs/gi/gpu) against the CPU bake (zorzajs/gi bakeLightmaps) and the path tracer:
// error and time against the CPU bake, the denoiser, seams, texels inside solids, agreement with the converged camera
// image, and the result loaded into a scene on either backend. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/gi-bake-check/index.html --mode origin --frames 5 --timeout 300
// With `backend=webgl2` the scene renders on WebGL 2 from the same GPU bake; where that browser gives no WebGPU adapter
// beside WebGL 2, the page draws the CPU bake, as an application would. A failed check sets __zorza.error.

import { createEngine } from '../../src/engine.ts';
import { diffuseGiMeshes, bakeLightmaps, type LightmapBake, type LightmapBakeOptions } from '../../src/gi/index.ts';
import { bakeLightmapsGpu, createPathTracer } from '../../src/gi/gpu.ts';
import { lightmapAtlas } from '../../src/gi/lightmaps.ts';
import { findSeams, seamStep } from '../../src/gi/path/lightmap-filter.ts';
import { check, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { glow, room, sealed } from './fixtures.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const round = (v: number): number => Number(v.toPrecision(4));
const SKY = [0.5, 0.6, 0.8];
const LIGHTS = [{ kind: 'point' as const, position: [0.8, 1.4, 0.6], intensity: 4, color: [1, 0.9, 0.8] }];
const SIZE = 32, SIDE = 2;

function half(h: number): number {
  const e = (h >>> 10) & 31, m = h & 1023;
  return e === 0 ? m * 2 ** -24 : (1024 + m) * 2 ** (e - 25);
}

const decode = (bake: LightmapBake<never>): Float32Array => Float32Array.from(bake.lightmaps.data, half);

/** Texels (first-layer offsets) that hold light in the reference, per receiver texel covered by a chart. */
function covered(reference: Float32Array, pixels: number): number[] {
  const out: number[] = [];
  for (let p = 0; p < pixels; p++) {
    let total = 0;
    for (let c = 0; c < 3; c++) total += reference[p * 4 + c] + reference[(p + pixels) * 4 + c];
    if (total > 0.02) out.push(p);
  }
  return out;
}

/** RMS of the difference of the two layers' sum over the RMS of the reference, and the ratio of the means. */
function compare(a: Float32Array, b: Float32Array, pixels: number, texels: readonly number[]): { rms: number; ratio: number } {
  let sum = 0, scale = 0, one = 0, two = 0;
  for (const p of texels) {
    for (let c = 0; c < 3; c++) {
      const x = a[p * 4 + c] + a[(p + pixels) * 4 + c], y = b[p * 4 + c] + b[(p + pixels) * 4 + c];
      sum += (x - y) ** 2; scale += y * y; one += x; two += y;
    }
  }
  return { rms: round(Math.sqrt(sum / scale)), ratio: round(one / two) };
}

async function bakes(device: GPUDevice): Promise<{ cpu: LightmapBake<never>; gpu: LightmapBake<never> }> {
  const content = room();
  const options: LightmapBakeOptions = { tileSize: SIZE, tilesPerSide: SIDE, samples: 1024, bounces: 3, sky: SKY, lights: LIGHTS };
  let start = performance.now();
  const cpu = await bakeLightmaps(content as never, options) as LightmapBake<never>;
  const cpuSeconds = (performance.now() - start) / 1000;
  // Once before timing, so that the shaders are compiled.
  await bakeLightmapsGpu(device, content as never, { ...options, samples: 1 });
  start = performance.now();
  const same = await bakeLightmapsGpu(device, content as never, { ...options, viewFresnel: false, denoise: false, blendSeams: false });
  const gpuSeconds = (performance.now() - start) / 1000;
  start = performance.now();
  const full = await bakeLightmapsGpu(device, content as never, options);
  const fullSeconds = (performance.now() - start) / 1000;
  const reference = await bakeLightmapsGpu(device, content as never,
    { ...options, viewFresnel: false, denoise: false, blendSeams: false, samples: 32768, seed: 99 });
  // Times at a size where tracing, not setup, dominates.
  const large = { ...options, tileSize: 128, samples: 1024 };
  start = performance.now();
  const largeCpu = await bakeLightmaps(content as never, large);
  const largeCpuSeconds = (performance.now() - start) / 1000;
  start = performance.now();
  await bakeLightmapsGpu(device, content as never, large);
  const largeGpuSeconds = (performance.now() - start) / 1000;
  harness.stats.times = {
    texels: largeCpu.coveredTexels, paths: largeCpu.paths, cpuSeconds: round(largeCpuSeconds), gpuSeconds: round(largeGpuSeconds),
    speedup: round(largeCpuSeconds / largeGpuSeconds),
  };
  const pixels = cpu.lightmaps.width ** 2, a = decode(cpu), b = decode(same as never), r = decode(reference as never);
  const texels = covered(a, pixels);
  const parity = compare(b, a, pixels, texels), cpuError = compare(a, r, pixels, texels), gpuError = compare(b, r, pixels, texels);
  harness.stats.bake = {
    coveredTexels: cpu.coveredTexels, samples: 1024, cpuSeconds: round(cpuSeconds), gpuSeconds: round(gpuSeconds),
    gpuFilteredSeconds: round(fullSeconds), speedup: round(cpuSeconds / gpuSeconds),
    gpuAgainstCpu: parity, cpuAgainstReference: cpuError, gpuAgainstReference: gpuError,
    rasterLobeAgainstCpu: compare(decode(full as never), a, pixels, texels),
  };
  check('the GPU bake has the CPU bake\'s layout and statics', same.coveredTexels === cpu.coveredTexels && same.paths === cpu.paths
    && JSON.stringify(same.statics) === JSON.stringify(cpu.statics) && same.lightmaps.data.length === cpu.lightmaps.data.length,
    { covered: same.coveredTexels });
  check('in the CPU bake\'s lobe it matches the CPU bake within its noise',
    Math.abs(parity.ratio - 1) < 0.01 && gpuError.rms < 1.3 * cpuError.rms && Math.abs(gpuError.ratio - 1) < 0.01,
    { parity: JSON.stringify(parity), cpu: JSON.stringify(cpuError), gpu: JSON.stringify(gpuError) });

  // The filter at low sample counts, against the same lobe's reference.
  const rows: Record<string, number>[] = [];
  for (const samples of [16, 64, 256]) {
    const plain = { ...options, viewFresnel: false, blendSeams: false, samples };
    const raw = await bakeLightmapsGpu(device, content as never, { ...plain, denoise: false });
    const filtered = await bakeLightmapsGpu(device, content as never, plain);
    rows.push({ samples, raw: compare(decode(raw as never), r, pixels, texels).rms,
      denoised: compare(decode(filtered as never), r, pixels, texels).rms });
  }
  harness.stats.denoise = rows;
  check('the chart filter lowers the error at 16 and 64 samples', rows[0].denoised < 0.7 * rows[0].raw && rows[1].denoised < 0.85 * rows[1].raw,
    { rows: JSON.stringify(rows) });

  // Seams. The CPU bake's own, measured on the same points.
  const atlas = lightmapAtlas(content as never, options);
  const filled = new Uint8Array(pixels * atlas.atlasCount);
  for (let p = 0; p < filled.length; p++) filled[p] = a[p * 4 + 3] > 0 ? 1 : 0;
  const seams = findSeams(atlas, content as never, cpu.statics as never, filled);
  const cpuStep = seamStep(a, pixels, seams);
  harness.stats.seams = { cpuSamples: seams.length, cpuStep: round(cpuStep), ...full.seams,
    stepEncoded: round(seamStep(decode(full as never), pixels, seams)) };
  check('seams step by less than 1/255 after tone mapping', full.seams.samples > 100 && full.seams.stepAfter < 1,
    harness.stats.seams as Record<string, number>);
  check('texels inside the box take their neighbours', full.embeddedTexels > 0 && same.embeddedTexels === full.embeddedTexels,
    { embedded: full.embeddedTexels });

  let cancelled = false, tiles = 0;
  const signal = { aborted: false, throwIfAborted(): void { if (this.aborted) throw new Error('aborted'); } };
  await bakeLightmapsGpu(device, content as never, { ...options, samples: 4, signal, onProgress: () => { tiles++; signal.aborted = true; } })
    .catch(() => { cancelled = true; });
  check('an abort stops the bake after the tile in progress', cancelled && tiles === 1, { tiles });
  return { cpu, gpu: full as never };
}

/** A floor sealed in a box under a bright sky and a sun: any light in its lightmap came through a crack. */
async function leaks(device: GPUDevice): Promise<void> {
  const bake = await bakeLightmapsGpu(device, sealed() as never, {
    receivers: [0], tileSize: 256, samples: 256, bounces: 4, sky: [100, 100, 100], denoise: false,
    lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], intensity: 100 }],
  });
  let lit = 0;
  bake.lightmaps.data.forEach((v, i) => { if (i % 4 !== 3 && v !== 0) lit++; });
  harness.stats.leaks = { paths: bake.paths, litValues: lit };
  check('a sealed floor bakes black', lit === 0 && bake.paths > 1e7, harness.stats.leaks as Record<string, number>);
}

/** The camera looks straight down at a floor with no direct light: it sees albedo × (1 − F0) × the lightmap. */
async function camera(device: GPUDevice): Promise<void> {
  const content = glow();
  const bake = await bakeLightmapsGpu(device, content as never, {
    receivers: [0], tileSize: 64, samples: 8192, bounces: 3, sky: [0.3, 0.4, 0.5], denoise: false,
  });
  const meshes = await diffuseGiMeshes(content);
  const width = 24, height = 24;
  const tracer = await createPathTracer(device, { meshes, sky: [0.3, 0.4, 0.5] }, { width, height, bounces: 3, pathsPerStep: 1 << 20 });
  // 1.6 across the floor from 8 up: V·H stays at cos(θl / 2) within 6 degrees of the normal.
  const view = { position: [0.2, 8, 0], target: [0.2, 0, 0], up: [0, 0, -1], fovY: 2 * Math.atan(0.8 / 8) };
  await tracer.accumulate(view, 16384);
  const image = await tracer.read();
  tracer.destroy();
  const data = decode(bake as never), side = bake.lightmaps.width, { scale, offset } = bake.statics[0].lightmap!;
  let sum = 0, scaleSum = 0, one = 0, two = 0;
  for (let p = 0; p < width * height; p++) {
    const x = 0.2 + ((p % width + 0.5) / width * 2 - 1) * 0.8, z = ((Math.floor(p / width) + 0.5) / height * 2 - 1) * 0.8;
    // The floor quad's chart: u along +x from −2, v along −z from 2.
    const u = (offset[0] + (x + 2) / 4 * scale[0]) * side - 0.5, v = (offset[1] + (2 - z) / 4 * scale[1]) * side - 0.5;
    const ix = Math.floor(u), iy = Math.floor(v), fx = u - ix, fy = v - iy;
    for (let c = 0; c < 3; c++) {
      let value = 0;
      for (const [dx, dy, w] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]]) {
        const at = (iy + dy) * side + ix + dx;
        value += w * (data[at * 4 + c] + data[(at + side * side) * 4 + c]);
      }
      const expected = 0.6 * 0.96 * value, seen = image.radiance[p * 3 + c];
      sum += (seen - expected) ** 2; scaleSum += expected ** 2; one += seen; two += expected;
    }
  }
  const measured = { ratio: round(one / two), rms: round(Math.sqrt(sum / scaleSum)) };
  harness.stats.camera = measured;
  check('the lightmap matches the converged camera image', Math.abs(measured.ratio - 1) < 0.01 && measured.rms < 0.05, measured);
}

/** Loads each bake into a scene and reads the picture back. */
async function load(bake: LightmapBake<never>): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = 480; canvas.height = 300;
  canvas.style.cssText = 'width:480px;height:300px';
  document.body.prepend(canvas);
  const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60, onError: fail });
  engine.post.autoExposure = false;
  engine.post.taa = false;
  engine.post.dither = 0;
  const eye = engine.createCamera({ position: [0.6, 1.8, 3.4], target: [-0.2, 0.3, -0.5] });
  const content = room();
  const scene = await engine.createScene({ ...content, statics: bake.statics, lightmaps: bake.lightmaps, lights: [] } as never,
    { ambient: { intensity: 0 } });
  scene.envIntensity = 0;
  engine.frame(scene, eye, 16);
  engine.frame(scene, eye, 33);
  return readCanvas(canvas);
}

/** A browser whose WebGL 2 comes without a WebGPU adapter: the CPU bake is what such a page draws. */
async function cpuRoute(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.adapter = 'no WebGPU adapter: the CPU bake alone';
  const bake = await bakeLightmaps(room() as never, { tileSize: SIZE, tilesPerSide: SIDE, samples: 64, bounces: 3, sky: SKY, lights: LIGHTS });
  const picture = await load(bake as LightmapBake<never>);
  let lit = 0;
  for (let i = 0; i < picture.length; i += 4) if (picture[i] + picture[i + 1] + picture[i + 2] > 60) lit++;
  check('the CPU bake loads and lights the scene', lit > 20000, { litPixels: lit });
}

async function run(): Promise<void> {
  let message = '';
  await bakeLightmapsGpu(document.createElement('canvas').getContext('webgl2') as never, room() as never)
    .catch((e: Error) => { message = e.message; });
  check('a WebGL 2 context is refused with the CPU route named', /WebGPU device.*zorzajs\/gi/.test(message), { message });
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter && backend === 'webgl2') return cpuRoute();
  if (!adapter) throw new Error('No WebGPU adapter');
  const device = await adapter.requestDevice({
    requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize },
  });
  device.addEventListener('uncapturederror', e => fail((e as GPUUncapturedErrorEvent).error.message));
  harness.stats.backend = backend;
  harness.stats.adapter = `${adapter.info.vendor} ${adapter.info.architecture}`;
  const { cpu, gpu } = await bakes(device);
  await camera(device);
  await leaks(device);
  const one = await load(cpu), two = await load(gpu);
  let difference = 0, lit = 0;
  for (let i = 0; i < one.length; i += 4) {
    for (let c = 0; c < 3; c++) difference += Math.abs(one[i + c] - two[i + c]);
    if (two[i] + two[i + 1] + two[i + 2] > 60) lit++;
  }
  const measured = { meanDifference: round(difference / (one.length / 4 * 3)), litPixels: lit };
  harness.stats.render = measured;
  check('the GPU bake loads and lights the scene like the CPU bake', measured.meanDifference < 3 && lit > 20000, measured);
}

try {
  await run();
} catch (e) {
  fail(e instanceof Error ? e.stack ?? e.message : String(e));
}
document.getElementById('report')!.textContent = JSON.stringify(harness.stats, null, 1);
finishChecks();
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
tick();
