import { addTiledSprite, createEngine2D, tile, tiledSpriteHook } from '../../../src/2d/index.ts';
import { check, checks, cpuContext, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';

const width = 1920, height = 1080;
const region = { x: 13, y: 19, width: 32, height: 32 };
const offsets = [[0, 0], [1, -1], [-33, 65], [31, 31], [-32, 32], [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]];
const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

function atlas() {
  const data = new Uint8Array(64 * 64 * 4);
  // A magenta guard surrounds the asymmetric region. Each texel has a unique red/green pair.
  for (let i = 0; i < data.length; i += 4) data.set([255, 0, 255, 255], i);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    data.set([8 * x, 8 * y, 64 + ((x * 7 + y * 3) & 127), 255], 4 * ((region.y + y) * 64 + region.x + x));
  }
  return { width: 64, height: 64, data, filter: 'nearest' as const };
}

type Paint = (x: number, y: number) => void;

async function openPixi(canvas: HTMLCanvasElement, backend: string) {
  const path = './pixi.min.mjs';
  const P = await import(path);
  if (P.VERSION !== '8.23.0') throw new Error('Unexpected Pixi version ' + P.VERSION);
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  const context = backend === 'webgl2' ? canvas.getContext('webgl2', { alpha: false, antialias: false }) : undefined;
  if (context === null) throw new Error('Unavailable WebGL 2');
  await renderer.init({ canvas, context, width, height, resolution: 1, antialias: false, backgroundColor: 0, backgroundAlpha: 1 });
  const a = atlas();
  const source = new P.BufferImageSource({ resource: a.data, width: a.width, height: a.height,
    format: 'rgba8unorm', scaleMode: a.filter });
  const texture = new P.Texture({ source, frame: new P.Rectangle(region.x, region.y, region.width, region.height) });
  const stage = new P.Container(), sprite = new P.TilingSprite({ texture, width, height });
  stage.addChild(sprite);
  return {
    version: P.VERSION,
    draw(x: number, y: number) {
      // Pixi translates the tile origin. tile() selects the texel at the local origin.
      sprite.tilePosition.set(-(x % region.width), -(y % region.height));
      renderer.render(stage);
    },
    close() {
      stage.destroy({ children: true });
      texture.destroy(true);
      renderer.destroy();
    },
  };
}

async function cpu(zorza: Paint, pixi: Paint, firstEngine: string, paints: number) {
  const warmup = 16, samples = 48;
  const raw = [];
  function submit(draw: Paint, first: number) {
    const start = performance.now();
    for (let i = first; i < first + paints; i++) draw(i, -3 * i);
    return (performance.now() - start) / paints;
  }
  for (let n = 0; n < warmup + samples; n++) {
    await tick();
    const first = (n - 32) * paints;
    const pixiFirst = (n % 2 === 0) === (firstEngine === 'pixi');
    const a = submit(pixiFirst ? pixi : zorza, first);
    const b = submit(pixiFirst ? zorza : pixi, first);
    if (n >= warmup) raw.push({ zorza: pixiFirst ? b : a, pixi: pixiFirst ? a : b });
  }
  return { warmup, samples, paints, raw };
}

function compare(name: string, a: Uint8ClampedArray, b: Uint8ClampedArray) {
  const diff = diffImages(a, b, width);
  let alphaErrors = 0;
  for (let i = 3; i < a.length; i += 4) if (a[i] !== 255 || b[i] !== 255) alphaErrors++;
  check(name, a.length === width * height * 4 && b.length === a.length && !alphaErrors && !diff.pixels, { ...diff, alphaErrors });
}

