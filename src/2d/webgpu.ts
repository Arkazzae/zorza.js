// The WebGPU renderer of the 2D engine: instanced quads drawn into an sRGB view of the canvas, so blending
// happens in linear light, one draw per texture batch.

import { EngineError } from '../core/assert.ts';
import { destroyGpu, srgbCanvasView, withErrorScope, type Gpu } from '../gpu/gpu.ts';
import { beginLoad, bindGroupLayout, createPipelineCache, endLoad, freeze, pipelineLayout, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { createBuffer, createMemory, release, releaseScope, releaseTexture } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import { afterSubmitTimer, createGpuTimer, resolveTimer } from '../gpu/timestamps.ts';
import { blend2D, createQuadPipeline } from './quad.ts';
import { SHAPE_WGSL } from './shape-shaders.ts';
import { SHAPE_BYTES } from './shapes.ts';
import type { Renderer2D, RendererOptions2D } from './renderer.ts';
import type { DrawScene, Pixels2D, TextureRecord } from './scene.ts';

export interface GpuTextureRecord extends TextureRecord {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readback?: GPUBuffer;
  readonly group: GPUBindGroup;
  readonly target: GPUTexelCopyTextureInfo;
  readonly origin: GPUOrigin3DDict;
  readonly layout: GPUTexelCopyBufferLayout;
  readonly extent: GPUExtent3DDict;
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
    const { pipeline, targetPipeline, frameLayout, textureLayout, variant } = await withErrorScope(device, '2D pipeline', () => createQuadPipeline(cache, format));
    const timer = options.timestamps && gpu.caps.timestampQuery ? createGpuTimer(device, mem, true, 1) : null;
    if (timer) passDesc.timestampWrites = timer.writes[0];
    const uniform = createBuffer(device, mem, '2d camera', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const sampler = device.createSampler({ label: '2d nearest' });
    const frameGroup = device.createBindGroup({
      layout: frameLayout, entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: sampler }],
    });

    type PipelinePair = { canvas: GPURenderPipeline; target: GPURenderPipeline };
    const rgba: GPUTextureFormat = 'rgba8unorm-srgb';
    let styles: PipelinePair[] | undefined;
    let shape: ReturnType<typeof setupShapes> | undefined;
    function setupShapes() {
      const layout = bindGroupLayout(cache, '2d shape frame', [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: 32 } },
      ]);
      const pipeLayout = pipelineLayout(cache, '2d shape pipeline', [layout]);
      const module = shaderModule(cache, '2d shapes', SHAPE_WGSL);
      const camera = createBuffer(device, mem, '2d shape camera', 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const group = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: camera } }] });
      const values = new Float32Array(8);
      const pipelines: PipelinePair[] = [];
      function compile(output: GPUTextureFormat, mode: number): GPURenderPipeline {
        cache.pipelineCount++;
        return device.createRenderPipeline({
          label: `2d shapes ${output} blend ${mode}`, layout: pipeLayout,
          vertex: { module, entryPoint: 'vertex', buffers: [{
            arrayStride: SHAPE_BYTES, stepMode: 'instance',
            attributes: [
              { shaderLocation: 0, format: 'float32x4', offset: 0 },
              { shaderLocation: 1, format: 'float32x4', offset: 16 },
              { shaderLocation: 2, format: 'float32x4', offset: 32 },
            ],
          }] },
          fragment: { module, entryPoint: 'fragment', targets: [{ format: output, blend: blend2D(mode) }] },
        });
      }
      return { values, camera, group, pipelines, compile };
    }

    function makeTexture(width: number, height: number, renderTarget = false): GpuTextureRecord {
      const extent = { width, height }, origin = { x: 0, y: 0 };
      let usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
      if (renderTarget) usage |= GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
      const texture = createTexture(device, mem, { size: extent, format: 'rgba8unorm-srgb', usage }, renderTarget);
      try {
        const view = texture.createView();
        const group = device.createBindGroup({ layout: textureLayout, entries: [{ binding: 0, resource: view }] });
        return { width, height, renderTarget, texture, view, group, extent, origin, target: { texture, origin },
          layout: { bytesPerRow: width * 4 }, users: 0 };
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
    freeze(cache);
    const limit = device.limits.maxTextureDimension2D;

    return {
      backend: 'webgpu', mem, white, maxTextureSize: limit, maxCanvasSize: limit, maxBufferBytes: device.limits.maxBufferSize,
      lostWhat: 'GPU device',
      get lost() { return gpu.lost; },
      get gpuErrors() { return gpu.errorCount; },
      get lateCompiles() { return cache.lateCreations; },
      get software() { return gpu.caps.isFallbackAdapter; },
      get gpuPassMs() { return timer?.samples ? timer.spanMs : null; },
      get gpuSamples() { return timer?.samples ?? 0; },
      get gpuSampleFrame() { return timer?.sampleTag ?? 0; },
      makeTexture,
      writeTexture,
      releaseTexture(record) {
        releaseTexture(mem, record.texture);
        if (record.readback) release(mem, record.readback);
      },
      createQuadBuffer(sceneMem, bytes) {
        return createBuffer(device, sceneMem, '2d instances', bytes, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
      },
      prepareStyles(blendMask, emission, shapeBlendMask) {
        beginLoad(cache);
        try {
          if (emission || blendMask !== 1) {
            styles ??= [];
            for (let mode = 0; mode < 3; mode++) {
              if ((blendMask & (1 << mode)) === 0 || (mode === 0 && !emission)) continue;
              const key = mode + (emission ? 3 : 0);
              if (!styles[key]) {
                const canvas = variant(format, mode, emission);
                styles[key] = { canvas, target: format === rgba ? canvas : variant(rgba, mode, emission) };
              }
            }
          }
          if (shapeBlendMask) {
            const state = shape ??= setupShapes();
            for (let mode = 0; mode < 3; mode++) {
              if ((shapeBlendMask & (1 << mode)) !== 0 && !state.pipelines[mode]) {
                const canvas = state.compile(format, mode);
                state.pipelines[mode] = { canvas, target: format === rgba ? canvas : state.compile(rgba, mode) };
              }
            }
          }
          void shaderChecks(cache).catch((error: unknown) => gpu.onError?.(String(error)));
        } finally {
          endLoad(cache);
        }
      },
      draw(scene: DrawScene<GpuTextureRecord, GPUBuffer>, projection, upload, frame, target, pixelWorld = 1) {
        queue.writeBuffer(uniform, 0, projection as Float32Array<ArrayBuffer>);
        if (upload > 0) queue.writeBuffer(scene.buffer, 0, scene.upload.buffer, 0, upload);
        let extraUpload = 0;
        const shapes = scene.shapeStream;
        if (scene.uploadEmission && upload > 0) {
          const emissiveBytes = scene.visible * 4;
          queue.writeBuffer(scene.emissionBuffer!, 0, scene.uploadEmission.buffer, 0, emissiveBytes);
          extraUpload += emissiveBytes;
        }
        if (shapes) {
          shape!.values.set(projection);
          shape!.values[4] = pixelWorld;
          queue.writeBuffer(shape!.camera, 0, shape!.values);
          for (let i = 0; i < shapes.batches.length; i++) {
            const batch = shapes.batches[i];
            if (batch.count && batch.dirty) {
              const bytes = batch.count * SHAPE_BYTES;
              queue.writeBuffer(shapes.buffer, shapes.offsets[i], batch.records.buffer, 0, bytes);
              batch.uploaded();
              extraUpload += bytes;
            }
          }
        }
        const encoder = device.createCommandEncoder();
        attachment.view = target?.view ?? context.getCurrentTexture().createView(viewDesc);
        attachment.clearValue = scene.clear;
        if (timer) passDesc.timestampWrites = target ? undefined : timer.writes[0];
        const pass = encoder.beginRenderPass(passDesc);
        if (!shapes && !scene.batchBlend && !scene.emissionBuffer) {
          pass.setPipeline(target ? targetPipeline : pipeline);
          pass.setBindGroup(0, frameGroup);
          pass.setVertexBuffer(0, scene.buffer);
          for (let i = 0; i < scene.batchCount; i++) {
            const start = scene.batchStart[i];
            const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
            pass.setBindGroup(1, scene.batchTexture[i]!.group);
            pass.draw(6, end - start, 0, start);
          }
        } else {
          const base = target ? targetPipeline : pipeline;
          const emissive = scene.emissionBuffer;
          let current: GPURenderPipeline | undefined;
          for (let i = 0; i < scene.batchCount; i++) {
            const shapeIndex = (scene.batchShape?.[i] ?? 0) - 1;
            if (shapeIndex >= 0) {
              const batch = shapes!.batches[shapeIndex];
              if (!batch.count) continue;
              const pair = shape!.pipelines[batch.code], chosen = target ? pair.target : pair.canvas;
              if (current !== chosen) {
                pass.setPipeline(chosen);
                pass.setBindGroup(0, shape!.group);
                current = chosen;
              }
              pass.setVertexBuffer(0, shapes!.buffer, shapes!.offsets[shapeIndex]);
              pass.draw(6, batch.count);
            } else {
              const mode = scene.batchBlend?.[i] ?? 0;
              const pair = styles?.[mode + (emissive ? 3 : 0)];
              const chosen = pair ? (target ? pair.target : pair.canvas) : base;
              if (current !== chosen) {
                pass.setPipeline(chosen);
                pass.setBindGroup(0, frameGroup);
                pass.setVertexBuffer(0, scene.buffer);
                if (emissive) pass.setVertexBuffer(1, emissive);
                current = chosen;
              }
              const start = scene.batchStart[i];
              const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
              pass.setBindGroup(1, scene.batchTexture[i]!.group);
              pass.draw(6, end - start, 0, start);
            }
          }
        }
        pass.end();
        if (timer && !target) {
          timer.frameTag = frame;
          resolveTimer(timer, encoder);
        }
        commands[0] = encoder.finish();
        queue.submit(commands);
        if (timer && !target) afterSubmitTimer(timer);
        commands[0] = null!;
        attachment.view = null!;
        return extraUpload;
      },
      async readTexture(target, out) {
        const row = target.width * 4, pitch = Math.ceil(row / 256) * 256, height = target.height;
        const size = pitch * height;
        const buffer = target.readback ??= createBuffer(device, mem, '2d capture readback', size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: target.texture }, { buffer, bytesPerRow: pitch }, [target.width, height]);
        queue.submit([encoder.finish()]);
        try {
          await buffer.mapAsync(GPUMapMode.READ);
        } catch (error) {
          if (mem.released) throw new EngineError('2D engine was destroyed');
          // Device loss can abort the private buffer's mapping before device.lost is delivered.
          if (gpu.lost || (error instanceof DOMException && error.name === 'AbortError')) throw new EngineError('2D engine lost its GPU device');
          throw error;
        }
        try {
          if (mem.released) throw new EngineError('2D engine was destroyed');
          if (gpu.lost) throw new EngineError('2D engine lost its GPU device');
          const bytes = new Uint8Array(buffer.getMappedRange());
          if (row === pitch) out.set(bytes);
          else for (let y = 0; y < height; y++) out.set(bytes.subarray(y * pitch, y * pitch + row), y * row);
          return out;
        } finally {
          if (!mem.released && !gpu.lost) buffer.unmap();
        }
      },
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
