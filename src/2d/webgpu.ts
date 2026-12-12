// The WebGPU renderer of the 2D engine: instanced quads drawn into an sRGB view of the canvas, so blending
// happens in linear light, one draw per texture batch.

import { EngineError } from '../core/assert.ts';
import { destroyGpu, srgbCanvasView, withErrorScope, type Gpu } from '../gpu/gpu.ts';
import {
  beginLoad, bindGroupLayout, createPipelineCache, endLoad, freeze, pipelineLayout, renderPipeline, shaderChecks, shaderModule,
} from '../gpu/pipeline-cache.ts';
import { createBuffer, createMemory, release, releaseScope, releaseTexture } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { SpriteHookDef2D } from './sprite-hook-record.ts';
import { MAP_FLOAT, MAP_UINT } from './color-map.ts';
import { createGpuColorMaps } from './color-map-webgpu.ts';
import { textureFormatInfo, type TextureFormat2D } from './texture-formats.ts';
import { blend2D, createQuadPipeline, type MapSample2D } from './quad.ts';
import { SHAPE_WGSL } from './shape-webgpu-shaders.ts';
import { SHAPE_BYTES } from './shapes.ts';
import type { Renderer2D, RendererOptions2D } from './renderer.ts';
import type { DrawScene, Pixels2D, TextureRecord } from './scene.ts';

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
    const colorMaps = createGpuColorMaps<GpuTextureRecord>(cache);
    const { pipeline, frameLayout, textureLayout, variant } =
      await withErrorScope(device, '2D pipeline', () => createQuadPipeline(cache, format, colorMaps));
    const bloomModule = options.bloom ? await import('./bloom-webgpu.ts') : null;
    const bloom = bloomModule ? await withErrorScope(device, '2D bloom pipelines', () =>
      bloomModule.makeBloomGpu2D(cache, mem, format, options.bloom!)) : null;
    const bloomFormat = bloomModule?.BLOOM_FORMAT_2D;
    let passCount = 0;
    // Only an engine that samples GPU time loads the timer.
    const timers = options.timestamps && gpu.caps.timestampQuery ? await import('../gpu/timestamps.ts') : null;
    const timer = timers ? timers.createGpuTimer(device, mem, true, 1) : null;
    const timing = timer?.writes[0];
    if (timing) passDesc.timestampWrites = timing;
    const beginBloomTiming = bloom && timing ? {
      querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex,
    } : undefined;
    const endBloomTiming = bloom && timing ? {
      querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex,
    } : undefined;
    const uniform = createBuffer(device, mem, '2d camera', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const sampler = device.createSampler({ label: '2d nearest' });
    const frameGroup = device.createBindGroup({
      layout: frameLayout, entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: sampler }],
    });

    type PipelinePair = { canvas: GPURenderPipeline; target: GPURenderPipeline | null; bloom: GPURenderPipeline | null };
    const rgba: GPUTextureFormat = 'rgba8unorm-srgb';
    const targets = options.renderTargets === true;
    // Variants still compiling, by the slot they fill: a scene that needs one an earlier scene started waits on it.
    const compiling = new Map<string, Promise<void>>();
    /**
     * Compiles one variant for each output the engine declared, off the main thread: the canvas, rgba8 targets (the
     * canvas pipeline itself on an rgba8 canvas) and the bloom scene. `store` receives them together. Engine and scene
     * creation call it; nothing compiles while drawing, so a slot is filled before any scene that needs it draws.
     */
    function compile(
      key: string, make: (output: GPUTextureFormat) => Promise<GPURenderPipeline>, store: (pair: PipelinePair) => void,
      waits: Promise<void>[],
    ): void {
      let started = compiling.get(key);
      if (!started) {
        const canvas = make(format);
        const target = !targets ? null : format === rgba ? canvas : make(rgba);
        const glow = bloomFormat ? make(bloomFormat) : null;
        started = Promise.all([canvas, target, glow])
          .then(([c, t, b]) => store({ canvas: c, target: t, bloom: b }))
          .finally(() => compiling.delete(key));
        // Its waiters see a failure; this keeps one that a throwing scene start never awaited from going unhandled.
        started.catch(() => {});
        compiling.set(key, started);
      }
      waits.push(started);
    }
    let basePipelines: PipelinePair = { canvas: pipeline, target: format === rgba ? pipeline : null, bloom: null };
    // Plain quads by blend code, plus 3 with emission; slot 0 is basePipelines.
    const styles: PipelinePair[] = [];
    const mapStyles: Record<MapSample2D, PipelinePair[]> = { float: [], uint: [] };
    const hookDefs = options.spriteHookDefinitions;
    const hooks = hookDefs?.size ? (await import('./sprite-hook-webgpu.ts')).createGpuSpriteHooks<GpuTextureRecord>(cache) : undefined;
    const hookStyles = new Map<SpriteHookDef2D, PipelinePair[]>();
    function compileQuads(blends: number, emission: boolean, kind: 'plain' | MapSample2D, waits: Promise<void>[]): void {
      const slots = kind === 'plain' ? styles : mapStyles[kind];
      for (let mode = 0; mode < 3; mode++) {
        const index = mode + (emission ? 3 : 0);
        if ((blends & (1 << mode)) === 0 || slots[index] || (kind === 'plain' && index === 0)) continue;
        const map = kind === 'plain' ? undefined : kind;
        compile(`${kind} ${index}`, output => variant(output, mode, emission, map), pair => { slots[index] = pair; }, waits);
      }
    }
    function compileHook(definition: SpriteHookDef2D, blends: number, emission: boolean, waits: Promise<void>[]): void {
      const descriptor = { definition, layout: hooks!.layout(definition) };
      let slots = hookStyles.get(definition);
      if (!slots) hookStyles.set(definition, slots = []);
      for (let mode = 0; mode < 3; mode++) {
        const index = mode + (emission ? 3 : 0);
        if ((blends & (1 << mode)) === 0 || slots[index]) continue;
        compile(`hook ${definition.name} ${index}`, output => variant(output, mode, emission, undefined, descriptor),
          pair => { slots[index] = pair; }, waits);
      }
    }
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
      function make(output: GPUTextureFormat, mode: number): Promise<GPURenderPipeline> {
        return renderPipeline(cache, `2d shapes ${output} blend ${mode}`, {
          layout: pipeLayout,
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
      return { values, camera, group, pipelines, make };
    }

    function makeTexture(width: number, height: number, renderTarget = false, format: TextureFormat2D = 'rgba8'): GpuTextureRecord {
      const info = textureFormatInfo(format);
      const extent = { width, height }, origin = { x: 0, y: 0 };
      let usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
      // engine.ts makes targets only when the engine declared them, so their pipelines compiled at its creation.
      if (renderTarget) usage |= GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
      const texture = createTexture(device, mem, { size: extent, format: info.gpu, usage }, renderTarget);
      try {
        const view = texture.createView();
        const group = format === 'rgba8' ? device.createBindGroup({ layout: textureLayout, entries: [{ binding: 0, resource: view }] }) : null;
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
    // The stock quads' twins for targets and bloom, and each hook's stock variant. An engine that declares none of
    // them compiles nothing more than 0.6.0 did.
    if ((targets && format !== rgba) || bloom || hookDefs?.size) {
      await withErrorScope(device, '2D variants', async () => {
        const waits: Promise<void>[] = [];
        compile('plain 0', output => output === format ? Promise.resolve(pipeline) : variant(output, 0, false),
          pair => { basePipelines = pair; }, waits);
        if (hooks && hookDefs) for (const definition of hookDefs.values()) compileHook(definition, 1, false, waits);
        await Promise.all([...waits, shaderChecks(cache)]);
      });
    }
    freeze(cache);
    const limit = device.limits.maxTextureDimension2D;

    return {
      backend: 'webgpu', mem, white, maxTextureSize: limit, maxCanvasSize: limit, maxBufferBytes: device.limits.maxBufferSize,
      lostWhat: 'GPU device',
      bloomMode: bloom ? 'hdr' : 'off',
      get bloomRadius() { return bloom?.radius ?? 0; },
      get passCount() { return passCount; },
      configureBloom(strength, radius) { bloom?.configure(strength, radius); },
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
        bloom?.remove(record);
        releaseTexture(mem, record.texture);
        if (record.readback) release(mem, record.readback);
      },
      createQuadBuffer(sceneMem, bytes) {
        return createBuffer(device, sceneMem, '2d instances', bytes, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
      },
      // Bind groups only: the variants these draw with compiled when their scene was created (prepareStyles).
      prepareColorMap(scope, source, map) { colorMaps.prepare(map, source, white.view, scope); },
      // A changed range or parameter goes into the uniform buffer the record is already bound with, in queue order.
      writeColorMap(map) { colorMaps.write(map); },
      releaseColorMap(scope, map) { colorMaps.release(map, scope); },
      prepareSpriteHook(scope, hook) { hooks!.prepare(scope, hook); },
      writeSpriteHook(hook) { hooks!.write(hook); },
      releaseSpriteHook(scope, hook) { hooks!.release(scope, hook); },
      prepareStyles({ blends, emission, shapeBlends, maps }) {
        const waits: Promise<void>[] = [];
        beginLoad(cache);
        try {
          compileQuads(blends, emission, 'plain', waits);
          if (maps & MAP_FLOAT) compileQuads(blends, emission, 'float', waits);
          if (maps & MAP_UINT) compileQuads(blends, emission, 'uint', waits);
          if (hooks && hookDefs) for (const definition of hookDefs.values()) compileHook(definition, blends, emission, waits);
          if (shapeBlends) {
            const state = shape ??= setupShapes();
            for (let mode = 0; mode < 3; mode++) {
              if ((shapeBlends & (1 << mode)) !== 0 && !state.pipelines[mode]) {
                compile(`shape ${mode}`, output => state.make(output, mode), pair => { state.pipelines[mode] = pair; }, waits);
              }
            }
          }
        } finally {
          endLoad(cache);
        }
        return waits.length ? Promise.all([...waits, shaderChecks(cache)]).then(() => undefined) : null;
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
        const glowFrame = bloom?.enabled ? bloom.frame(target?.width ?? gpu.canvas.width, target?.height ?? gpu.canvas.height, target) : null;
        const outputView = target?.view ?? context.getCurrentTexture().createView(viewDesc);
        const encoder = device.createCommandEncoder();
        attachment.view = glowFrame?.scene ?? outputView;
        attachment.clearValue = scene.clear;
        if (timing) passDesc.timestampWrites = target ? undefined : glowFrame ? beginBloomTiming : timing;
        const pass = encoder.beginRenderPass(passDesc);
        const base = glowFrame ? basePipelines.bloom! : target ? basePipelines.target! : basePipelines.canvas;
        if (!shapes && !scene.batchBlend && !scene.emissionBuffer && !scene.batchEffect) {
          pass.setPipeline(base);
          pass.setBindGroup(0, frameGroup);
          pass.setVertexBuffer(0, scene.buffer);
          for (let i = 0; i < scene.batchCount; i++) {
            const start = scene.batchStart[i];
            const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
            pass.setBindGroup(1, scene.batchTexture[i]!.group!);
            pass.draw(6, end - start, 0, start);
          }
        } else {
          const emissive = scene.emissionBuffer;
          let current: GPURenderPipeline | undefined;
          for (let i = 0; i < scene.batchCount; i++) {
            const shapeIndex = (scene.batchShape?.[i] ?? 0) - 1;
            if (shapeIndex >= 0) {
              const batch = shapes!.batches[shapeIndex];
              if (!batch.count) continue;
              const pair = shape!.pipelines[batch.code], chosen = glowFrame ? pair.bloom! : target ? pair.target! : pair.canvas;
              if (current !== chosen) {
                pass.setPipeline(chosen);
                pass.setBindGroup(0, shape!.group);
                current = chosen;
              }
              pass.setVertexBuffer(0, shapes!.buffer, shapes!.offsets[shapeIndex]);
              pass.draw(6, batch.count);
            } else {
              const mode = scene.batchBlend?.[i] ?? 0;
              const texture = scene.batchTexture[i]!, effect = scene.batchEffect?.[i];
              const index = mode + (emissive ? 3 : 0);
              const pair = effect?.kind === 'hook' ? hookStyles.get(effect.definition)![index]
                : effect?.kind === 'map' ? mapStyles[texture.format === 'r16uint' ? 'uint' : 'float'][index] : styles[index];
              const chosen = pair ? (glowFrame ? pair.bloom! : target ? pair.target! : pair.canvas) : base;
              if (current !== chosen) {
                pass.setPipeline(chosen);
                pass.setBindGroup(0, frameGroup);
                pass.setVertexBuffer(0, scene.buffer);
                if (emissive) pass.setVertexBuffer(1, emissive);
                current = chosen;
              }
              const start = scene.batchStart[i];
              const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
              pass.setBindGroup(1, effect?.kind === 'hook' ? hooks!.group(effect)
                : effect?.kind === 'map' ? colorMaps.group(effect) : texture.group!);
              pass.draw(6, end - start, 0, start);
            }
          }
        }
        pass.end();
        passCount = 1 + (glowFrame ? bloom!.encode(glowFrame, encoder, outputView, !!target, target ? undefined : endBloomTiming) : 0);
        if (timer && !target) {
          timer.frameTag = frame;
          timers!.resolveTimer(timer, encoder);
        }
        commands[0] = encoder.finish();
        queue.submit(commands);
        if (timer && !target) timers!.afterSubmitTimer(timer);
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
