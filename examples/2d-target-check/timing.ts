import { createEngine2D, type BackendPreference } from '../../src/2d/index.ts';
import { frames } from '../lifecycle/harness.ts';

type CapturePhases = {
  readbackStart?: number;
  readbackReady?: number;
  hostCopyMs?: number;
  scaleMs?: number;
};

// Instrument browser calls only in the phase diagnostic, separate from gate timings.
function profileReadback(backend: string, active: () => CapturePhases | undefined): () => void {
  if (backend === 'webgpu') {
    const prototype = GPUBuffer.prototype;
    const map = prototype.mapAsync;
    prototype.mapAsync = function (...args) {
      const phase = active();
      if (phase) phase.readbackStart = performance.now();
      const mapped = map.apply(this, args);
      if (phase) void mapped.then(() => { phase.readbackReady = performance.now(); }, () => {});
      return mapped;
    };
    return () => { prototype.mapAsync = map; };
  }
  const prototype = WebGL2RenderingContext.prototype;
  const read = prototype.readPixels, wait = prototype.clientWaitSync, copy = prototype.getBufferSubData;
  prototype.readPixels = new Proxy(read, {
    apply(method, target, args) {
      const phase = active();
      if (phase) phase.readbackStart = performance.now();
      return Reflect.apply(method, target, args);
    },
  });
  prototype.clientWaitSync = function (...args) {
    const status = wait.apply(this, args);
    const phase = active();
    if (phase && (status === this.ALREADY_SIGNALED || status === this.CONDITION_SATISFIED)) {
      phase.readbackReady = performance.now();
    }
    return status;
  };
  prototype.getBufferSubData = function (...args) {
    const phase = active();
    const started = performance.now();
    copy.apply(this, args);
    if (phase) phase.hostCopyMs = performance.now() - started;
  };
  return () => {
    prototype.readPixels = read;
    prototype.clientWaitSync = wait;
    prototype.getBufferSubData = copy;
  };
}

