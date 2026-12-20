// The variants of the WebGPU 2D renderer (webgpu.ts): every pipeline beyond the stock alpha quads on the canvas, and
// the draw that chooses between them. Render targets, bloom and sprite hooks are declared at engine creation, which
// loads this module; a scene's blend modes, emission, shape batches and colour maps load it with the first scene that
// declares one, before that scene is ready. A page that declares none of them never fetches it.

import { withErrorScope } from '../gpu/gpu.ts';
import { beginLoad, bindGroupLayout, createPipelineCache, endLoad, freeze, pipelineLayout, renderPipeline, shaderChecks, shaderModule } from '../gpu/pipeline-cache.ts';
import { releaseTexture } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { createGpuColorMaps } from './color-map-webgpu.ts';
import { colorMapWgsl } from './color-map-webgpu-shaders.ts';
import { MAP_FLOAT, MAP_UINT } from './color-map.ts';
import { quadAlpha, quadDescriptor } from './quad.ts';
import { quadShader, type QuadRead2D } from './quad-webgpu-variants.ts';
import { QUAD_WGSL } from './quad-webgpu-shaders.ts';
import { SHAPE_WGSL } from './shape-webgpu-shaders.ts';
import { SHAPE_BYTES } from './shapes.ts';
import { spriteHookArguments, type SpriteHookDef2D, type SpriteHookRecord } from './sprite-hook-record.ts';
import type { SceneStyles2D } from './renderer.ts';
import { QUAD_BYTES, type DrawScene } from './scene.ts';
import { fullLayer } from './target-layer.ts';
import type { GpuBase2D, GpuTextureRecord } from './webgpu.ts';
import type { GpuFeatures2D } from './features-webgpu.ts';

interface QuadKind2D {
  readonly key: string;
  readonly label: string;
  layout(): GPUBindGroupLayout;
}

const emissionBuffer: GPUVertexBufferLayout = { arrayStride: 4, stepMode: 'instance', attributes: [
  { shaderLocation: 4, format: 'float32', offset: 0 },
] };

