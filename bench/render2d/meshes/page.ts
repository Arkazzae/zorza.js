import { createEngine2D, createMeshGrid, projectQuad, updateRope } from '../../../src/2d/index.ts';
import { check, checks, cpuContext, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';

const width = 1920, height = 1080;
const offsets = [[0, 0], [1, -1], [-33, 65], [31, 31]];
const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const kind = new URLSearchParams(location.search).get('mesh');
if (kind !== 'rope' && kind !== 'grid' && kind !== 'quad') throw new Error('Expected rope, grid or quad');
const columns = kind === 'rope' ? 129 : 33, rows = kind === 'rope' ? 2 : 17;
const points = () => Array.from({ length: columns }, (_, x) => ({ x: 128 + x * 13, y: 540 }));
const corners = () => new Float64Array(8);

function atlas() {
  const data = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
    data.set([32 + (x >> 3) * 28, 32 + (y >> 3) * 28, (x ^ y) & 8 ? 255 : 32, 255], (y * 64 + x) * 4);
  }
  return { width: 64, height: 64, data, filter: 'nearest' as const };
}

function update(n: number, path: ReturnType<typeof points>, quad: Float64Array, p: Float32Array, uv: Float32Array, paired: boolean) {
  const t = n === 31 ? 14 : n & 15;
  if (kind === 'rope') {
    for (let i = 0; i < columns; i++) path[i].y = 540 + 135 * Math.sin((i + t) * 0.095);
  } else if (kind === 'quad') {
    quad[0] = 490 + t * 7; quad[1] = 200; quad[2] = 1430 + t * 7; quad[3] = 200;
    quad[4] = 1800; quad[5] = 920; quad[6] = 120; quad[7] = 920;
  }
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
    const k = (paired ? x * 2 + y : y * columns + x) * 2;
    if (kind === 'grid') {
      p[k] = 160 + 50 * x;
      p[k + 1] = 140 + 50 * y + 32 * Math.sin((x + t) * 0.27 + y * 0.16);
    }
    uv[k] = (x / (columns - 1)) * 0.875 + (t + 0.25) / 128;
    uv[k + 1] = (y / (rows - 1)) * 0.875 + (15.25 - t) / 128;
  }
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
  const texture = new P.Texture({ source }), line = points(), quad = corners();
  const options = { texture, verticesX: columns, verticesY: rows };
  const mesh = kind === 'rope' ? new P.MeshRope({ texture, points: line })
    : kind === 'grid' ? new P.MeshPlane(options) : new P.PerspectiveMesh(options);
  const stage = new P.Container(), buffers = mesh.geometry.buffers;
  stage.addChild(mesh);
  return {
    version: P.VERSION,
    draw(x: number) {
      update(x, line, quad, buffers[0].data, buffers[1].data, kind === 'rope');
      if (kind === 'grid') buffers[0].update();
      if (kind === 'quad') mesh.setCorners(quad[0], quad[1], quad[2], quad[3], quad[4], quad[5], quad[6], quad[7]);
      buffers[1].update();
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
    for (let i = first; i < first + paints; i++) draw(offsets[i & 3][0], offsets[i & 3][1]);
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
  Object.assign(stats, { backend, width, height, kind, offsets, checks, errors, renderers });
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
  if (query.has('fallback') && !left.getContext('webgl2', { alpha: false, antialias: false })) {
    throw new Error('Cannot pre-open opaque WebGL 2 context');
  }
  const engine = await createEngine2D(left, { backend, onError: e => errors.push(e) });
  try {
    if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Unexpected adapter');
    engine.resize(width, height, 1);
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    const texture = engine.createTexture(atlas());
    const mesh = createMeshGrid(texture, columns, rows), line = points(), quad = corners();
    const scene = engine.createScene({ spriteCapacity: 0, lineCapacity: 0, shapes: [mesh] });
    await scene.ready;
    function draw(x: number) {
      update(x, line, quad, mesh.positions, mesh.uvs, false);
      if (kind === 'rope') updateRope(mesh, line, 64);
      else if (kind === 'quad') projectQuad(mesh, columns, quad);
      else mesh.changed('positions');
      mesh.changed('uvs');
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
    if (query.has('fallback') && passes !== 2) throw new Error('Expected fallback presentation');
    let previous: Uint8ClampedArray | undefined;
    for (const [x] of offsets) {
      draw(x);
      verifyPresentation();
      const actual = readCanvas(left);
      pixi.draw(x);
      const other = readCanvas(right);
      compare('pixi ' + x, actual, other);
      let covered = 0;
      for (let i = 0; i < actual.length; i += 4) if (actual[i]) covered++;
      const changed = previous ? diffImages(actual, previous, width).pixels : covered;
      check('coverage ' + x, covered > 50000 && changed > 1000 && engine.stats.drawCalls === 1, { covered, changed });
      previous = actual;
      if (x === 1) sheet.putImageData(new ImageData(new Uint8ClampedArray(actual), width, height), 0, 0);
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
          const [x] = phases[n % phases.length];
          paint(x);
        }, warmup, samples);
        stats.gpu = { name: gpu, phases, warmup, samples, paints: 1, ...window };
      } else stats.cpu = await cpu(draw, pixi.draw, first, paints);
    }
    verifyPresentation();
    draw(1);
    verifyPresentation();
    compare('zorza replay', sheet.getImageData(0, 0, width, height).data, readCanvas(left));
    pixi.draw(1);
    compare('pixi replay', sheet.getImageData(0, 0, width, height).data, readCanvas(right));
    {
      // Count a separate mesh update after timing and image checks.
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
    if (backend === 'webgl2') for (const canvas of [left, right]) {
      const gl = canvas.getContext('webgl2')!;
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) errors.push('WebGL context lost or invalid');
    }
    verifyPresentation();
    stats.presentation = { drawingBufferFormat, passCount: engine.stats.passCount, targetBytes: engine.stats.targetBytes };
    stats.meshWrites = mesh.uploadWrites;
    stats.meshBytes = mesh.uploadBytes;
    check('streams', engine.stats.instanceUploadBytes === columns * rows * 16, { bytes: engine.stats.instanceUploadBytes });
    scene.destroy();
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
