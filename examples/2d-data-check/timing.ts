import { createColorMap, createEngine2D, type BackendPreference, type Stats2D } from '../../src/2d/index.ts';
import { frames, readCanvas } from '../lifecycle/harness.ts';

export async function timeData(canvas: HTMLCanvasElement, backend: BackendPreference, mode: string, width: number, sampleGpu = false): Promise<object> {
  const height = width * 9 / 16;
  const cells = width * height, nFrames = 12;
  const palette = new Uint8Array(256 * 32 * 4);
  for (let shade = 0; shade < 32; shade++) {
    for (let material = 0; material < 256; material++) {
      const o = 4 * (material + shade * 256);
      palette[o] = material; palette[o + 1] = material * 13 + shade * 7;
      palette[o + 2] = material * 7 - shade * 11; palette[o + 3] = 255;
    }
  }
  const input = Array.from({ length: nFrames }, (_, frame) => {
    const data = new Uint8Array(cells * 2);
    for (let i = 0; i < cells; i++) {
      const x = i % width, y = Math.floor(i / width);
      data[2 * i] = (x * 11 ^ y * 7 ^ frame * 9) & 255;
      data[2 * i + 1] = (x + y + frame) & 31;
    }
    return data;
  });
  const image = new ImageData(width, height), packedPixels = new Uint32Array(image.data.buffer);
  const bytes = new Uint8Array(image.data.buffer), palettePixels = new Uint32Array(palette.buffer);
  function paintOnCpu(frame: number): void {
    const words = input[frame];
    for (let i = 0; i < cells; i++) packedPixels[i] = palettePixels[words[i * 2] + words[i * 2 + 1] * 256];
  }

  let observedBackend: string = mode === 'canvas2d' ? 'canvas2d' : backend;
  let draw: (frame: number) => void, dispose: () => void;
  let stats: Stats2D | undefined;
  let bytesPerUpload = bytes.byteLength;
  if (mode === 'canvas2d') {
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false })!;
    draw = frame => { paintOnCpu(frame); context.putImageData(image, 0, 0); };
    dispose = () => {};
  } else if (mode === 'pixi') {
    const module = './pixi.min.mjs';
    const { BufferImageSource, Container, Sprite, Texture, WebGLRenderer, WebGPURenderer } = await import(module);
    const renderer = backend === 'webgpu' ? new WebGPURenderer() : new WebGLRenderer();
    await renderer.init({ canvas, width, height, resolution: 1, antialias: false, backgroundAlpha: 1 });
    const scene = new Container();
    const source = new BufferImageSource({ resource: bytes, width, height, format: 'rgba8unorm', scaleMode: 'nearest' });
    scene.addChild(new Sprite(new Texture({ source })));
    draw = frame => { paintOnCpu(frame); source.update(); renderer.render(scene); };
    dispose = () => renderer.destroy();
  } else {
    const v060 = './v060/src/2d/index.js';
    const create = mode === 'rgba060' ? (await import(v060) as { createEngine2D: typeof createEngine2D }).createEngine2D : createEngine2D;
    const engine = await create(canvas, { backend, timestamps: sampleGpu, onError: message => { throw new Error(message); } });
    engine.resize(width, height);
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    observedBackend = engine.backend;
    if (sampleGpu) stats = engine.stats;
    const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 1, ...(mode === 'map' && { colorMaps: ['rg8'] as const }) });
    // The 0.6.0 engine has no scene.ready; awaiting undefined is a no-op there.
    await scene.ready;
    if (mode === 'map') {
      const texture = engine.createTexture({ width, height, format: 'rg8' });
      const colors = engine.createTexture({ width: 256, height: 32, data: palette });
      scene.addSprite({ texture, colorMap: createColorMap({ mode: 'index', palette: colors }) });
      bytesPerUpload = input[0].byteLength;
      draw = frame => { engine.writeTexture(texture, input[frame]); engine.render(scene, camera); };
    } else {
      const texture = engine.createTexture({ width, height });
      scene.addSprite({ texture });
      draw = frame => { paintOnCpu(frame); engine.writeTexture(texture, bytes); engine.render(scene, camera); };
    }
    dispose = () => engine.destroy();
  }

  const start = performance.now();
  draw(0);
  const firstDrawMs = performance.now() - start;
  let firstFrameMs = 0;
  const cpu: number[] = [], intervals: number[] = [];
  const gpuPass: number[] = [];
  let tick = 0, previous = 0, sampledFrame = 0;
  let result: Uint8ClampedArray | undefined;
  await frames(now => {
    const startDraw = performance.now();
    if (tick === 0) firstFrameMs = startDraw - start;
    draw(tick % nFrames);
    if (tick >= 24) {
      cpu.push(performance.now() - startDraw);
      intervals.push(now - previous);
      if (stats && stats.gpuSampleFrame > sampledFrame && stats.gpuPassMs !== null) {
        gpuPass.push(stats.gpuPassMs);
        sampledFrame = stats.gpuSampleFrame;
      }
    }
    previous = now;
    if (tick === 95) result = readCanvas(canvas);
    return tick++ < 95;
  });
  paintOnCpu(95 % nFrames);
  let maxDiff = 0;
  for (let i = 0; i < bytes.length; i++) maxDiff = Math.max(maxDiff, Math.abs(bytes[i] - result![i]));
  if (maxDiff > 0) throw new Error(`data-texture raster differs by ${maxDiff} for ${mode}`);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(result!)));
  const gl = backend === 'webgl2' && mode !== 'canvas2d' ? canvas.getContext('webgl2') : null;
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  dispose();
  const percentile = (values: number[], value: number): number => {
    values.sort((a, b) => a - b);
    return values[Math.ceil(values.length * value) - 1];
  };
  return {
    mode, backend: observedBackend, glRenderer, width, height, firstDrawMs, firstFrameMs, bytesPerUpload, maxDiff,
    hash: Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join(''),
    frameP99Ms: percentile(intervals, 0.99), cpuMeanMs: cpu.reduce((sum, item) => sum + item, 0) / cpu.length,
    cpuP99Ms: percentile(cpu, 0.99), gpuSamples: gpuPass.length, gpuMs: percentile(gpuPass, 0.5),
  };
}
