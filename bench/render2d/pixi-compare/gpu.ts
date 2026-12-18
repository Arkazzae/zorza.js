import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { prepareGpu } from '../pixi-blocks/gpu.ts';
import { pixi, zorza, type Adapter } from './adapters.ts';
import { glCount, gpuCounters, type Counts } from './counters.ts';
import { height, opaquePixelsMatch, width } from './fixture.ts';
import { observeShift } from './shift.ts';

declare const PIXI_SMALL_FRAMES: boolean;
const frames = typeof PIXI_SMALL_FRAMES !== 'undefined' && PIXI_SMALL_FRAMES;

type Engine = 'zorza' | 'pixi';
interface Row { name: Engine; canvas: HTMLCanvasElement; adapter: Adapter }
const warmup = 16, samples = frames ? 120 : 48;
const software = /swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i;
const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

function capture(row: Row, phase: number): Uint8ClampedArray {
  row.adapter.draw(phase);
  if (row.canvas.width !== width || row.canvas.height !== height) throw new Error('Unexpected canvas dimensions');
  return readCanvas(row.canvas);
}

function compare(name: string, a: Uint8ClampedArray, b: Uint8ClampedArray): void {
  const opaque = opaquePixelsMatch(a, b), diff = diffImages(a, b, width);
  check(name, opaque && diff.pixels === 0, { ...diff, opaque });
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const backend = params.get('backend'), engine = params.get('engine'), scene = params.get('case');
  const version = params.get('pixi-version');
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error('Unknown backend ' + backend);
  if (engine !== 'zorza' && engine !== 'pixi') throw new Error('Unknown engine ' + engine);
  if (scene !== 'sprites16' && scene !== 'sprites17' && scene !== 'labels') throw new Error('Unknown case ' + scene);
  if (version !== '8.23.0') throw new Error('Expected PixiJS 8.23.0');
  const textures = { sprites16: 16, sprites17: 17, labels: 0 }[scene];
  const order: Engine[] = [engine, engine === 'zorza' ? 'pixi' : 'zorza'];
  const sheet = document.querySelector('canvas')!;
  sheet.width = width * 2;
  sheet.height = height;
  const ctx = sheet.getContext('2d')!;
  const errors: string[] = [], renderers: string[] = [], devices: GPUDevice[] = [], rows: Row[] = [];
  const stats = harness.stats, api: Partial<Record<Engine, Counts>> = {};
  Object.assign(stats, { backend, engine, case: scene, pixi: version, width, height, warmup, samples, paints: 1,
    checks, errors, renderers, api });

  // Wrap the timer's requestDevice so the first device can be checked against the measured canvas.
  const measure = frames ? null : prepareGpu(backend === 'webgpu');
  let firstImage: Uint8ClampedArray | undefined;
  if (frames) {
    // Preload PixiJS before timing setup, as in the block comparison.
    const path = './pixi.min.mjs';
    await import(path);
  }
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
    for (const name of order) {
      const canvas = document.createElement('canvas');
      const sample = frames && !rows.length ? (await import('../pixi-blocks/frames.ts')).startFrameWindow(backend === 'webgpu', 1) : null;
      if (sample) {
        canvas.width = width;
        canvas.height = height;
      }
      const adapter = name === 'zorza' ? await zorza(canvas, backend, textures, errors) : await pixi(canvas, backend, textures);
      rows.push({ name, canvas, adapter });
      if (sample) {
        stats.frames = await sample(name, n => adapter.draw(n & 1), () => {
          if (canvas.width !== width || canvas.height !== height) throw new Error('Unexpected first canvas dimensions');
          firstImage = readCanvas(canvas);
        }, canvas, adapter.stats);
      }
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
    const initial = rows.map((row, i) => i === 0 && firstImage ? firstImage : capture(row, 0));
    // PixiJS can configure its presentation canvas on the first render.
    if (backend === 'webgpu') {
      for (const [i, row] of rows.entries()) {
        const config = (row.canvas.getContext('webgpu') as GPUCanvasContext | null)?.getConfiguration();
        if (config?.device !== devices[i]) throw new Error('Unexpected WebGPU device for ' + row.name);
      }
    }
    compare('phase 0', initial[0], initial[1]);
    const moved = rows.map(row => capture(row, 1));
    compare('phase 1', moved[0], moved[1]);
    for (const [i, row] of rows.entries()) {
      ctx.putImageData(new ImageData(new Uint8ClampedArray(moved[i]), width, height), row.name === 'zorza' ? 0 : width, 0);
    }
    const changed = diffImages(initial[0], moved[0], width).pixels;
    stats.changed = changed;
    check('motion', changed > 0, { changed });
    if (checks.some(c => !c.pass)) return;

    await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
    if (measure) {
      const first = rows[0];
      const result = await measure(first.canvas, devices[0], n => first.adapter.draw(n & 1), warmup, samples);
      stats.gpu = { name: engine, ...result };
    }

    // Both rows are in phase 1 after the even number of alternating frames.
    for (const [i, row] of rows.entries()) compare(row.name + ' replay', initial[i], capture(row, 0));
    const counter = backend === 'webgpu' ? gpuCounters() : null;
    for (const [i, row] of rows.entries()) {
      const draw = () => row.adapter.draw(1);
      const work = counter ? counter(draw) : glCount(row.canvas.getContext('webgl2')!, draw);
      api[row.name] = work;
      check(row.name + ' draws', work.draws > 0, { ...work });
      if (backend === 'webgl2' && textures && row.name === 'zorza' && work.bufferBytes === 0) {
        // A uniform can move the resident batch. Verify both transitions against PixiJS after
        // the timing window, then repeat the last phase as a negative control.
        const expected = [initial[1 - i], moved[1 - i]], start = readCanvas(row.canvas);
        if (!opaquePixelsMatch(start, expected[1]) || diffImages(start, expected[1], width).pixels) {
          throw new Error('Stationary or incorrect WebGL update');
        }
        const left = observeShift(row.canvas, row.adapter, 0, expected, start);
        const right = observeShift(row.canvas, row.adapter, 1, expected, left.image);
        const idle = observeShift(row.canvas, row.adapter, 1, expected, right.image);
        stats.shiftReplay = [left.record, right.record, idle.record];
      }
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
    check('no validation errors', errors.length === 0, { errors: errors.join('\n') });
  } finally {
    if (request) GPUAdapter.prototype.requestDevice = request;
    for (const row of rows) row.adapter.close();
  }
}

main().then(() => {
  finishChecks();
  function loop(): void { harness.frame++; requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}).catch(error => fail(String(error?.stack ?? error)));
