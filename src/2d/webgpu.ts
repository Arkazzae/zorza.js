// The WebGPU renderer of the 2D engine: instanced quads drawn into an sRGB view of the canvas, so blending
// happens in linear light, one draw per texture batch.
//
// This module draws the stock alpha quads on the canvas. Every other pipeline, and the draw that chooses between
// them, comes with variants-webgpu.ts, which loads with the engine or the first scene that declares what needs it.

import { EngineError } from '../core/assert.ts';
import { destroyGpu, srgbCanvasView, withErrorScope, type Gpu } from '../gpu/gpu.ts';
import { createPipelineCache, freeze, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createMemory, release, releaseScope, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import type { GpuTimer } from '../gpu/timestamps.ts';
import type { ColorMapRecord } from './color-map.ts';
import { textureFormatInfo, type TextureFormat2D } from './texture-formats.ts';
import { createQuadPipeline, type QuadPipeline2D } from './quad.ts';
import type { Renderer2D, RendererOptions2D } from './renderer.ts';
import { QUAD_BYTES, type DrawScene, type Pixels2D, type TextureRecord } from './scene.ts';
import type { GpuVariants2D } from './variants-webgpu.ts';

export interface GpuTextureRecord extends TextureRecord {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readback?: GPUBuffer;
  readonly group: GPUBindGroup | null;
  readonly format: TextureFormat2D;
  readonly target: GPUTexelCopyTextureInfo;
  readonly origin: GPUOrigin3DDict;
  readonly layout: GPUTexelCopyBufferLayout;
  readonly extent: GPUExtent3DDict;
}

/** What the variants (variants-webgpu.ts) draw with: the stock renderer's device, pipeline, frame and timer. */
export interface GpuBase2D {
  readonly gpu: Gpu;
  readonly options: RendererOptions2D;
  readonly cache: PipelineCache;
  readonly mem: GpuMemory;
  /** The canvas's sRGB view format. */
  readonly format: GPUTextureFormat;
  readonly quads: QuadPipeline2D;
  readonly uniform: GPUBuffer;
  readonly frameGroup: GPUBindGroup;
  readonly frame: {
    readonly attachment: GPURenderPassColorAttachment;
    readonly passDesc: GPURenderPassDescriptor;
    readonly viewDesc: GPUTextureViewDescriptor;
    readonly commands: GPUCommandBuffer[];
  };
  readonly timers: typeof import('../gpu/timestamps.ts') | null;
  readonly timer: GpuTimer | null;
  /** The errors of work that outlived the engine or its device (made here, so their codes stay this file's). */
  destroyed(): EngineError;
  lost(): EngineError;
}

/** Takes over `gpu`: a failed start releases what it made, and the caller destroys the device. */
export async function createWebGPURenderer2D(gpu: Gpu, options: RendererOptions2D = {}): Promise<Renderer2D<GpuTextureRecord, GPUBuffer>> {
  const { device, context } = gpu, queue = device.queue;
  const format = srgbCanvasView(gpu.format), mem = createMemory();
  const cache = createPipelineCache(device);
  const viewDesc: GPUTextureViewDescriptor = { format };
  const attachment: GPURenderPassColorAttachment = { view: null!, loadOp: 'clear', storeOp: 'store' };
  const passDesc: GPURenderPassDescriptor = { label: '2d frame', colorAttachments: [attachment] };
  const commands: GPUCommandBuffer[] = [null!];
  try {
    const quads = await withErrorScope(device, '2D pipeline', () => createQuadPipeline(cache, format));
    // Only an engine that samples GPU time loads the timer.
    const timers = options.timestamps && gpu.caps.timestampQuery ? await import('../gpu/timestamps.ts') : null;
    const timer = timers ? timers.createGpuTimer(device, mem, true, 1) : null;
    if (timer) passDesc.timestampWrites = timer.writes[0];
    const uniform = createBuffer(device, mem, '2d camera', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const sampler = device.createSampler({ label: '2d nearest' });
    const frameGroup = device.createBindGroup({
      layout: quads.frameLayout, entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: sampler }],
    });

    function makeTexture(width: number, height: number, renderTarget = false, format: TextureFormat2D = 'rgba8', image = false): GpuTextureRecord {
      const info = textureFormatInfo(format);
      const extent = { width, height }, origin = { x: 0, y: 0 };
      let usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
      // engine.ts makes targets only when the engine declared them, so their pipelines compiled at its creation.
      if (renderTarget) usage |= GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
      // copyExternalImageToTexture needs it of its destination.
      if (image) usage |= GPUTextureUsage.RENDER_ATTACHMENT;
      const texture = createTexture(device, mem, { size: extent, format: info.gpu, usage }, renderTarget);
      try {
        const view = texture.createView();
        const group = format === 'rgba8' ? device.createBindGroup({ layout: quads.textureLayout, entries: [{ binding: 0, resource: view }] }) : null;
        return { width, height, format, renderTarget, texture, view, group, extent, origin, target: { texture, origin },
          layout: { bytesPerRow: width * info.bytesPerTexel }, users: 0 };
      } catch (error) {
        releaseTexture(mem, texture);
        throw error;
      }
    }

    function writeTexture(
      record: GpuTextureRecord, data: Pixels2D, x: number, y: number, width: number, height: number, stride: number, offset: number,
    ): void {
      record.origin.x = x; record.origin.y = y;
      record.extent.width = width; record.extent.height = height;
      record.layout.bytesPerRow = stride; record.layout.offset = offset;
      queue.writeTexture(record.target, data as Pixels2D & ArrayBufferView<ArrayBuffer>, record.layout, record.extent);
    }

    const white = makeTexture(1, 1);
    writeTexture(white, new Uint8Array([255, 255, 255, 255]), 0, 0, 1, 1, 4, 0);

    const base: GpuBase2D = {
      gpu, options, cache, mem, format, quads, uniform, frameGroup, frame: { attachment, passDesc, viewDesc, commands },
      timers, timer,
      destroyed: () => new EngineError('2D engine was destroyed'),
      lost: () => new EngineError('2D engine lost its GPU device'),
    };
    let variants: GpuVariants2D | undefined, loading: Promise<GpuVariants2D> | undefined;
    // Colour maps bind with the variants that their scene's declaration loads; until then a sprite's map waits here.
    // Only a ready scene draws, and its ready waits for the variants, so every map it draws with is bound by then.
    const waitingMaps = new Map<ColorMapRecord<GpuTextureRecord>, { readonly source: GpuTextureRecord; readonly scope: GpuMemory }>();
    function checkActive(): void {
      if (mem.released) throw base.destroyed();
      if (gpu.lost) throw base.lost();
    }
    /** Loads the variants once; a load that failed is tried again by the next scene that needs them. */
    function loadVariants(): Promise<GpuVariants2D> {
      if (!loading) {
        loading = import('./variants-webgpu.ts').then(async module => {
          checkActive();
          const loaded = await module.createGpuVariants2D(base);
          checkActive();
          for (const [map, { source, scope }] of waitingMaps) {
            waitingMaps.delete(map);
            loaded.colorMaps.prepare(map, source, white.view, scope);
          }
          return variants = loaded;
        });
        loading.catch(() => { loading = undefined; });
      }
      return loading;
    }
    // What an engine declares compiles with it: targets, bloom and hooks need the variants now.
    if (options.renderTargets || options.bloom || options.spriteHookDefinitions?.size) await loadVariants();
    freeze(cache);
    const limit = device.limits.maxTextureDimension2D;

    return {
      backend: 'webgpu', mem, white, maxTextureSize: limit, maxCanvasSize: limit, maxBufferBytes: device.limits.maxBufferSize,
      lostWhat: 'GPU device',
      bloomMode: variants?.bloomMode ?? 'off',
      get bloomRadius() { return variants?.bloomRadius ?? 0; },
      get passCount() { return variants?.passCount ?? 1; },
      configureBloom(strength, radius) { variants?.configureBloom(strength, radius); },
      get lost() { return gpu.lost; },
      get gpuErrors() { return gpu.errorCount; },
      get lateCompiles() { return cache.lateCreations; },
      get software() { return gpu.caps.isFallbackAdapter; },
      get gpuPassMs() { return timer?.samples ? timer.spanMs : null; },
      get gpuSamples() { return timer?.samples ?? 0; },
      get gpuSampleFrame() { return timer?.sampleTag ?? 0; },
      makeTexture,
      // premultipliedAlpha false keeps the bitmap's straight alpha; the sRGB bytes are copied without conversion.
      uploadImage(bitmap) {
        const record = makeTexture(bitmap.width, bitmap.height, false, 'rgba8', true);
        try {
          queue.copyExternalImageToTexture({ source: bitmap }, { texture: record.texture, premultipliedAlpha: false }, record.extent);
        } catch (error) {
          releaseTexture(mem, record.texture);
          throw error;
        }
        return record;
      },
      writeTexture,
      releaseTexture(record) {
        variants?.releaseTexture(record);
        releaseTexture(mem, record.texture);
        if (record.readback) release(mem, record.readback);
      },
      createQuadBuffer(sceneMem, bytes) {
        return createBuffer(device, sceneMem, '2d instances', bytes, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
      },
      // Bind groups only: the variants these draw with compiled when their scene was created (prepareStyles).
      prepareColorMap(scope, source, map) {
        if (variants) variants.colorMaps.prepare(map, source, white.view, scope);
        else waitingMaps.set(map, { source, scope });
      },
      // A changed range or parameter goes into the uniform buffer the record is already bound with, in queue order; a
      // waiting map writes its words as it is bound.
      writeColorMap(map) { variants?.colorMaps.write(map); },
      releaseColorMap(scope, map) {
        if (variants) variants.colorMaps.release(map, scope);
        else waitingMaps.delete(map);
      },
      // A hook is declared at engine creation, which loaded the variants.
      hookBackend: variants,
      prepareStyles(styles) {
        if (variants) return variants.prepareStyles(styles);
        // The first scene that declares a variant loads them, and is ready once they are loaded and compiled.
        return loadVariants().then(loaded => loaded.prepareStyles(styles) ?? undefined);
      },
      draw(scene: DrawScene<GpuTextureRecord, GPUBuffer>, projection, upload, frame, target, pixelWorld) {
        if (variants) return variants.draw(scene, projection, upload, frame, target, pixelWorld);
        // Without variants a scene draws stock quads on the canvas: anything else was declared and loaded them.
        queue.writeBuffer(uniform, 0, projection as Float32Array<ArrayBuffer>);
        if (upload > 0) {
          const start = scene.firstUpload * QUAD_BYTES;
          queue.writeBuffer(scene.buffer, start, scene.upload.buffer, start, upload);
        }
        const encoder = device.createCommandEncoder();
        attachment.view = context.getCurrentTexture().createView(viewDesc);
        attachment.clearValue = scene.clear;
        const pass = encoder.beginRenderPass(passDesc);
        pass.setPipeline(quads.pipeline);
        pass.setBindGroup(0, frameGroup);
        pass.setVertexBuffer(0, scene.buffer);
        for (let i = 0; i < scene.batchCount; i++) {
          const start = scene.batchStart[i];
          const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
          pass.setBindGroup(1, scene.batchTexture[i]!.group!);
          pass.draw(6, end - start, 0, start);
        }
        pass.end();
        if (timer) {
          timer.frameTag = frame;
          timers!.resolveTimer(timer, encoder);
        }
        commands[0] = encoder.finish();
        queue.submit(commands);
        if (timer) timers!.afterSubmitTimer(timer);
        commands[0] = null!;
        attachment.view = null!;
        return 0;
      },
      // Render targets are declared at engine creation, which loaded the variants.
      readTexture(target, out) { return variants!.readTexture(target, out); },
      destroy() {
        if (timer) timer.released = true;
        releaseScope(mem);
        destroyGpu(gpu);
      },
    };
  } catch (error) {
    releaseScope(mem);
    throw error;
  }
}
