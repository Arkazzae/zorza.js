// zorzajs/readback on WebGPU: the frame's canvas texture, a view target or the frame's single-sample scene depth is
// copied into a mappable buffer, taken from a pool.

import { fail } from '../core/assert.ts';
import { release } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import type { SceneCore } from '../render/backend.ts';
import type { DepthResolvePass } from '../render/post-depth-pass.ts';
import type { RenderScene, Renderer } from '../render/renderer.ts';
import { decodeFloats } from './decode.ts';
import type { ReadbackCopier, ReadbackRequest, ReadbackResult } from './types.ts';

/** Contexts this module made readable, for browsers without getConfiguration. */
const readable = new WeakSet<GPUCanvasContext>();

/** Whether the canvas textures of `context` can be copied from. Others configure it too: a frame debugger, a later engine. */
function copies(context: GPUCanvasContext): boolean {
  const now = context.getConfiguration?.();
  return now === undefined || now === null ? readable.has(context) : ((now.usage ?? 0) & GPUTextureUsage.COPY_SRC) !== 0;
}

/**
 * The renderer's depth resolve (post-depth-pass.ts initDepthResolve) for a scene whose renderer has not made it. Made
 * here from the shader alone: an import of that module would change how the published package splits, and cost every
 * first frame two files.
 */
async function depthResolve(device: GPUDevice): Promise<DepthResolvePass> {
  const { default: code } = await import('../../shaders/readback-depth.wgsl.ts');
  const module = device.createShaderModule({ label: 'post.depth', code });
  // 2 is GPUShaderStage.FRAGMENT.
  const layout = device.createBindGroupLayout({ label: 'post.depth.group0', entries: [{ binding: 0, visibility: 2, texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true } }] });
  const pipeline = await device.createRenderPipelineAsync({
    label: 'post.depth',
    layout: device.createPipelineLayout({ label: 'post.depth', bindGroupLayouts: [layout] }),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_resolve_depth', targets: [] },
    primitive: { topology: 'triangle-list' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
  });
  const depth: GPURenderPassDepthStencilAttachment = {
    view: undefined as unknown as GPUTextureView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store',
  };
  return { pipeline, layout, depth, desc: { label: 'depth resolve', colorAttachments: [], depthStencilAttachment: depth }, bindGroup: null, source: null };
}