function blend2D(mode: number): GPUBlendState {
  const color: GPUBlendComponent = mode === 1 ? { srcFactor: 'one', dstFactor: 'one' }
    : mode === 2 ? { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha' } : quadAlpha;
  return { color, alpha: quadAlpha };
}

type MapSample2D = 'float' | 'uint';
type PipelinePair = import('./features-webgpu.ts').PipelinePair2D;

/** A colour map's read: the palette lookup of the data texel under the item. */
function mapRead(integer: boolean): QuadRead2D {
  return {
    source: colorMapWgsl(integer), color: 'let sample = samplePalette(in.uv);\n  let color = sample.color * in.tint;', sampler: true,
    glow: ' * sample.emission',
  };
}

/** A sprite hook's read: its `sprite` function, given the item's inputs and its packed parameters. */
function hookRead(definition: SpriteHookDef2D, emission: boolean): QuadRead2D {
  return {
    source: definition.wgsl, sampler: false, glow: '',
    color: `let color = sprite(${spriteHookArguments(definition, 'in.uv', 'in.tint', emission ? 'in.emission' : '0.0')}) * in.tint;`,
  };
}

export type GpuVariants2D = Awaited<ReturnType<typeof createGpuVariants2D>>;

/**
 * Compiles, at engine creation, the stock quads' twins for render targets and bloom and each declared hook's stock
 * variant; a scene's own variants compile in prepareStyles. Nothing compiles while drawing.
 */
export async function createGpuVariants2D(base: GpuBase2D) {
  const { gpu, options, mem, format, uniform, frameGroup, frame, timers, timer } = base;
  // The stock pipeline needs no lookup. Its shader can be shared by the blend and target variants.
  const cache = createPipelineCache(gpu.device);
  cache.shaderModules.set('2d plain quads', base.quads.module);
  const colorMaps = createGpuColorMaps<GpuTextureRecord>(cache);
  const { pipeline, layout: stockLayout, frameLayout } = base.quads;
  const layouts: Partial<Record<string, GPUPipelineLayout>> = { plain: stockLayout };
  function variant(output: GPUTextureFormat, mode: number, emission: boolean, source: string, kind?: QuadKind2D) {
    const key = kind?.key ?? 'plain';
    const module = shaderModule(cache, `2d ${key}${emission ? ' emissive' : ''} quads`, source);
    const layout = layouts[key] ??= pipelineLayout(cache, `2d ${key} pipeline`, [frameLayout, kind!.layout()]);
    const label = `2d quads ${output} blend ${mode}${emission ? ' emissive' : ''}${kind?.label ?? ''}`;
    return renderPipeline(cache, label, quadDescriptor(module, layout, output, blend2D(mode), emission ? emissionBuffer : undefined));
  }
  const { device, context } = gpu, queue = device.queue;
  const { attachment, passDesc, viewDesc, commands } = frame;
  const bloomModule = options.bloom ? await import('./bloom-webgpu.ts') : null;
  const bloom = bloomModule ? await withErrorScope(device, '2D bloom pipelines', () =>
    bloomModule.makeBloomGpu2D(cache, mem, format, options.bloom!)) : null;
  const bloomFormat = bloomModule?.BLOOM_FORMAT_2D;
  // An ordinary canvas draw can precede this module's first draw.
  let passCount = 1;
  const timing = timer?.writes[0];
  const beginBloomTiming = (bloom || options.transparent) && timing ? {
    querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex,
  } : undefined;
  const endBloomTiming = (bloom || options.transparent) && timing ? {
    querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex,
  } : undefined;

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
  const mapKinds: Record<MapSample2D, QuadKind2D> = {
    float: { key: 'float', label: ' float colour map', layout: () => colorMaps.floatLayout },
    uint: { key: 'uint', label: ' uint colour map', layout: () => colorMaps.uintLayout },
  };
  const hookDefs = options.spriteHookDefinitions;
  const hooks = hookDefs?.size ? (await import('./sprite-hook-webgpu.ts')).createGpuSpriteHooks<GpuTextureRecord>(cache) : undefined;
  const hookStyles = new Map<SpriteHookDef2D, PipelinePair[]>();
  function compileQuads(blends: number, emission: boolean, kind: 'plain' | MapSample2D, waits: Promise<void>[]): void {
    const slots = kind === 'plain' ? styles : mapStyles[kind];
    for (let mode = 0; mode < 3; mode++) {
      const index = mode + (emission ? 3 : 0);
      if ((blends & (1 << mode)) === 0 || slots[index] || (kind === 'plain' && index === 0)) continue;
      const map = kind === 'plain' ? undefined : mapKinds[kind];
      compile(`${kind} ${index}`, output => variant(output, mode, emission, quadShader(emission, map && mapRead(kind === 'uint')), map), pair => { slots[index] = pair; }, waits);
    }
  }
  function compileHook(definition: SpriteHookDef2D, blends: number, emission: boolean, waits: Promise<void>[]): void {
    const kind: QuadKind2D = {
      key: `hook ${definition.name}`, label: ` hook ${definition.name}`,
      layout: () => hooks!.layout(definition),
    };
    let slots = hookStyles.get(definition);
    if (!slots) hookStyles.set(definition, slots = []);
    for (let mode = 0; mode < 3; mode++) {
      const index = mode + (emission ? 3 : 0);
      if ((blends & (1 << mode)) === 0 || slots[index]) continue;
      compile(`hook ${definition.name} ${index}`, output => variant(output, mode, emission, quadShader(emission, hookRead(definition, emission)), kind),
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

  // A scene's features (scene-features.ts) load with the first scene that declares one.
  let features: GpuFeatures2D | undefined, loadingFeatures: Promise<GpuFeatures2D> | undefined;
  function loadFeatures(): Promise<GpuFeatures2D> {
    if (!loadingFeatures) {
      loadingFeatures = import('./features-webgpu.ts').then(module => {
        if (mem.released) throw base.destroyed();
        if (gpu.lost) throw base.lost();
        return features = module.createGpuFeatures2D({ base, cache, compile, blend: blend2D, emissionBuffer });
      });
      loadingFeatures.catch(() => { loadingFeatures = undefined; });
    }
    return loadingFeatures;
  }

  function prepareStyles(styles: SceneStyles2D): Promise<void> | null {
    const { blends, emission, shapeBlends, maps } = styles;
    if (styles.features && !features) return loadFeatures().then(() => prepareStyles(styles) ?? undefined);
    const waits: Promise<void>[] = [];
    beginLoad(cache);
    try {
      compileQuads(blends, emission, 'plain', waits);
      if (maps & MAP_FLOAT) compileQuads(blends, emission, 'float', waits);
      if (maps & MAP_UINT) compileQuads(blends, emission, 'uint', waits);
      if (hooks && hookDefs) for (const definition of hookDefs.values()) compileHook(definition, blends, emission, waits);
      if (shapeBlends & 7) {
        const state = shape ??= setupShapes();
        for (let mode = 0; mode < 3; mode++) {
          if ((shapeBlends & (1 << mode)) !== 0 && !state.pipelines[mode]) {
            compile(`shape ${mode}`, output => state.make(output, mode), pair => { state.pipelines[mode] = pair; }, waits);
          }
        }
      }
      if (styles.features) features!.prepare(blends, emission, waits);
    } finally {
      endLoad(cache);
    }
    return waits.length ? Promise.all([...waits, shaderChecks(cache)]).then(() => undefined) : null;
  }

  // The stock quads' twins for targets and bloom, and each hook's stock variant. An engine that declares none of
  // them compiles nothing more than 0.6.0 did.
  if ((targets && format !== rgba) || bloom || hookDefs?.size) {
    await withErrorScope(device, '2D variants', async () => {
      const waits: Promise<void>[] = [];
      compile('plain 0', output => output === format ? Promise.resolve(pipeline) : variant(output, 0, false, QUAD_WGSL),
        pair => { basePipelines = pair; }, waits);
      if (hooks && hookDefs) for (const definition of hookDefs.values()) compileHook(definition, 1, false, waits);
      await Promise.all([...waits, shaderChecks(cache)]);
    });
  }

  let layerPipeline: GPURenderPipeline;
  let canvasScratch: GpuTextureRecord | undefined;
  let present: Awaited<ReturnType<typeof import('./target-layer-webgpu.ts').prepare>> | undefined;
  let presentLayer: typeof present;
  const makeTexture = base.makeTexture;
  if (options.transparent) {
    const { prepare, layerShader } = await import('./target-layer-webgpu.ts');
    layerPipeline = await withErrorScope(device, '2D layer quads', async () => {
      const module = shaderModule(cache, '2d layer quads', layerShader);
      const descriptor = quadDescriptor(module, stockLayout, rgba, blend2D(0));
      const [result] = await Promise.all([renderPipeline(cache, '2d layer quads', descriptor), shaderChecks(cache)]);
      return result;
    });
    const resolve = await prepare(base);
    options.resolveLayer = (scratch, target, encoder) => resolve(scratch as GpuTextureRecord, (target as GpuTextureRecord).view, encoder!);
    present = await prepare(base, true);
    presentLayer = await prepare(base, true, true);
  }
  freeze(cache);
  function submit(encoder: GPUCommandEncoder, frameNumber: number, target?: GpuTextureRecord): void {
    if (timer && !target) {
      timer.frameTag = frameNumber;
      timers!.resolveTimer(timer, encoder);
    }
    try {
      commands[0] = encoder.finish();
      queue.submit(commands);
      // Recording the resolve did not modify the texture. Only a submitted frame supersedes CPU writes.
      if (target?.layer) target.layer.useScratch(target, !!options.transparent);
      if (timer && !target) timers!.afterSubmitTimer(timer);
    } finally {
      commands[0] = null!;
      attachment.view = null!;
    }
  }
  return {
    get lateCompiles() { return cache.lateCreations; },
    /** The colour maps' bind groups (color-map-webgpu.ts). */
    colorMaps,
    bloomMode: bloom ? 'hdr' as const : 'off' as const,
    get bloomRadius() { return bloom?.radius ?? 0; },
    get passCount() { return passCount; },
    configureBloom(strength: number, radius: number): void { bloom?.configure(strength, radius); },
    releaseTexture(record: GpuTextureRecord): void { record.layer?.release(); bloom?.remove(record); },
    prepareSpriteHook(scope: GpuBase2D['mem'], hook: SpriteHookRecord<GpuTextureRecord>): void { hooks!.prepare(scope, hook); },
    writeSpriteHook(hook: SpriteHookRecord<GpuTextureRecord>): void { hooks!.write(hook); },
    releaseSpriteHook(scope: GpuBase2D['mem'], hook: SpriteHookRecord<GpuTextureRecord>): void { hooks!.release(scope, hook); },
    prepareStyles,
    draw(
      scene: DrawScene<GpuTextureRecord, GPUBuffer>, projection: Float32Array, upload: number, frameNumber: number,
      target?: GpuTextureRecord, pixelWorld = 1,
    ): number {
      const layer = target?.layer;
      const reuse = layer?.motion?.take();
      let extraUpload = 0;
      const shapes = scene.shapeStream, batching = scene.features;
      try {
        queue.writeBuffer(uniform, 0, projection as Float32Array<ArrayBuffer>);
        if (upload > 0) {
          const start = scene.firstUpload * QUAD_BYTES;
          queue.writeBuffer(scene.buffer, start, scene.upload.buffer, start, upload);
          if (batching) extraUpload += features!.upload(scene);
          if (scene.uploadEmission) {
            const offset = scene.firstUpload * 4, bytes = scene.uploadCount * 4;
            queue.writeBuffer(scene.emissionBuffer!, offset, scene.uploadEmission.buffer, offset, bytes);
            extraUpload += bytes;
          }
        }
      } catch (error) {
        // The CPU shadow already includes the edit. A synchronous exception can
        // leave quads, texture slots and emission at different revisions.
        if (batching && upload) {
          batching.retryUpload = true;
          batching.reuseSlots = false;
          scene.touch();
        }
        throw error;
      }
      if (reuse) {
        const encoder = device.createCommandEncoder();
        layer!.resolve(layer!.scratch, target!, encoder);
        passCount = 1;
        submit(encoder, frameNumber, target);
        return extraUpload;
      }
      if (shapes && (shapes.blends & 7)) {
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
      const glowFrame = !layer && bloom?.enabled ? bloom.frame(target?.width ?? gpu.canvas.width, target?.height ?? gpu.canvas.height, target) : null;
      const screen = !target && present;
      const direct = screen && fullLayer(scene, projection, gpu.canvas.width, gpu.canvas.height);
      if (direct) {
        const encoder = device.createCommandEncoder();
        presentLayer!(direct, context.getCurrentTexture().createView(), encoder, timing);
        passCount = 1;
        submit(encoder, frameNumber);
        return extraUpload;
      }
      if (screen && (canvasScratch?.width !== gpu.canvas.width || canvasScratch.height !== gpu.canvas.height)) {
        const next = makeTexture(gpu.canvas.width, gpu.canvas.height, true);
        if (canvasScratch) releaseTexture(mem, canvasScratch.texture);
        canvasScratch = next;
      }
      const outputView = target?.view ?? context.getCurrentTexture().createView(screen ? undefined : viewDesc);
      const encoder = device.createCommandEncoder();
      attachment.view = glowFrame?.scene ?? (layer?.scratch as GpuTextureRecord | undefined)?.view ?? (screen ? canvasScratch!.view : outputView);
      attachment.clearValue = scene.clear;
      if (timing) passDesc.timestampWrites = target ? undefined : glowFrame || screen ? beginBloomTiming : timing;
      const pass = encoder.beginRenderPass(passDesc);
      const base = glowFrame ? basePipelines.bloom! : target || screen ? basePipelines.target! : basePipelines.canvas;
      if (!shapes && !scene.batchBlend && !scene.emissionBuffer && !scene.batchEffect && !batching) {
        let current: GPURenderPipeline | undefined;
        pass.setBindGroup(0, frameGroup);
        pass.setVertexBuffer(0, scene.buffer);
        for (let i = 0; i < scene.batchCount; i++) {
          const start = scene.batchStart[i];
          const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
          const texture = scene.batchTexture[i]!;
          const scratch = !texture.linear && texture.layer?.source as GpuTextureRecord | undefined;
          const selected = scratch ? layerPipeline : base;
          if (current !== selected) pass.setPipeline(current = selected);
          pass.setBindGroup(1, (scratch || texture).group!);
          pass.draw(4, end - start, 0, start);
        }
      } else {
        const emissive = scene.emissionBuffer;
        let current: GPURenderPipeline | undefined;
        for (let i = 0; i < scene.batchCount; i++) {
          const shapeIndex = (scene.batchShape?.[i] ?? 0) - 1;
          if (shapeIndex >= 0) {
            const batch = shapes!.batches[shapeIndex];
            if (!batch.count) continue;
            if (batch.triangles) {
              extraUpload += batch.triangles.draw(projection, 1, pass, !!target || !!screen, !!glowFrame);
              current = undefined;
              continue;
            }
            const pair = shape!.pipelines[batch.code], chosen = glowFrame ? pair.bloom! : target || screen ? pair.target! : pair.canvas;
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
            // A batch that binds several textures reads them by slot; one of a single texture draws as in a stock scene.
            const several = batching !== null && batching.slotCounts[i] > 1;
            const pair = several ? features!.batched[index] : effect?.kind === 'hook' ? hookStyles.get(effect.definition)![index]
              : effect?.kind === 'map' ? mapStyles[texture.format === 'r16uint' ? 'uint' : 'float'][index] : styles[index];
            const scratch = !mode && !emissive && !shapes && !several && !effect && !texture.linear && texture.layer?.source as GpuTextureRecord | undefined;
            const chosen = scratch ? layerPipeline : pair ? (glowFrame ? pair.bloom! : target || screen ? pair.target! : pair.canvas) : base;
            if (current !== chosen) {
              pass.setPipeline(chosen);
              pass.setBindGroup(0, frameGroup);
              pass.setVertexBuffer(0, scene.buffer);
              if (emissive) pass.setVertexBuffer(1, emissive);
              if (several) pass.setVertexBuffer(emissive ? 2 : 1, batching.itemBuffer);
              current = chosen;
            }
            const start = scene.batchStart[i];
            const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
            pass.setBindGroup(1, several ? features!.group(scene, i) : effect?.kind === 'hook' ? hooks!.group(effect)
              : effect?.kind === 'map' ? colorMaps.group(effect) : (scratch || texture).group!);
            pass.draw(4, end - start, 0, start);
          }
        }
      }
      pass.end();
      passCount = 1 + (glowFrame ? bloom!.encode(glowFrame, encoder, outputView, !!target, target ? undefined : endBloomTiming) : 0);
      if (screen) {
        screen(canvasScratch!, outputView, encoder, endBloomTiming);
        passCount++;
      }
      if (layer && target) {
        layer.resolve(layer.scratch, target, encoder);
        passCount += 1 + (layer.extraPasses ?? 0);
      }
      submit(encoder, frameNumber, target);
      return extraUpload;
    },
    async readTexture(target: GpuTextureRecord, out: Uint8Array): Promise<Uint8Array> {
      const row = target.width * 4, pitch = Math.ceil(row / 256) * 256, height = target.height;
      const size = pitch * height;
      const buffer = target.readback ??= createBuffer(device, mem, '2d capture readback', size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: target.texture }, { buffer, bytesPerRow: pitch }, [target.width, height]);
      queue.submit([encoder.finish()]);
      try {
        await buffer.mapAsync(GPUMapMode.READ);
      } catch (error) {
        if (mem.released) throw base.destroyed();
        // Device loss can abort the private buffer's mapping before device.lost is delivered.
        if (gpu.lost || (error instanceof DOMException && error.name === 'AbortError')) throw base.lost();
        throw error;
      }
      try {
        if (mem.released) throw base.destroyed();
        if (gpu.lost) throw base.lost();
        const bytes = new Uint8Array(buffer.getMappedRange());
        if (row === pitch) out.set(bytes);
        else for (let y = 0; y < height; y++) out.set(bytes.subarray(y * pitch, y * pitch + row), y * row);
        return out;
      } finally {
        if (!mem.released && !gpu.lost) buffer.unmap();
      }
    },
  };
}
