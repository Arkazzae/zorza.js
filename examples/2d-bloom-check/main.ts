import { createColorMap, createEngine2D, createShapes, type BackendPreference } from '../../src/2d/index.ts';

const canvas = document.querySelector('canvas')!;
const harness = { frame: 0, ready: false, error: null as string | null, stats: {}, backend: null as { selected: string } | null };
Object.assign(globalThis, { __zorza: harness });

const WIDTH = 224, HEIGHT = 112;
const CLEAR = [0, 0, 0] as const;

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const backend = (params.get('backend') ?? 'auto') as BackendPreference;
  const fallback = params.has('fallback');
  const allocationWorkload = params.has('allocations');
  const opaque = self.origin === 'null', webgpuExposed = navigator.gpu !== undefined;
  if (fallback && (!opaque || backend !== 'auto')) {
    throw new Error('fallback check requires an opaque origin and an automatic backend');
  }
  const engine = await createEngine2D(canvas, {
    backend, timestamps: !params.has('no-timers'), bloom: { strength: 0, forceSdr: params.has('sdr') }, renderTargets: true,
    onError: message => { harness.error = message; },
  });
  harness.backend = { selected: engine.backend };
  if (params.has('sdr') && engine.bloomMode !== 'sdr') throw new Error(`forced SDR mode did not start (got ${engine.bloomMode}, backend ${engine.backend})`);
  const skipped = engine.skippedBackends[0];
  if (fallback && (engine.backend !== 'webgl2' || skipped?.backend !== 'webgpu' || skipped.stage !== 'adapter' || engine.stats.fallbackAdapter)) {
    throw new Error('automatic selection did not fall back to hardware WebGL 2 after missing WebGPU');
  }
  engine.resize(WIDTH, HEIGHT, 1);
  const camera = engine.createCamera({ x: WIDTH / 2, y: HEIGHT / 2 });
  const shapes = createShapes({ capacity: 1, layer: 1 });
  const scene = engine.createScene({ spriteCapacity: 8, lineCapacity: 0, emission: true, clearColor: CLEAR,
    shapes: [shapes], colorMaps: ['r8'] });
  await scene.ready;
  const white = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
  const densityBytes = Uint8Array.of(0);
  const density = engine.createTexture({ width: 1, height: 1, format: 'r8', data: densityBytes });
  const palette = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(250, 122, 34, 255) });
  const emissionPalette = engine.createTexture({ width: 1, height: 1, format: 'r8', data: Uint8Array.of(255) });
  scene.addSprite({ texture: white, x: 20, y: 8, width: 18, height: 20, tint: [0.8, 0.8, 0.8] });
  for (let i = 0; i < 6; i++) {
    scene.addSprite({ texture: white, x: 48 + i * 22, y: 40, width: 12, height: 14, emission: i, tint: [0.5, 0.18, 0.05] });
  }
  scene.addSprite({
    texture: density, colorMap: createColorMap({ palette, emissionPalette, mode: 'index' }), emission: 4,
    x: 168, y: 77, width: 18, height: 20,
  });
  const shapeStyle = { color: [0.1, 0.45, 0.75, 1], emission: 4 } as const;
  shapes.circle(95, 92, 3, shapeStyle);

  const options = { width: WIDTH, height: HEIGHT };
  const target = engine.createRenderTarget(WIDTH, HEIGHT);
  const preview = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
  preview.addSprite({ texture: target });
  engine.render(scene, camera);
  const offPasses = engine.stats.passCount;
  const off = await engine.capture(scene, camera, options);
  const offBytes = engine.stats.targetBytes;
  engine.setBloom(0.65, 0.7);
  engine.render(scene, camera);
  const onPasses = engine.stats.passCount, onBytes = engine.stats.targetBytes;
  const on = await engine.capture(scene, camera, options);
  engine.render(scene, camera, target);
  engine.setBloom(0);
  const inTarget = await engine.capture(preview, camera, options);
  const offAgain = await engine.capture(scene, camera, options);
  engine.render(scene, camera);

  const offRestored = off.every((value, i) => value === offAgain[i]);
  let targetDifference = 0;
  for (let i = 0; i < on.length; i++) targetDifference = Math.max(targetDifference, Math.abs(on[i] - inTarget[i]));
  const peak = (pixels: Uint8Array, x: number, y: number) => {
    const i = (y * WIDTH + x) * 4;
    return Math.max(pixels[i], pixels[i + 1], pixels[i + 2]);
  };
  // The plain sprite stays below display white: neither its edge glows nor its inside brightens, in either mode.
  const plainHalo = peak(on, 18, 20), paletteHalo = peak(on, 163, 86), shapeHalo = peak(on, 100, 92);
  const plainBase = peak(off, 22, 12), plainBrightened = peak(on, 22, 12) - plainBase;
  if (!offRestored || targetDifference > 1 || engine.stats.passCount !== offPasses || engine.stats.targetBytes !== offBytes) {
    throw new Error(`disabled frame or offscreen bloom differs: ${offRestored}, ${targetDifference}, ${engine.stats.targetBytes}/${offBytes}`);
  }
  if (onPasses !== 9 || onBytes <= offBytes || paletteHalo < 8 || shapeHalo < 5
    || peak(off, 163, 86) || peak(off, 100, 92) || plainHalo !== 0 || plainBase === 0 || plainBrightened !== 0) {
    throw new Error(`bloom ramp or pass accounting differs: ${engine.bloomMode} ${onPasses} ${onBytes} halo ${plainHalo}/${paletteHalo}/${shapeHalo}`
      + ` plain ${plainBase}+${plainBrightened}`);
  }

  let singleTexelHalo: number | null = null;
  if (engine.bloomMode === 'hdr') {
    // At 2.0 linear a one-pixel emitter is brighter than white but becomes dimmer than white if the kernel averages first.
    const width = 17, height = 13;
    engine.resize(width, height, 1);
    const pinpoint = engine.createScene({ spriteCapacity: 1, lineCapacity: 0, emission: true, clearColor: CLEAR });
    await pinpoint.ready;
    pinpoint.addSprite({ texture: white, x: 8, y: 6, width: 1, height: 1, emission: 1 });
    const close = engine.createCamera({ x: width / 2, y: height / 2, pixelSnap: true });
    const noGlow = await engine.capture(pinpoint, close, { width, height });
    engine.setBloom(1, 0);
    const glow = await engine.capture(pinpoint, close, { width, height });
    const outside = (6 * width + 9) * 4;
    singleTexelHalo = glow[outside] - noGlow[outside];
    if (noGlow[outside] !== 0 || singleTexelHalo < 8) {
      const row = (a: Uint8Array) => [...a].filter((_, i) => i % 4 === 0 && Math.floor(i / (width * 4)) === 6);
      throw new Error(`isolated HDR texel lost its glow (${singleTexelHalo}): ${row(noGlow)} / ${row(glow)}`);
    }
    pinpoint.destroy();
    engine.resize(WIDTH, HEIGHT, 1);
  }

  engine.setBloom(0.65, 0);
  engine.render(scene, camera);
  const noUpsamples = engine.stats.passCount;
  if (noUpsamples !== 6) throw new Error('zero bloom radius retained upsample passes');
  engine.setBloom(0.65, 0.7);
  const stats = { mode: engine.bloomMode, offPasses, onPasses, noUpsamples, offBytes, onBytes, plainHalo, plainBrightened, paletteHalo, shapeHalo,
    targetDifference, offRestored, singleTexelHalo, lateCompiles: 0, gpuErrors: 0, gpuPassMs: null as number | null, gpuSamples: 0 };
  if (fallback) Object.assign(stats, { opaque, webgpuExposed, requestedBackend: backend, skippedWebgpuStage: skipped.stage,
    skippedWebgpuReason: skipped.message, hardware: !engine.stats.fallbackAdapter });
  harness.stats = stats;
  harness.ready = true;
  function paint(): void {
    if (allocationWorkload) {
      engine.writeTexture(density, densityBytes);
      shapes.clear();
      shapes.circle(95, 92, 3, shapeStyle);
    }
    engine.render(scene, camera);
    stats.lateCompiles = engine.stats.lateCompiles;
    stats.gpuErrors = engine.stats.gpuErrors;
    stats.gpuPassMs = engine.stats.gpuPassMs;
    stats.gpuSamples = engine.stats.gpuSamples;
    harness.frame = engine.stats.frame;
    requestAnimationFrame(paint);
  }
  requestAnimationFrame(paint);
}

void main().catch(problem => { harness.error = problem instanceof Error ? problem.message : String(problem); });
