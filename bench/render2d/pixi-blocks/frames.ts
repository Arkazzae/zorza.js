import { diffImages, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { expected, height, width } from './fixture.ts';

interface Row {
  name: string;
  canvas: HTMLCanvasElement;
  frame(poses: Float64Array): void;
  verify(poses: Float64Array): void;
  stats?: { readonly targetBytes: number; readonly lateCompiles: number; readonly gpuErrors: number };
}

// These specific scenes draw straight to the canvas, except for Zorza's fixed
// WebGL presentation target. Reject additional attachments instead of estimating
// target memory from usage flags, which PixiJS also sets on sampled textures.
function monitor(webgpu: boolean) {
  let attachments = 0, passes = 0;
  if (!webgpu) {
    const gl = WebGL2RenderingContext.prototype;
    const { framebufferTexture2D, framebufferTextureLayer, framebufferRenderbuffer } = gl;
    gl.framebufferTexture2D = function (...args) {
      if (args[3]) attachments++;
      framebufferTexture2D.apply(this, args);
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
      Object.assign(gl, { framebufferTexture2D, framebufferTextureLayer, framebufferRenderbuffer });
      return { attachments, passes };
    };
  }
  const canvas = new WeakSet<object>();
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
    return view;
  };
  GPUCommandEncoder.prototype.beginRenderPass = function (desc) {
    if (desc.depthStencilAttachment || !Array.isArray(desc.colorAttachments)) throw new Error('Unexpected pass attachments');
    for (const color of desc.colorAttachments) {
      if (color && (color.resolveTarget || !canvas.has(color.view))) attachments++;
    }
    passes++;
    return beginRenderPass.call(this, desc);
  };
  return () => {
    GPUCanvasContext.prototype.getCurrentTexture = getCurrentTexture;
    GPUTexture.prototype.createView = createView;
    GPUCommandEncoder.prototype.beginRenderPass = beginRenderPass;
    return { attachments, passes };
  };
}

// Open only the measured row before sampling. The remaining three rows start
// afterwards for the same image and work checks as in the paired runs.
export function startFrames(webgpu: boolean) {
  const stop = monitor(webgpu);
  const started = performance.now();
  return async (row: Row, poses: Float64Array[]) => {
    const before = performance.now();
    row.frame(poses[0]);
    const after = performance.now();
    const stats = row.stats;
    let peakTargetBytes = stats?.targetBytes ?? 0;
    row.verify(poses[0]);
    const image = readCanvas(row.canvas), reference = expected(poses[0]);
    if (diffImages(image, reference, width).pixels || image.length !== width * height * 4 ||
      image.some((channel, i) => (i & 3) === 3 && channel !== reference[i])) throw new Error('First frame mismatch');

    const warmup = 16, samples = 120, intervals = new Float64Array(samples);
    await new Promise<void>((resolve, reject) => {
      let n = 0, previous = 0;
      function frame(now: number): void {
        try {
          if (n >= warmup) intervals[n - warmup] = now - previous;
          previous = now;
          row.frame(poses[(n + 1) % poses.length]);
          peakTargetBytes = Math.max(peakTargetBytes, stats?.targetBytes ?? 0);
          if (++n < warmup + samples) requestAnimationFrame(frame);
          else resolve();
        } catch (error) { reject(error); }
      }
      requestAnimationFrame(frame);
    });
    const { attachments, passes } = stop();
    if (attachments !== Number(!webgpu && !!stats) || (webgpu && passes < warmup + samples + 1)) {
      throw new Error('Unexpected render targets or missing passes ' + JSON.stringify({ attachments, passes }));
    }
    return { name: row.name, firstUseMs: after - started, firstDrawMs: after - before, firstImage: true,
      peakTargetBytes, attachments, passes, lateCompiles: stats?.lateCompiles, gpuErrors: stats?.gpuErrors,
      warmup, intervals: Array.from(intervals) };
  };
}
