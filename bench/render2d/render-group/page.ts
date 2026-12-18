import { mismatchDetails, pixelCounts } from './pixels.ts';
import { diagonals, expectedCoverage, groupPose, probeIndices } from '../../../tools/bench/group-poses.ts';
import { addRenderGroup, createEngine2D } from '../../../src/2d/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { glCount, gpuCounters } from '../pixi-compare/counters.ts';

const side = 1024, count = 10000;
const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const data = new Uint8Array(64).fill(255);
for (let i = 0; i < 16; i++) data[4 * i + (i % 3)] = 0;
const query = new URLSearchParams(location.search), backend = query.get('backend');
const surface = query.get('surface') ?? 'auto', transparent = surface === 'transparent';
const gpu = query.get('gpu');
const move = query.get('move') ?? 'transform';
const poses = Array.from({ length: 256 }, (_, i) => groupPose(i, move));
const fixed = [
  { x: 0, y: 0, angle: 0, scale: 1 }, { x: -24, y: 19, angle: 0, scale: 1 },
  { x: 7, y: -3, angle: Math.PI / 2, scale: 1 }, { x: 5, y: 9, angle: Math.atan2(3, 4), scale: 1 },
  ...probeIndices.map(i => poses[i]),
  { x: 13, y: -11, scale: 4 / 3, angle: 0 },
  ...(move === 'transform' ? diagonals.map(i => poses[i]) : []),
];
type Paint = (pose: typeof fixed[number]) => void;

function compare(name: string, a: Uint8ClampedArray, b: Uint8ClampedArray, index = 0) {
  const diff = diffImages(a, b, side);
  const counts = pixelCounts(a, b, transparent, fixed[index].angle === Math.PI);
  const { alphaErrors, covered, other, coverageErrors } = counts;
  const expected = index < 9 ? expectedCoverage(index, move) : covered;
  check(name, covered > 0 && !diff.pixels && !coverageErrors && !alphaErrors && covered === expected && other === expected,
    { ...diff, ...counts, expected, ...fixed[index],
      ...(diff.pixels || alphaErrors ? mismatchDetails(a, b, transparent, fixed[index]) : {}) });
}

async function cpu(zorza: Paint, pixi: Paint, first: string, paints: number) {
  const warmup = 16, samples = 48, raw = [];
  function submit(draw: Paint, start: number) {
    const t = performance.now();
    for (let i = 0; i < paints; i++) draw(poses[(start + i) & 255]);
    return (performance.now() - t) / paints;
  }
  for (let i = 0; i < warmup + samples; i++) {
    await tick();
    const swap = (i % 2 === 0) === (first === 'pixi');
    const a = submit(swap ? pixi : zorza, i * paints), b = submit(swap ? zorza : pixi, i * paints);
    if (i >= warmup) raw.push({ zorza: swap ? b : a, pixi: swap ? a : b });
  }
  return { warmup, samples, paints, raw };
}

