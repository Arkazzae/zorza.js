import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { prepareGpu } from '../pixi-blocks/gpu.ts';
import { loadPixi, zorza, type Adapter } from './adapters.ts';
import { glCount, gpuCounters, type Counts } from '../pixi-compare/counters.ts';
import { height, width, reference, inspect, tolerance, alphaTolerance } from './fixture.ts';

import { firstSubmission, submissions, frames } from './windows.ts';
type Engine = 'zorza' | 'pixi';
interface Row { name: Engine; canvas: HTMLCanvasElement; adapter: Adapter }
const warmup = 16, samples = 48;
const software = /swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i;
const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

function capture(row: Row, phase: number): Uint8ClampedArray {
  row.adapter.draw(phase, true);
  if (row.canvas.width !== width || row.canvas.height !== height) throw new Error('Unexpected canvas dimensions');
  return readCanvas(row.canvas);
}

function compare(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  const rgb = diffImages(a, b, width);
  let alpha = 0;
  for (let i = 3; i < a.length; i += 4) if (a[i] !== b[i]) alpha++;
  return { ...rgb, alpha, exact: !rgb.pixels && !alpha };
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const backend = params.get('backend'), engine = params.get('engine'), timing = params.get('gpu') === '1';
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error('Unknown backend ' + backend);
  if (engine !== 'zorza' && engine !== 'pixi') throw new Error('Unknown engine ' + engine);
  const scene = params.get('scene');
  if (scene !== 'canvas' && scene !== 'layer' && scene !== 'layer-batched') throw new Error('Unknown target scene');
  const batchTextures = scene === 'layer-batched';
  const direct = scene === 'canvas', space = params.get('space') ?? 'native';
  const linear = space !== 'native';
  const mode = params.get('mode') ?? 'images', paints = Number(params.get('paints') ?? 1);
  if (!['images', 'cpu', 'gpu', 'frames'].includes(mode) || timing !== (mode === 'gpu') || (mode === 'cpu' ? ![8, 32].includes(paints) : paints !== 1)) throw new Error('Invalid measurement');
  const version = '8.23.0', order: Engine[] = [engine, engine === 'zorza' ? 'pixi' : 'zorza'];
  const sheet = document.querySelector('canvas')!;
  sheet.width = width * 2;
  sheet.height = height * 2;
  const ctx = sheet.getContext('2d')!;
  const errors: string[] = [], renderers: string[] = [], devices: GPUDevice[] = [], rows: Row[] = [];
  const stats = harness.stats, api: Partial<Record<Engine, Counts>> = {};
  const images: Record<string, unknown> = {}, comparisons: ReturnType<typeof compare>[] = [];
  Object.assign(stats, { backend, engine, pixi: version, width, height, timing, tolerance, alphaTolerance,
    checks, errors, renderers, api, images, comparisons, direct, batchTextures, linear, space, mode, diagnostic: true });
  const pixi = await loadPixi();
  // Wrap the timer's requestDevice so the first device can be checked against the measured canvas.
  const original = backend === 'webgpu' ? GPUAdapter.prototype.requestDevice : undefined;
  const measure = timing ? prepareGpu(backend === 'webgpu') : null;
  const request = backend === 'webgpu' ? GPUAdapter.prototype.requestDevice : undefined;
  if (request) {
    GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, options?: GPUDeviceDescriptor) {
      const info = this.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
      const fallback = info?.isFallbackAdapter ?? (this as { isFallbackAdapter?: boolean }).isFallbackAdapter;
      const name = [info?.vendor, info?.architecture, info?.device, info?.description].filter(Boolean).join(' ');
      if (!name || fallback !== false || software.test(name)) throw new Error('Unconfirmed WebGPU hardware ' + name);
      const device = await request.call(this, options);
      devices.push(device);
      renderers.push(name);
      device.addEventListener('uncapturederror', e => errors.push((e as GPUUncapturedErrorEvent).error.message));
      void device.lost.then(info => { if (info.reason !== 'destroyed') errors.push('WebGPU device lost ' + info.message); });
      return device;
    };
  }
  try {
    const initial: Uint8ClampedArray[] = [];
    for (const name of order) {
      const { row: { canvas }, firstDrawMs, firstUseMs } = await firstSubmission(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const adapter = name === 'zorza' ? await zorza(canvas, backend, errors, direct, batchTextures) : await pixi(canvas, backend, direct, space);
        const row = { name, canvas, adapter };
        rows.push(row);
        return row;
      });
      if (name === engine) stats.first = { name, firstDrawMs, firstUseMs };
      initial.push(readCanvas(canvas));
      if (backend === 'webgpu') {
        if (devices.length !== rows.length) throw new Error('Expected one WebGPU device per engine');
      } else {
        const gl = canvas.getContext('webgl2');
        if (!gl || gl.isContextLost()) throw new Error('Expected a live WebGL 2 context');
        const debug = gl.getExtension('WEBGL_debug_renderer_info');
        const renderer = debug && String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? '');
        if (!renderer || software.test(renderer)) throw new Error('Unconfirmed WebGL hardware ' + renderer);
        renderers.push(renderer);
      }
    }
    if (new Set(renderers).size !== 1) throw new Error('Different adapters ' + renderers.join(', '));

    // PixiJS can configure its presentation canvas on the first render.
    if (backend === 'webgpu') {
      for (const [i, row] of rows.entries()) {
        const config = (row.canvas.getContext('webgpu') as GPUCanvasContext | null)?.getConfiguration();
        if (config?.device !== devices[i]) throw new Error('Unexpected WebGPU device for ' + row.name);
      }
    }

    const moved = rows.map(row => capture(row, 1));
    const seen = new Map<Engine, string>();
    for (const [phase, frames] of [initial, moved].entries()) {
      const expected = reference(phase, direct);
      for (const [i, row] of rows.entries()) {
        const pixels = frames[i], name = row.name;
        const linearRef = inspect(pixels, expected, 'linear'), encoded = inspect(pixels, expected, 'encoded');
        const model = linearRef.matches === encoded.matches ? 'unknown' : linearRef.matches ? 'linear' : 'encoded';
        const probe = (x: number, y: number) => Array.from(pixels.subarray(4 * (y * width + x), 4 * (y * width + x + 1)));
        images[name + phase] = { model, linear: linearRef, encoded, layerBytes: row.adapter.layerBytes, targetBytes: row.adapter.targetBytes, format: row.adapter.format,
          black: [probe(0, 0), probe(64, 92), probe(120, 200)], white: [probe(256, 0), probe(320, 92), probe(376, 200)] };
        check(name + ' model ' + phase, model !== 'unknown' && (model === (name === 'zorza' || linear ? 'linear' : 'encoded')) &&
          (!phase || seen.get(name) === model), { model, linearMax: linearRef.max, encodedMax: encoded.max,
            linearAlpha: linearRef.alphaError, encodedAlpha: encoded.alphaError });
        seen.set(name, model);
        ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), name === 'zorza' ? 0 : width, phase * height);
      }
      const z = order.indexOf('zorza');
      comparisons.push(compare(frames[z], frames[1 - z]));
    }
    stats.parity = comparisons.every(c => c.exact);
    for (const [i, row] of rows.entries()) {
      const motion = compare(initial[i], moved[i]), replay = compare(initial[i], capture(row, 0));
      check(row.name + ' motion and replay', motion.pixels > 0 && replay.exact,
        { motion: motion.pixels, mismatches: replay.pixels, alpha: replay.alpha });
    }
    await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
    const admitted = checks.every(c => c.pass) && !errors.length && stats.parity === true;
    if (admitted && mode === 'cpu') {
      stats.cpu = await submissions(rows[order.indexOf('zorza')].adapter.draw, rows[order.indexOf('pixi')].adapter.draw, engine, paints);
    }
    if (admitted && mode === 'frames') stats.frames = await frames(rows[0].adapter.draw, backend === 'webgpu');
    if (measure && admitted) {
      const first = rows[0];
      stats.gpu = { name: engine, warmup, samples, paints: 1, ...await measure(first.canvas, devices[0], n => first.adapter.draw(n & 1), warmup, samples) };
    }
    // Count after the optional timing window. Never time a readback or a counter.
    for (const row of rows) row.adapter.draw(0);
    const counter = backend === 'webgpu' ? gpuCounters() : null;
    for (const [i, row] of rows.entries()) {
      const draw = () => row.adapter.draw(1);
      const work = counter ? counter(draw) : glCount(row.canvas.getContext('webgl2')!, draw);
      const replay = compare(moved[i], readCanvas(row.canvas));
      api[row.name] = work;
      const expectedDraws = row.name === 'pixi' ? (direct ? 1 : 2) + Number(linear) : direct ? 2 : batchTextures ? 4 : 5;
      check(row.name + ' draws', work.draws === expectedDraws && work.textureBytes === 0 && replay.exact,
        { ...work, expectedDraws, mismatches: replay.pixels, alpha: replay.alpha });
    }
    await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
    await tick();
    await tick();
    if (backend === 'webgl2') {
      for (const row of rows) {
        const gl = row.canvas.getContext('webgl2')!;
        if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) errors.push(row.name + ' WebGL context lost or invalid');
      }
    }
  } finally {
    if (original) GPUAdapter.prototype.requestDevice = original;
    for (const row of rows) row.adapter.close();
  }
  check('no validation errors', errors.length === 0, { errors: errors.join('\n') });
}

main().then(() => {
  finishChecks();
  function loop(): void { harness.frame++; requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}).catch(error => fail(String(error?.stack ?? error)));