export function createCopier(r: Renderer, core: SceneCore): ReadbackCopier {
  const scene = core as RenderScene;
  const { device } = r;
  const context = r.gpu.context;
  const pool: GPUBuffer[] = [];
  let resolving = false, destroyed = false;
  /** Why the depth resolve did not compile: depth reads are rejected with it. */
  let failed: unknown = null;
  const targets = () => (scene.colorFormat === r.colorFormat ? r.hdrTargets : r.displayTargets);

  function prepare(request: ReadbackRequest, view: unknown): boolean {
    if (request.depth) {
      if (view !== undefined) fail('readback: depth is read from a frame drawn with frame(), not frameViews()');
      // With multisampling the single-sample depth is written by the depth resolve pass, which only its users load.
      if (r.forward.sampleCount > 1 && r.post.depth === null) {
        if (failed !== null) fail(`readback: depth cannot be read, the pass that resolves it did not compile: ${failed}`);
        if (!resolving) {
          resolving = true;
          void depthResolve(device).then((pass) => { r.post.depth ??= pass; }, (error: unknown) => { failed = error; });
        }
        return false;
      }
      // Targets made from now on can be copied from; those that exist are remade.
      for (const t of [r.hdrTargets, r.displayTargets]) {
        if (t === null || t.copyDepth) continue;
        t.copyDepth = true;
        t.canvasWidth = 0;
      }
    } else if (request.target < 0 && !copies(context)) {
      // Once a context, before the frame takes its canvas texture: as gpu.ts configured it, with copies allowed.
      context.configure({
        device, format: r.gpu.format, alphaMode: r.transparent ? 'premultiplied' : 'opaque',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      r.canvasTextures.fill(null);
      readable.add(context);
    }
    return true;
  }

  async function read(texture: GPUTexture, request: ReadbackRequest, width: number, height: number): Promise<ReadbackResult> {
    const rect = request.rect ?? { x: 0, y: 0, width, height };
    const format = texture.format;
    const texel = format === 'rgba16float' ? 8 : 4;
    // A depth texture is copied whole (WebGPU copies no part of one), and the rect cut out of the bytes.
    const copied = request.depth ? { x: 0, y: 0, width: texture.width, height: texture.height } : rect;
    const stride = Math.ceil((copied.width * texel) / 256) * 256;
    const size = stride * copied.height;
    const at = pool.findIndex((b) => b.size >= size);
    // One too small gives way to the larger one, so the pool holds no more buffers than reads were ever in flight.
    if (at < 0) release(scene.mem, pool.shift() ?? null);
    const buffer = at >= 0 ? pool.splice(at, 1)[0] : createBuffer(device, scene.mem, 'readback', size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const encoder = device.createCommandEncoder({ label: 'readback' });
    encoder.copyTextureToBuffer(
      { texture, origin: [copied.x, copied.y], aspect: request.depth ? 'depth-only' : 'all' },
      { buffer, bytesPerRow: stride }, [copied.width, copied.height],
    );
    device.queue.submit([encoder.finish()]);
    try {
      await buffer.mapAsync(GPUMapMode.READ, 0, size);
      const bytes = new Uint8Array(buffer.getMappedRange(0, size));
      const { width: w, height: h } = rect;
      // Rows without the padding copies need.
      const rows = new Uint8Array(w * h * texel);
      const skipX = (rect.x - copied.x) * texel, skipY = rect.y - copied.y;
      for (let y = 0; y < h; y++) rows.set(bytes.subarray((y + skipY) * stride + skipX, (y + skipY) * stride + skipX + w * texel), y * w * texel);
      buffer.unmap();
      const base = { width: w, height: h, rowOrder: 'top-down' } as const;
      if (request.depth) return { ...base, format: 'depth32float', data: new Float32Array(rows.buffer) };
      if (format === 'rgba16float' || format === 'rg11b10ufloat') return { ...base, format: 'rgba32float', data: decodeFloats(rows, format) };
      if (format.startsWith('bgra')) {
        for (let i = 0; i < rows.length; i += 4) { const blue = rows[i]; rows[i] = rows[i + 2]; rows[i + 2] = blue; }
      }
      return { ...base, format: 'rgba8unorm', data: rows };
    } finally {
      // Nothing takes a buffer from a destroyed reader's pool; with the scene destroyed it is freed already.
      if (destroyed) release(scene.mem, buffer);
      else pool.push(buffer);
    }
  }

  return {
    prepare,
    copy(request) {
      let texture: GPUTexture, width: number, height: number;
      if (request.depth) {
        // Targets made during the frame that was prepared have no copy usage yet; the next frame's do.
        const t = targets();
        if (t === null || !t.sceneDepthValid || t.sceneDepth === null || (t.sceneDepth.usage & GPUTextureUsage.COPY_SRC) === 0) return null;
        texture = t.sceneDepth;
        width = t.sceneDepthWidth;
        height = t.sceneDepthHeight;
      } else {
        texture = request.target < 0 ? context.getCurrentTexture() : (scene.viewTargets[request.target] as RenderScene['viewTargets'][number]).texture;
        width = texture.width;
        height = texture.height;
      }
      const { rect } = request;
      if (rect !== undefined && (rect.x + rect.width > width || rect.y + rect.height > height)) {
        fail(`readback: rect ${rect.x}, ${rect.y}, ${rect.width} × ${rect.height} reaches outside the ${width} × ${height} picture`);
      }
      return read(texture, request, width, height);
    },
    // Its buffers are the scene's; those of a reader destroyed alone go now.
    destroy() {
      destroyed = true;
      for (const buffer of pool.splice(0)) release(scene.mem, buffer);
    },
  };
}