export async function timeTargets(canvas: HTMLCanvasElement, backend: BackendPreference, mode: string,
  scale = 3, profile = false): Promise<object> {
  const width = 448, height = 252, outputWidth = width * scale, outputHeight = height * scale;
  let activePhase: CapturePhases | undefined;
  const half = width / 2;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      pixels[o] = x < width / 2 ? 200 : 20;
      pixels[o + 1] = y < height / 2 ? 40 : 180;
      pixels[o + 2] = 60; pixels[o + 3] = 255;
    }
  }
  let observedBackend: string = mode === 'canvas2d' ? 'canvas2d' : backend;
  let draw: () => void, capture: () => Promise<Uint8Array | Uint8ClampedArray>, dispose: () => void;
  if (mode === 'pixi' || mode === 'pixi-pbo') {
    const pbo = mode === 'pixi-pbo';
    if (pbo && backend !== 'webgl2') throw new Error('Pixi PBO capture diagnostic requires WebGL 2');
    // The pinned benchmark dependency is copied beside this file by the runner.
    const pixiPath = './pixi.min.mjs';
    const { BufferImageSource, Container, RenderTexture, Sprite, Texture, WebGLRenderer, WebGPURenderer } = await import(pixiPath);
    const renderer = backend === 'webgpu' ? new WebGPURenderer() : new WebGLRenderer();
    await renderer.init({ canvas, width, height, resolution: 1, antialias: false, backgroundAlpha: 1 });
    const scene = new Container(), output = new Container();
    const source = new BufferImageSource({ resource: pixels, width, height, format: pbo ? 'rgba8unorm-srgb' : 'rgba8unorm', scaleMode: 'nearest' });
    const board = new Sprite(new Texture({ source }));
    scene.addChild(board);
    const left = RenderTexture.create({ width: half, height, scaleMode: 'nearest' });
    const right = RenderTexture.create({ width: half, height, scaleMode: 'nearest' });
    // Pixi's extractor copies into a temporary texture using the GPU's preferred canvas format.
    const captureFormat = backend === 'webgpu' ? navigator.gpu.getPreferredCanvasFormat() : pbo ? 'rgba8unorm-srgb' : 'bgra8unorm';
    const large = RenderTexture.create({ width, height, resolution: scale, scaleMode: 'nearest', format: captureFormat });
    const first = new Sprite(left), second = new Sprite(right);
    second.x = half;
    output.addChild(first, second);
    const view1 = { container: scene, target: left, clear: true };
    const view2 = { container: scene, target: right, clear: true };
    const captureView = { container: scene, target: large, clear: true };
    draw = () => {
      board.x = 0; renderer.render(view1);
      board.x = -half + 12; renderer.render(view2);
      renderer.render(output);
    };
    const gl: WebGL2RenderingContext | undefined = pbo ? renderer.gl : undefined;
    const pack = gl?.createBuffer();
    const out = pbo ? new Uint8Array(outputWidth * outputHeight * 4) : undefined;
    if (gl) {
      if (!pack || !out) throw new Error('Pixi PBO capture requires a pixel pack buffer');
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, out.length, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    }
    capture = async () => {
      board.x = 0; renderer.render(captureView);
      if (!gl || !out) return renderer.extract.pixels(large).pixels;
      // Use Pixi's own framebuffer selection with the same asynchronous readback as Zorza.
      const target = renderer.renderTarget.getRenderTarget(large);
      const gpu = renderer.renderTarget.getGpuRenderTarget(target);
      renderer.renderTarget.adaptor.bindFramebuffer(gpu.resolveTargetFramebuffer);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack ?? null);
      gl.readPixels(0, 0, outputWidth, outputHeight, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!fence) throw new Error('Pixi PBO capture could not create fence');
      gl.flush();
      try {
        let status: GLenum;
        do {
          await new Promise<void>(resolve => setTimeout(resolve, 1));
          status = gl.clientWaitSync(fence, 0, 0);
        } while (status === gl.TIMEOUT_EXPIRED);
        if (status === gl.WAIT_FAILED) throw new Error('Pixi PBO capture fence failed');
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack ?? null);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        return out;
      } finally {
        gl.deleteSync(fence);
      }
    };
    dispose = () => {
      if (gl && pack) gl.deleteBuffer(pack);
      left.destroy(true); right.destroy(true); large.destroy(true); renderer.destroy();
    };
  } else if (mode === 'canvas2d') {
    const source = new OffscreenCanvas(width, height);
    source.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
    const large = new OffscreenCanvas(outputWidth, outputHeight);
    const read = large.getContext('2d', { willReadFrequently: true, alpha: false })!;
    const screen = canvas.getContext('2d', { alpha: false })!;
    canvas.width = width; canvas.height = height;
    read.imageSmoothingEnabled = false;
    screen.imageSmoothingEnabled = false;
    draw = () => {
      screen.drawImage(source, 0, 0, half, height, 0, 0, half, height);
      screen.drawImage(source, half - 12, 0, half, height, half, 0, half, height);
    };
    capture = async () => {
      const started = activePhase ? performance.now() : 0;
      read.drawImage(source, 0, 0, outputWidth, outputHeight);
      const ready = activePhase ? performance.now() : 0;
      const result = read.getImageData(0, 0, outputWidth, outputHeight).data;
      if (activePhase) {
        activePhase.scaleMs = ready - started;
        activePhase.hostCopyMs = performance.now() - ready;
      }
      return result;
    };
    dispose = () => {};
  } else {
    const raster = mode === 'raster';
    const engine = await createEngine2D(canvas, { backend, timestamps: raster, renderTargets: true, onError: message => { throw new Error(message); } });
    observedBackend = engine.backend;
    const scene = engine.createScene();
    const board = engine.createTexture({ width, height, data: pixels });
    scene.addSprite({ texture: board });
    const captureView = engine.createCamera({ x: half, y: height / 2 });
    if (raster) {
      // Keep the logical board and camera fixed while varying raster size. This
      // uses the public GPU timer and the onscreen path without a capture read.
      engine.resize(width, height, scale);
      let frame = 0, lastSample = 0;
      const gpuPassMs: number[] = [];
      await frames(() => {
        engine.render(scene, captureView);
        const stats = engine.stats;
        if (stats.gpuSampleFrame > lastSample && stats.gpuSampleFrame > 24 && stats.gpuPassMs !== null) {
          lastSample = stats.gpuSampleFrame;
          gpuPassMs.push(stats.gpuPassMs);
        }
        return ++frame < 64;
      });
      const { passCount, gpuErrors, lateCompiles } = engine.stats;
      engine.destroy();
      return { mode, backend: observedBackend, width, height, outputWidth, outputHeight, gpuPassMs, passCount, gpuErrors, lateCompiles };
    }
    const output = engine.createScene();
    const first = engine.createRenderTarget(half, height), second = engine.createRenderTarget(half, height);
    output.addSprite({ texture: first });
    output.addSprite({ texture: second, x: half });
    const view1 = engine.createCamera({ x: half / 2, y: height / 2 });
    const view2 = engine.createCamera({ x: half + half / 2 - 12, y: height / 2 });
    const viewOutput = engine.createCamera({ x: half, y: height / 2 });
    engine.resize(width, height);
    const options = { width: outputWidth, height: outputHeight, out: new Uint8Array(outputWidth * outputHeight * 4) };
    draw = () => {
      engine.render(scene, view1, first);
      engine.render(scene, view2, second);
      engine.render(output, viewOutput);
    };
    capture = () => engine.capture(scene, captureView, options);
    dispose = () => engine.destroy();
  }

  const firstStarted = performance.now();
  draw();
  const firstDrawMs = performance.now() - firstStarted;
  const firstTimedTick = 24;
  const captureTicks = [firstTimedTick, 42, 60, 78];
  let previous = 0, tick = 0;
  let pending: Promise<Uint8Array | Uint8ClampedArray> | undefined;
  let frameCaptures = 0;
  let readbackError: unknown;
  let firstFrameMs = 0;
  const cpu: number[] = [], intervals: number[] = [], captures: number[] = [], captureSubmitMs: number[] = [];
  const capturePhases: object[] = [];
  const stopProfiling = profile && mode === 'engine' ? profileReadback(observedBackend, () => activePhase) : undefined;
  try {
    await frames(now => {
      const start = performance.now();
      if (tick === 0) firstFrameMs = start - firstStarted;
      draw();
      if (tick >= firstTimedTick) {
        cpu.push(performance.now() - start);
        intervals.push(now - previous);
      }
      const take = tick === 12 || captureTicks.includes(tick);
      if (take && !pending) {
        const started = performance.now();
        const measured = tick >= firstTimedTick;
        const phase: CapturePhases | undefined = profile && measured ? {} : undefined;
        activePhase = phase;
        pending = capture();
        if (measured) captureSubmitMs.push(performance.now() - started);
        void pending.then(() => {
          const finished = performance.now();
          if (measured) { captures.push(finished - started); frameCaptures++; }
          if (phase) {
            const { readbackStart, readbackReady, hostCopyMs, scaleMs } = phase;
            if (mode === 'engine' && (readbackStart === undefined || readbackReady === undefined)) {
              readbackError = new Error('capture phase diagnostic did not observe the readback');
            }
            capturePhases.push({
              workBeforeReadbackMs: readbackStart === undefined ? undefined : readbackStart - started,
              readbackWaitMs: readbackStart === undefined || readbackReady === undefined ? undefined : readbackReady - readbackStart,
              finishAfterReadbackMs: readbackReady === undefined ? undefined : finished - readbackReady,
              hostCopyMs, scaleMs,
            });
          }
          activePhase = undefined;
          pending = undefined;
        }, error => { readbackError = error; activePhase = undefined; pending = undefined; });
      }
      previous = now;
      return tick++ < 95;
    });
    await pending;
  } finally {
    stopProfiling?.();
  }
  if (readbackError) throw readbackError;
  if (frameCaptures !== 4) throw new Error(`expected 4 completed timed captures, got ${frameCaptures}`);
  const result = await capture();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(result)));
  const gl = backend === 'webgl2' && mode !== 'canvas2d' ? canvas.getContext('webgl2') : null;
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  dispose();
  // Keep the interval ending at each capture's submission frame and the next two intervals.
  const captureFrameIntervals = captureTicks.map(tick => intervals.slice(tick - firstTimedTick, tick - firstTimedTick + 3));
  const percentile = (values: number[], value: number): number => {
    values.sort((a, b) => a - b);
    return values[Math.ceil(values.length * value) - 1];
  };
  return {
    mode, backend: observedBackend, glRenderer, width, height, outputWidth, outputHeight, ...(profile ? { capturePhases } : {}), firstDrawMs, firstFrameMs, captures, captureSubmitMs, hash: Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join(''),
    captureFrameIntervals, frameP99Ms: percentile(intervals, 0.99), cpuMeanMs: cpu.reduce((sum, item) => sum + item, 0) / cpu.length,
    cpuP99Ms: percentile(cpu, 0.99),
  };
}
