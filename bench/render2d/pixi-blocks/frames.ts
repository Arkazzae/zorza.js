import { diffImages, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { expected, height, width } from './fixture.ts';

interface Row {
  name: string;
  canvas: HTMLCanvasElement;
  frame(poses: Float64Array): void;
  verify(poses: Float64Array): void;
  stats?: { readonly passCount: number; readonly targetBytes: number; readonly lateCompiles: number; readonly gpuErrors: number };
}

// Sample actual commands on every callback, including frames that have no image readback.
function watchDraws(webgpu: boolean) {
  const proto = webgpu ? GPURenderPassEncoder.prototype : WebGL2RenderingContext.prototype;
  const methods = webgpu ? ['draw', 'drawIndexed'] : ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'];
  let count = 0;
  const restore = methods.map(name => {
    const own = Object.getOwnPropertyDescriptor(proto, name);
    const original = Reflect.get(proto, name);
    Reflect.set(proto, name, function (this: unknown, ...args: unknown[]) {
      count++;
      return Reflect.apply(original, this, args);
    });
    return () => own ? Object.defineProperty(proto, name, own) : Reflect.deleteProperty(proto, name);
  });
  return {
    read() { return count; },
    stop() { for (const reset of restore) reset(); },
  };
}

// Count WebGL presentation targets (none for direct sRGB) and the one-pixel
// WebGPU startup probe. Reject other attachments. Usage flags alone include sampled
// textures that PixiJS never renders into.
function monitor(webgpu: boolean) {
  let attachments = 0, passes = 0;
  if (!webgpu) {
    const gl = WebGL2RenderingContext.prototype;
    const { framebufferTexture2D, framebufferTextureLayer, framebufferRenderbuffer, deleteTexture } = gl;
    let active: WebGLTexture | null = null, peak = 0;
    gl.framebufferTexture2D = function (...args) {
      if (args[3]) {
        if (active) throw new Error('Overlapping WebGL targets');
        active = args[3];
        peak = Math.max(peak, this.drawingBufferWidth * this.drawingBufferHeight * 4);
        attachments++;
      }
      framebufferTexture2D.apply(this, args);
    };
    gl.deleteTexture = function (texture) {
      if (active === texture) active = null;
      deleteTexture.call(this, texture);
    };
    gl.framebufferTextureLayer = function (...args) {
      if (args[2]) throw new Error('Unexpected layered render target');
      framebufferTextureLayer.apply(this, args);
    };
    gl.framebufferRenderbuffer = function (...args) {
      if (args[3]) throw new Error('Unexpected renderbuffer');
      framebufferRenderbuffer.apply(this, args);
    };
    return () => {
      Object.assign(gl, { framebufferTexture2D, framebufferTextureLayer, framebufferRenderbuffer, deleteTexture });
      return { attachments, passes, peak };
    };
  }
  const canvas = new WeakSet<object>(), probes = new WeakSet<GPUTextureView>();
  const { getCurrentTexture } = GPUCanvasContext.prototype;
  const { createView } = GPUTexture.prototype;
  const { beginRenderPass } = GPUCommandEncoder.prototype;
  GPUCanvasContext.prototype.getCurrentTexture = function () {
    const texture = getCurrentTexture.call(this);
    canvas.add(texture);
    return texture;
  };
  GPUTexture.prototype.createView = function (desc) {
    const view = createView.call(this, desc);
    if (canvas.has(this)) canvas.add(view);
    else if (this.label === 'zorza.probe' && this.format === 'rgba8unorm' && this.width === 1 && this.height === 1 &&
      this.depthOrArrayLayers === 1 && this.sampleCount === 1 && this.mipLevelCount === 1) probes.add(view);
    return view;
  };
  GPUCommandEncoder.prototype.beginRenderPass = function (desc) {
    if (desc.depthStencilAttachment || !Array.isArray(desc.colorAttachments)) throw new Error('Unexpected pass attachments');
    for (const color of desc.colorAttachments) {
      if (!color) continue;
      if (color.resolveTarget) throw new Error('Unexpected resolve target');
      if (canvas.has(color.view)) continue;
      if (passes !== 0 || !probes.has(color.view)) throw new Error('Unexpected offscreen target');
      attachments++;
    }
    passes++;
    return beginRenderPass.call(this, desc);
  };
  return () => {
    GPUCanvasContext.prototype.getCurrentTexture = getCurrentTexture;
    GPUTexture.prototype.createView = createView;
    GPUCommandEncoder.prototype.beginRenderPass = beginRenderPass;
    return { attachments, passes, peak: 4 * attachments };
  };
}

// Open only the measured row before sampling. The remaining three rows start
// afterwards for the same image and work checks as in the paired runs.
export function startFrames(webgpu: boolean) {
  const sample = startFrameWindow(webgpu, 2);
  return (row: Row, poses: Float64Array[]) =>
    sample(row.name, n => row.frame(poses[n % poses.length]), () => {
      row.verify(poses[0]);
      const image = readCanvas(row.canvas), reference = expected(poses[0]);
      if (diffImages(image, reference, width).pixels || image.length !== width * height * 4 ||
        image.some((channel, i) => (i & 3) === 3 && channel !== reference[i])) throw new Error('First frame mismatch');
    }, row.canvas, row.stats);
}

// Start monitoring before creating the first renderer. The caller retains its first image for verification.
export function startFrameWindow(webgpu: boolean, glTargets: 1 | 2) {
  const stop = monitor(webgpu);
  const commands = watchDraws(webgpu);
  const started = performance.now();
  return async (name: string, draw: (n: number) => void, verify: () => void, canvas: HTMLCanvasElement, stats?: Row['stats']) => {
    const warmup = 16, samples = 120, draws = new Uint32Array(1 + warmup + samples);
    const init = commands.read();
    const before = performance.now();
    draw(0);
    const after = performance.now();
    draws[0] = commands.read() - init;
    let peakTargetBytes = stats?.targetBytes ?? 0;
    const gl = !webgpu && stats ? canvas.getContext('webgl2') : null;
    const srgb = () => gl && Reflect.get(gl, 'drawingBufferFormat') === gl.SRGB8_ALPHA8;
    const direct = srgb();
    let directPasses = 0;
    function verifyPass() {
      if (!gl) return;
      if (stats!.passCount !== (direct ? 1 : 2)) throw new Error('Unexpected WebGL pass count');
      if (direct) directPasses++;
    }
    verifyPass();
    verify();
    const intervals = new Float64Array(samples);
    await new Promise<void>((resolve, reject) => {
      let n = 0, previous = 0;
      function frame(now: number): void {
        try {
          if (n >= warmup) intervals[n - warmup] = now - previous;
          previous = now;
          const previousDraws = commands.read();
          draw(n + 1);
          draws[n + 1] = commands.read() - previousDraws;
          verifyPass();
          peakTargetBytes = Math.max(peakTargetBytes, stats?.targetBytes ?? 0);
          if (++n < warmup + samples) requestAnimationFrame(frame);
          else resolve();
        } catch (error) { reject(error); }
      }
      requestAnimationFrame(frame);
    });
    commands.stop();
    const { attachments, passes, peak } = stop();
    // The block page replaces its initial 300 × 150 target on resize.
    // The small scenes size the canvas before opening the renderer.
    if (srgb() !== direct || attachments !== (stats ? webgpu ? 1 : direct ? 0 : glTargets : 0) ||
      (webgpu && passes !== warmup + samples + 1 + attachments)) {
      throw new Error('Unexpected render targets or missing passes ' + JSON.stringify({ attachments, passes }));
    }
    // The device probe is released before engine.stats becomes available.
    if (!webgpu && peakTargetBytes !== peak) throw new Error('WebGL target accounting mismatch');
    peakTargetBytes = Math.max(peakTargetBytes, peak);
    return { name, firstUseMs: after - started, firstDrawMs: after - before, firstImage: true,
      peakTargetBytes, attachments, passes, ...(direct && { drawingBufferFormat: gl!.SRGB8_ALPHA8, directPasses }),
      lateCompiles: stats?.lateCompiles, gpuErrors: stats?.gpuErrors,
      warmup, intervals: Array.from(intervals), draws: Array.from(draws) };
  };
}
