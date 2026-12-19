import { createEngine2D, type BackendPreference } from '../../src/2d/index.ts';
import { timeTargets } from './timing.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const params = new URLSearchParams(location.search);
const backend = (params.get('backend') ?? 'webgpu') as BackendPreference;
const width = 64, height = 40;

async function checkDeviceLoss(): Promise<void> {
  const hidden = document.createElement('canvas');
  let device: GPUDevice | undefined;
  const request = backend === 'webgpu' ? GPUAdapter.prototype.requestDevice : undefined;
  if (request) {
    GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, descriptor?: GPUDeviceDescriptor) {
      device = await request.call(this, descriptor);
      return device;
    };
  }
  let engine;
  try {
    engine = await createEngine2D(hidden, { backend, renderTargets: true, onError: () => {} });
  } finally {
    if (request) GPUAdapter.prototype.requestDevice = request;
  }
  try {
    const capture = engine.capture(engine.createScene(), engine.createCamera(), { width: 1344, height: 756 });
    if (device) device.destroy();
    else hidden.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext();
    let message = '';
    try { await capture; } catch (error) { message = String(error); }
    check('injected backend loss rejects a pending capture', /lost|destroyed/.test(message), { message });
  } finally {
    engine.destroy();
  }
}

async function main(): Promise<void> {
  if (params.get('atlas') === '1') {
    await (await import('./atlas.ts')).checkAtlas(canvas, backend);
    finishChecks();
    requestAnimationFrame(tick);
    return;
  }
  const mode = params.get('timings');
  if (mode) {
    const scale = params.get('scale') === '1' ? 1 : 3;
    harness.stats.targetTiming = await timeTargets(canvas, backend, mode, scale, params.get('phases') === '1');
    finishChecks();
    requestAnimationFrame(tick);
    return;
  }
  const transparent = params.get('layers') === '1';
  const engine = await createEngine2D(canvas, { backend, ...(transparent ? { transparent } : { renderTargets: true }), onError: message => { throw new Error(message); } });
  engine.resize(width, height);
  check('requested backend', engine.backend === backend, { backend: engine.backend });
  if (transparent) await (await import('./layers.ts')).checkLayers(engine, canvas, width, height);
  if (transparent) await (await import('./batches.ts')).checkBatches(engine, width, height);
  const scene = engine.createScene({ clearColor: [0.1, 0.1, 0.1], spriteCapacity: 2, lineCapacity: 1 });
  const top = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([0, 255, 0, 255]) });
  const bottom = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([236, 20, 33, 180]) });
  scene.addSprite({ texture: top, x: 0, y: 0, width: 128, height: 20 });
  scene.addSprite({ texture: bottom, x: 0, y: 20, width: 128, height: 20 });
  scene.addLine({ x0: 0, y0: 12, x1: 128, y1: 12, width: 2, tint: [0, 0, 1] });
  const leftCamera = engine.createCamera({ x: width / 2, y: height / 2 });
  const rightCamera = engine.createCamera({ x: width / 2 + 11, y: height / 2 + 3 });
  engine.render(scene, leftCamera);
  const leftReference = readCanvas(canvas);
  engine.render(scene, rightCamera);
  const rightReference = readCanvas(canvas);

  const baseTargets = engine.stats.targetBytes;
  const left = engine.createRenderTarget(width, height);
  const right = engine.createRenderTarget(width, height);
  engine.render(scene, leftCamera, left);
  engine.render(scene, rightCamera, right);
  const composite = engine.createScene({ spriteCapacity: 2, lineCapacity: 0 });
  composite.addSprite({ texture: left });
  const item = composite.addSprite({ texture: right, x: width });
  engine.resize(width * 2, height);
  engine.render(composite, engine.createCamera({ x: width, y: height / 2 }));
  const shown = readCanvas(canvas);
  const expected = new Uint8ClampedArray(width * 2 * height * 4);
  for (let y = 0; y < height; y++) {
    expected.set(leftReference.subarray(y * width * 4, (y + 1) * width * 4), y * width * 8);
    expected.set(rightReference.subarray(y * width * 4, (y + 1) * width * 4), y * width * 8 + width * 4);
  }
  const split = diffImages(shown, expected, width * 2, 1);
  check('two independent cameras compose top-row-first views in the same frame', split.pixels === 0, { maxDiff: split.maxDiff, pixels: split.pixels });
  let blocked = 0;
  try { engine.render(composite, leftCamera, left); } catch { blocked++; }
  try { engine.destroyTexture(right); } catch { blocked++; }
  check('feedback and destruction of a sampled target are rejected', blocked === 2, { blocked });

  item.remove();
  engine.destroyTexture(right);
  const before = engine.stats.targetBytes;
  engine.resizeRenderTarget(left, width / 2, height / 2);
  check('resize preserves the handle and releases its former GPU allocation', left.width === width / 2 &&
    engine.stats.targetBytes === before - width * height * (transparent ? 6 : 3) && before >= baseTargets, { width: left.width, bytes: engine.stats.targetBytes });
  const overview = engine.createCamera({ x: width / 2, y: height / 2, zoom: 0.5 });
  engine.render(scene, overview, left);
  engine.resize(width, height);
  engine.render(composite, leftCamera);
  const minimap = readCanvas(canvas);
  check('installed sprite samples the resized minimap from the stable handle', minimap[1] >= 253, { green: minimap[1] });

  const reuse = new Uint8Array(width * height * 4);
  const scaledWidth = width * 3, scaledHeight = height * 3;
  const started = performance.now();
  const first = engine.capture(scene, leftCamera, { width, height, out: reuse });
  const large = engine.capture(scene, leftCamera, { width: scaledWidth, height: scaledHeight });
  engine.resize(width + 2, height + 4, 1.25);
  const capture = await first;
  const capture3x = await large;
  harness.stats.captureMs = performance.now() - started;
  const match = diffImages(new Uint8ClampedArray(capture), leftReference, width, 1);
  check('capture at matched resolution returns top-first sRGB bytes in the supplied storage', capture === reuse && match.pixels === 0,
    { maxDiff: match.maxDiff, pixels: match.pixels });
  const at = (x: number, y: number): number => (y * scaledWidth + x) * 4;
  const blue = at(75, 12 * 3);
  const green = at(75, 9 * 3);
  const red = at(75, 33 * 3);
  check('overlapping 3x capture rasterizes world lines at output scale and survives resize', capture3x.length === scaledWidth * scaledHeight * 4 &&
    capture3x[blue + 2] >= 253 && capture3x[green + 1] >= 253 && capture3x[red] > 170 && capture3x[red + 3] === 255,
    { blue: capture3x[blue + 2], green: capture3x[green + 1], red: capture3x[red] });

  // 65 pixels force padded WebGPU rows. Different clear colors expose cross-request storage reuse.
  const oddWidth = width + 1, oddHeight = 3, oddBytes = oddWidth * oddHeight * 4;
  const redScene = engine.createScene({ clearColor: [1, 0, 0] });
  const greenScene = engine.createScene({ clearColor: [0, 1, 0] });
  const dst = new Uint8Array(oddBytes + 6).fill(123);
  const out = dst.subarray(3, 3 + oddBytes);
  const [redFrame, greenFrame, reusedFrame] = await Promise.all([
    engine.capture(redScene, leftCamera, { width: oddWidth, height: oddHeight }),
    engine.capture(greenScene, leftCamera, { width: oddWidth, height: oddHeight }),
    engine.capture(redScene, leftCamera, { width: oddWidth, height: oddHeight, out }),
  ]);
  const redPixel = [255, 0, 0, 255], greenPixel = [0, 255, 0, 255];
  check('same-size overlapping reads preserve exact pixels and caller subview bounds',
    redFrame.every((byte, i) => byte === redPixel[i % 4]) &&
    greenFrame.every((byte, i) => byte === greenPixel[i % 4]) &&
    reusedFrame === out && out.every((byte, i) => byte === redPixel[i % 4]) &&
    dst.subarray(0, 3).every(byte => byte === 123) && dst.subarray(-3).every(byte => byte === 123),
    { oddWidth, oddHeight });
  redFrame.fill(23);
  const nextFrame = await engine.capture(greenScene, leftCamera, { width: oddWidth, height: oddHeight });
  check('returned buffers stay independently writable after the readback cache is reused',
    new Set([redFrame.buffer, greenFrame.buffer, reusedFrame.buffer, nextFrame.buffer]).size === 4 &&
    redFrame.every(byte => byte === 23) && greenFrame.every((byte, i) => byte === greenPixel[i % 4]) &&
    out.every((byte, i) => byte === redPixel[i % 4]) && nextFrame.every((byte, i) => byte === greenPixel[i % 4]), {});

  const late = engine.stats.lateCompiles, errors = engine.stats.gpuErrors;
  const pending = engine.capture(scene, leftCamera, { width, height });
  engine.destroy();
  let rejected = false;
  try { await pending; } catch (error) { rejected = /destroyed|lost/.test(String(error)); }
  check('destroy rejects in-flight readback and releases every counted resource', rejected &&
    engine.stats.targetBytes === 0 && engine.stats.bufferBytes === 0 && engine.stats.textureBytes === 0, { rejected });
  check('no GPU errors or late compiles', errors === 0 && late === 0, { errors, late });
  if (params.get('loss') === '1') await checkDeviceLoss();
  if (params.get('churn') === '1') await (await import('./churn.ts')).checkResourceChurn(backend);
  finishChecks();
  requestAnimationFrame(tick);
}

function tick(): void {
  harness.frame++;
  requestAnimationFrame(tick);
}

main().catch(error => { harness.error = String(error); });