async function main(): Promise<void> {
  const query = new URLSearchParams(location.search), backend = query.get('backend');
  const gpu = query.get('gpu');
  if (gpu !== null && gpu !== 'zorza' && gpu !== 'pixi') throw new Error('Invalid GPU engine');
  if (gpu && ['first', 'images', 'paints'].some(key => query.has(key))) throw new Error('Mixed timing modes');
  const paints = Number(query.get('paints') ?? 32);
  if (paints !== 8 && paints !== 32) throw new Error('Expected 8 or 32 paints');
  const first = query.get('first') ?? 'zorza';
  if (first !== 'zorza' && first !== 'pixi') throw new Error('Invalid CPU order');
  if (backend !== 'webgl2' && backend !== 'webgpu') throw new Error('Select webgpu or webgl2');
  const sheet = cpuContext(document.querySelector('canvas')!);
  const left = document.createElement('canvas'), right = document.createElement('canvas');
  const errors: string[] = [], devices: GPUDevice[] = [], renderers: string[] = [];
  const stats = harness.stats;
  Object.assign(stats, { backend, width, height, region, offsets, checks, errors, renderers });
  // The timer observes the first timestamp-capable device. Open the measured renderer first.
  const measure = gpu ? (await import('../pixi-blocks/gpu.ts')).prepareGpu(backend === 'webgpu') : null;
  const request = backend === 'webgpu' ? GPUAdapter.prototype.requestDevice : undefined;
  if (request) {
    GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, options?: GPUDeviceDescriptor) {
      const info = this.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
      const fallback = info?.isFallbackAdapter ?? (this as { isFallbackAdapter?: boolean }).isFallbackAdapter;
      if (fallback !== false) throw new Error('Unconfirmed hardware adapter');
      const device = await request.call(this, options);
      devices.push(device);
      renderers.push([info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' '));
      device.addEventListener('uncapturederror', e => errors.push((e as GPUUncapturedErrorEvent).error.message));
      void device.lost.then(info => { if (info.reason !== 'destroyed') errors.push(info.message); });
      return device;
    };
  }
  let pixi: Awaited<ReturnType<typeof openPixi>> | undefined;
  if (gpu === 'pixi') pixi = await openPixi(right, backend);
  const engine = await createEngine2D(left, { backend, spriteHooks: [tiledSpriteHook], onError: e => errors.push(e) });
  try {
    if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Unexpected adapter');
    engine.resize(width, height, 1);
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    const texture = engine.createTexture(atlas());
    const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
    const reference = engine.createScene({ spriteCapacity: 61 * 35, lineCapacity: 0 });
    const sky = addTiledSprite(scene, { texture, region, width, height });
    await Promise.all([scene.ready, reference.ready]);
    function draw(x: number, y: number) {
      sky.setOffset(x, y);
      engine.render(scene, camera);
    }
    pixi ??= await openPixi(right, backend);
    stats.pixi = pixi.version;
    // As in pixi-blocks/frames.ts, direct presentation requires a confirmed sRGB drawing buffer.
    // Always inspect Zorza's canvas, including when PixiJS opened its device first.
    const gl = backend === 'webgl2' ? left.getContext('webgl2')! : null;
    const format = () => gl ? Reflect.get(gl, 'drawingBufferFormat') ?? null : null;
    const drawingBufferFormat = format();
    const direct = gl !== null && drawingBufferFormat === gl.SRGB8_ALPHA8;
    const passes = gl && !direct ? 2 : 1;
    function verifyPresentation() {
      const { passCount, targetBytes } = engine.stats;
      if (format() !== drawingBufferFormat || passCount !== passes || targetBytes !== (passes === 2 ? width * height * 4 : 0)) {
        throw new Error('Unexpected or changing presentation path');
      }
    }
    for (const [x, y] of offsets) {
      const group = tile(reference, { texture, region, width, height, offsetX: x, offsetY: y });
      engine.render(reference, camera);
      const tiles = engine.stats.visibleItems;
      const expected = readCanvas(left);
      group.remove();
      draw(x, y);
      verifyPresentation();
      const actual = readCanvas(left);
      pixi.draw(x, y);
      const other = readCanvas(right);
      const label = x + ',' + y;
      compare('tile ' + label, expected, actual);
      compare('pixi ' + label, actual, other);
      if (x === 1) sheet.putImageData(new ImageData(new Uint8ClampedArray(actual), width, height), 0, 0);
      const u = ((x % 32) + 32) % 32, v = ((y % 32) + 32) % 32;
      let invalid = 0;
      for (let i = 0; i < actual.length; i += 4) {
        const pixel = i / 4, column = (pixel % width + u) & 31, row = (Math.floor(pixel / width) + v) & 31;
        if (actual[i] !== 8 * column || actual[i + 1] !== 8 * row || actual[i + 2] !== 64 + ((column * 7 + row * 3) & 127)) invalid++;
      }
      const { visibleItems, drawCalls } = engine.stats;
      check('atlas ' + label, !invalid && visibleItems === 1 && drawCalls === 1 &&
        tiles === Math.ceil((width + u) / 32) * Math.ceil((height + v) / 32), { invalid, tiles, visibleItems, drawCalls });
    }
    const canvases = gpu === 'pixi' ? [right, left] : [left, right];
    for (const [i, canvas] of canvases.entries()) {
      if (canvas.width !== width || canvas.height !== height) throw new Error('Unexpected canvas dimensions');
      if (backend === 'webgpu') {
        const config = (canvas.getContext('webgpu') as GPUCanvasContext | null)?.getConfiguration();
        if (devices.length !== 2 || config?.device !== devices[i]) throw new Error('Unexpected WebGPU canvas device');
      } else {
        const gl = canvas.getContext('webgl2')!, debug = gl.getExtension('WEBGL_debug_renderer_info');
        renderers.push(debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? '') : '');
      }
    }
    if (!renderers[0] || renderers[0] !== renderers[1] || /swiftshader|llvmpipe|softpipe|software|basic render|lavapipe|warp/i.test(renderers[0])) {
      throw new Error('Different or unconfirmed hardware ' + renderers.join(', '));
    }
    if (!query.has('images') && checks.every(c => c.pass) && !errors.length) {
      if (measure) {
        await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
        // Cycle four distinct, already proven phases. Keep the other renderer idle until replay.
        const phases = offsets.slice(0, 4), paint = gpu === 'pixi' ? pixi.draw : draw;
        const warmup = 16, samples = 48;
        const window = await measure(canvases[0], devices[0], n => {
          const [x, y] = phases[n % phases.length];
          paint(x, y);
        }, warmup, samples);
        stats.gpu = { name: gpu, phases, warmup, samples, paints: 1, ...window };
      } else stats.cpu = await cpu(draw, pixi.draw, first, paints);
    }
    verifyPresentation();
    draw(1, -1);
    verifyPresentation();
    compare('zorza replay', sheet.getImageData(0, 0, width, height).data, readCanvas(left));
    pixi.draw(1, -1);
    compare('pixi replay', sheet.getImageData(0, 0, width, height).data, readCanvas(right));
    {
      // Count a separate scrolling frame after timing and image checks.
      const { glCount, gpuCounters } = await import('../pixi-compare/counters.ts');
      const counter = backend === 'webgpu' ? gpuCounters() : null;
      const count = (canvas: HTMLCanvasElement, paint: Paint) => {
        const update = () => paint(2, -6);
        return counter ? counter(update) : glCount(canvas.getContext('webgl2')!, update);
      };
      stats.first = gpu ?? first;
      stats.api = { zorza: count(left, draw), pixi: count(right, pixi.draw) };
    }
    await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
    await tick();
    await tick();
    verifyPresentation();
    stats.presentation = { drawingBufferFormat, passCount: engine.stats.passCount, targetBytes: engine.stats.targetBytes };
    if (backend === 'webgl2') for (const canvas of [left, right]) {
      const gl = canvas.getContext('webgl2')!;
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) errors.push('WebGL context lost or invalid');
    }
    sky.remove();
    engine.destroyTexture(texture);
    const { gpuErrors, lateCompiles } = engine.stats;
    check('validation', !errors.length && !gpuErrors && !lateCompiles, { gpuErrors, lateCompiles });
  } finally {
    if (request) GPUAdapter.prototype.requestDevice = request;
    pixi?.close();
    engine.destroy();
  }
}

main().then(() => {
  finishChecks();
  function loop(): void { harness.frame++; requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}).catch(error => fail(String(error?.stack ?? error)));
