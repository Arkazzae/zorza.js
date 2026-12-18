import { createColorMap, createEngine2D, createShapes } from '../../src/2d/index.ts';
import { check, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const WIDTH = 224, HEIGHT = 112;
const BLACK = [0, 0, 0, 255] as const;

function pixel(image: Uint8Array, x: number, y: number): number[] {
  const offset = (y * WIDTH + x) * 4;
  return Array.from(image.subarray(offset, offset + 4));
}

function same(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function main(): Promise<void> {
  let parentBlocked = false;
  try { void parent.document; } catch (error) {
    parentBlocked = error instanceof DOMException && error.name === 'SecurityError';
  }
  const embedded = parent !== self, origin = self.origin;
  const webgpuExposed = navigator.gpu !== undefined;
  const requireAbsent = new URLSearchParams(location.search).get('webgpu') === 'absent';
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  const adapterAvailable = Boolean(adapter);
  check('sandbox gives the frame an opaque origin and blocks access to the parent document',
    embedded && origin === 'null' && parentBlocked && !crossOriginIsolated, { embedded, origin, parentBlocked, crossOriginIsolated });
  check('WebGPU has no usable adapter', !adapterAvailable && (!requireAbsent || !webgpuExposed),
    { webgpuExposed, adapterAvailable, requireAbsent });
  if (!embedded || origin !== 'null' || adapterAvailable) throw new Error('Expected the opaque fallback environment');

  const engine = await createEngine2D(canvas, { bloom: { strength: 0 }, renderTargets: true, onError: fail });
  const failure = engine.skippedBackends[0];
  const gl = canvas.getContext('webgl2');
  const debug = gl?.getExtension('WEBGL_debug_renderer_info');
  const renderer = debug && gl ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : '';
  const floatColor = gl?.getExtension('EXT_color_buffer_float') != null;
  const hardware = !engine.stats.fallbackAdapter;
  Object.assign(harness, { backend: { selected: engine.backend } });
  check('automatic selection skipped WebGPU at the adapter and started hardware WebGL 2',
    engine.backend === 'webgl2' && failure?.backend === 'webgpu' && failure.stage === 'adapter' && hardware,
    { backend: engine.backend, skippedStage: failure?.stage ?? '', hardware, renderer });
  check('capability detection selected SDR without a float color attachment or an SDR override',
    !!gl && !floatColor && engine.bloomMode === 'sdr', { floatColor, bloomMode: engine.bloomMode });
  const textureFormats = engine.textureFormats;
  check('all five 2D formats remain available',
    textureFormats.rgba8 && textureFormats.r8 && textureFormats.rg8 && textureFormats.r16uint && textureFormats.r32float,
    { ...textureFormats });

  engine.resize(WIDTH, HEIGHT);
  const shapes = createShapes({ capacity: 1, layer: 1, crisp: true });
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 2, clearColor: [0, 0, 0], emission: true,
    shapes: [shapes], colorMaps: ['r8'] });
  await scene.ready;
  const camera = engine.createCamera({ x: WIDTH / 2, y: HEIGHT / 2 });
  const white = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
  const field = engine.createTexture({ width: 2, height: 2, format: 'r8', data: Uint8Array.of(0, 1, 2, 3) });
  const swatches = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255]];
  const palette = engine.createTexture({ width: 4, height: 1, data: new Uint8Array(swatches.flat()) });
  const emissionPalette = engine.createTexture({ width: 4, height: 1, format: 'r8', data: Uint8Array.of(255, 255, 255, 255) });
  scene.addSprite({ texture: white, x: 20, y: 8, width: 18, height: 20 });
  scene.addSprite({ texture: field, colorMap: createColorMap({ palette, emissionPalette, mode: 'index' }), emission: 4,
    x: 168, y: 77, width: 18, height: 20 });
  shapes.circle(95, 92, 3, { color: [0, 1, 1, 1], emission: 4 });

  const size = { width: WIDTH, height: HEIGHT };
  const target = engine.createRenderTarget(WIDTH, HEIGHT);
  const mirror = engine.createScene({ lineCapacity: 0, spriteCapacity: 1 });
  mirror.addSprite({ texture: target });
  const off = await engine.capture(scene, camera, size);
  const mapPixels = [[171, 80], [180, 80], [171, 91], [180, 91]].map(([x, y]) => pixel(off, x, y));
  const shapePixel = pixel(off, 95, 92);
  check('four indexed palette swatches preserve exact RGBA8 values',
    mapPixels.every((actual, i) => same(actual, swatches[i])), { pixels: JSON.stringify(mapPixels) });
  check('the crisp circle has the exact center color and an empty unlit halo',
    same(shapePixel, [0, 255, 255, 255]) && same(pixel(off, 100, 92), BLACK), { pixel: JSON.stringify(shapePixel) });

  engine.setBloom(0.65, 0.7);
  engine.render(scene, camera);
  const passes = engine.stats.passCount;
  const on = await engine.capture(scene, camera, size);
  engine.render(scene, camera, target);
  engine.setBloom(0);
  const fromTarget = await engine.capture(mirror, camera, size);
  const restored = await engine.capture(scene, camera, size);
  const plainHalo = pixel(on, 18, 20), mapHalo = pixel(on, 163, 86), shapeHalo = pixel(on, 100, 92);
  check('SDR bloom adds palette and shape halos, with a black halo around the unlit sprite',
    passes === 9 && same(plainHalo, BLACK) && same(pixel(off, 163, 86), BLACK)
    && mapHalo.slice(0, 3).some(value => value > 8) && shapeHalo.slice(0, 3).some(value => value > 8),
    { passes, plainHalo: JSON.stringify(plainHalo), mapHalo: JSON.stringify(mapHalo), shapeHalo: JSON.stringify(shapeHalo) });
  const exactTarget = same(on, fromTarget), exactRestored = same(off, restored);
  check('direct RGBA8 capture matches the render target and restores the disabled image',
    exactTarget && exactRestored, { exactTarget, exactRestored, rgbaBytes: on.length });

  engine.setBloom(0.65, 0.7);
  engine.render(scene, camera);
  const { lateCompiles, gpuErrors } = engine.stats;
  check('zero late compiles and GPU errors', lateCompiles === 0 && gpuErrors === 0, { lateCompiles, gpuErrors });
  Object.assign(harness.stats, {
    embedded, origin, parentBlocked, crossOriginIsolated, isSecureContext, webgpuExposed, adapterAvailable,
    requestedBackend: 'default', skippedWebgpuStage: failure?.stage, skippedWebgpuReason: failure?.message,
    hardware, renderer, floatColor, bloomMode: engine.bloomMode, textureFormats,
    mapPixels, shapePixel, passes, plainHalo, mapHalo, shapeHalo, exactTarget, exactRestored, lateCompiles, gpuErrors,
  });
  finishChecks();
  function frame(): void {
    engine.render(scene, camera);
    harness.frame = engine.stats.frame;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
void main().catch(problem => fail(String(problem)));