async function main() {
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error('Choose a backend');
  const first = query.get('first') ?? 'zorza', paints = Number(query.get('paints') ?? 32);
  const errors: string[] = [], devices: GPUDevice[] = [], renderers: string[] = [];
  const left = document.createElement('canvas'), right = document.createElement('canvas');
  const stats = harness.stats;
  Object.assign(stats, { backend, first, move, count, errors, checks, renderers });
  if (gpu && (gpu !== 'pixi' && gpu !== 'zorza' || query.has('images') || query.has('paints'))) throw new Error('Invalid GPU run');
  if (surface === 'fallback' && (backend !== 'webgl2' || !left.getContext('webgl2', { alpha: false, antialias: false }))) {
    throw new Error('Expected an opaque WebGL context');
  }
  stats.surface = surface;
  const timer = gpu ? (await import('../pixi-blocks/gpu.ts')).prepareGpu(backend === 'webgpu') : null;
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
  const open = () => createEngine2D(left, { backend, transparent, onError: e => errors.push(e) });
  const firstEngine = gpu === 'pixi' ? null : await open();
  const path = './pixi.min.mjs', P = await import(path);
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  const context = backend === 'webgl2' ? right.getContext('webgl2', { alpha: transparent, antialias: false }) : undefined;
  await renderer.init({ canvas: right, context, width: side, height: side, resolution: 1, antialias: false, backgroundColor: 0, backgroundAlpha: transparent ? 0 : 1 });
  const engine = firstEngine ?? await open();
  const source = new P.BufferImageSource({ resource: data, width: 4, height: 4, format: 'rgba8unorm', scaleMode: 'nearest' });
  const tex = new P.Texture({ source }), stage = new P.Container(), group = new P.Container({ isRenderGroup: true });
  stage.addChild(group);
  try {
    if (engine.backend !== backend || engine.stats.fallbackAdapter || P.VERSION !== '8.23.0' || !group.isRenderGroup) {
      throw new Error('Unexpected backend or render group');
    }
    stats.pixi = P.VERSION;
    engine.resize(side, side, 1);
    const texture = engine.createTexture({ width: 4, height: 4, data, filter: 'nearest' });
    const settings = { spriteCapacity: count, clearColor: [0, 0, 0, transparent ? 0 : 1] as const };
    const scene = engine.createScene(settings), reference = engine.createScene(settings);
    const alpha = transparent ? 128/255 : 1;
    const gl = backend === 'webgl2' ? left.getContext('webgl2')! : null;
    const format = () => gl ? Reflect.get(gl, 'drawingBufferFormat') ?? null : null;
    const drawingBufferFormat = format();
    const passes = transparent || (gl && drawingBufferFormat !== gl.SRGB8_ALPHA8) ? 2 : 1;
    function verifyPresentation() {
      const { passCount, targetBytes } = engine.stats;
      if (format() !== drawingBufferFormat || passCount !== passes || targetBytes !== (passes === 2 ? side * side * 4 : 0)) {
        throw new Error('Unexpected presentation ' + JSON.stringify({ drawingBufferFormat, passCount, targetBytes }));
      }
    }
    const root = addRenderGroup(scene), ordinary = reference.addGroup(), camera = engine.createCamera({ x: side/2, y: side/2 });
    for (let row = 0; row < 100; row++) {
      const child = root.addGroup(), ref = ordinary.addGroup(), line = new P.Container();
      group.addChild(line);
      child.y = ref.y = line.y = 6 * row - 299;
      for (let col = 0; col < 100; col++) {
        const x = 6 * col - 299;
        child.addSprite({ texture, x, alpha });
        ref.addSprite({ texture, x, alpha });
        const sprite = new P.Sprite(tex);
        sprite.x = x; sprite.alpha = alpha;
        line.addChild(sprite);
      }
    }
    await Promise.all([scene.ready, reference.ready]);
    let uploads = 0, frames = 0;
    const draw: Paint = p => {
      root.x = side/2 + p.x; root.y = side/2 + p.y; root.scale = p.scale; root.rotation = p.angle;
      engine.render(scene, camera);
    };
    const record = () => {
      uploads += engine.stats.instanceUploadBytes;
      frames++;
    };
    const pixi: Paint = p => {
      group.position.set(side/2 + p.x, side/2 + p.y); group.scale.set(p.scale); group.rotation = p.angle;
      renderer.render(stage);
    };
    for (const [i, pose] of fixed.entries()) {
      ordinary.x = side/2 + pose.x; ordinary.y = side/2 + pose.y; ordinary.scale = pose.scale; ordinary.rotation = pose.angle;
      engine.render(reference, camera);
      const cpuImage = readCanvas(left);
      draw(pose); record();
      verifyPresentation();
      const image = readCanvas(left);
      pixi(pose);
      compare('CPU ' + i, cpuImage, image, i);
      compare('Pixi ' + i, image, readCanvas(right), i);
      if (i === 1) document.querySelector('canvas')!.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(image), side), 0, 0);
    }
    const canvases = gpu === 'pixi' ? [right, left] : [left, right];
    for (const [i, canvas] of canvases.entries()) {
      if (backend === 'webgpu' && (devices.length !== 2 || (canvas.getContext('webgpu') as GPUCanvasContext | null)?.getConfiguration()?.device !== devices[i])) {
        throw new Error('Unexpected WebGPU canvas device');
      }
      if (canvas.width !== side || canvas.height !== side) throw new Error('Unexpected canvas dimensions');
      if (backend === 'webgl2') {
        const gl = canvas.getContext('webgl2')!, debug = gl.getExtension('WEBGL_debug_renderer_info');
        renderers.push(debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? '') : '');
      }
    }
    if (!renderers[0] || renderers.length !== 2 || renderers[0] !== renderers[1] || /swiftshader|llvmpipe|software|basic render|lavapipe|warp/i.test(renderers[0])) {
      throw new Error('Different or unconfirmed hardware ' + renderers.join(', '));
    }
    // Inspect every pose outside the clock. Both measured callbacks end at submission.
    for (const p of poses) { draw(p); record(); pixi(p); }
    if (!query.has('images') && checks.every(c => c.pass) && !errors.length && uploads === 560000) {
      if (timer) {
        await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
        const paint = gpu === 'pixi' ? pixi : draw;
        const warmup = 16, samples = 48;
        const window = await timer(canvases[0], devices[0], n => paint(poses[n * 4]), warmup, samples);
        stats.gpu = { name: gpu, warmup, samples, paints: 1, stride: 4, ...window };
        stats.first = gpu;
      } else stats.cpu = await cpu(draw, pixi, first, paints);
    }
    verifyPresentation();
    const counter = backend === 'webgpu' ? gpuCounters() : null;
    const measure = (canvas: HTMLCanvasElement, paint: Paint) => {
      const update = () => paint(fixed[1]);
      return counter ? counter(update) : glCount(canvas.getContext('webgl2')!, update);
    };
    stats.api = { zorza: measure(left, draw), pixi: measure(right, pixi) };
    record();
    const image = readCanvas(left);
    compare('replay', image, readCanvas(right), 1);
    verifyPresentation();
    stats.presentation = { drawingBufferFormat, passCount: engine.stats.passCount, targetBytes: engine.stats.targetBytes };
    const repeats = transparent ? poses.filter((p, i) => i > 0 && p.x === poses[i-1].x && p.y === poses[i-1].y &&
      p.angle === poses[i-1].angle && p.scale === poses[i-1].scale).length : 0;
    check('upload', uploads === 560000 * (transparent ? frames - repeats : 1) && engine.stats.visibleItems === count, { uploads, frames });
    await Promise.all(devices.map(device => device.queue.onSubmittedWorkDone()));
    await tick();
    for (const canvas of [left, right]) if (backend === 'webgl2') {
      const gl = canvas.getContext('webgl2')!;
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) errors.push('WebGL context lost or invalid');
    }
    const { gpuErrors, lateCompiles } = engine.stats;
    check('validation', !errors.length && !gpuErrors && !lateCompiles, { gpuErrors, lateCompiles });
  } finally {
    if (request) GPUAdapter.prototype.requestDevice = request;
    stage.destroy({ children: true });
    tex.destroy(true);
    renderer.destroy();
    engine.destroy();
  }
}

main().then(() => {
  finishChecks();
  function loop(): void { harness.frame++; requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
}).catch(error => fail(String(error?.stack ?? error)));
