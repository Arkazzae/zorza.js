// Marks the pixels of reactive surfaces for zorzajs/upscale: materials that show a view target, and those declared
// `reactive` (MaterialDesc). Their picture changes where they stand, which motion does not say. After the velocity
// passes their draws are made once more, writing 1 into the velocity target's free channel (w) and nothing else; the
// upscaler's accumulate pass then weighs its history there by how much the picture changed. The draws are those of the
// movers' pass (taa-frame.ts), with its shader edited: only vertices of a marked material are rasterized. Surfaces that
// write no depth (blended, additive, glass, particles) are not marked, nor are a vertex hook's and a material
// shader's. There is no discard: the mark of an alpha-masked surface also lands on what shows through its holes, which
// only makes the upscaler compare brightness there. Materials from index MARKS on are not marked.

import velocityDrawWgsl from '../../shaders/taa-velocity-draw.wgsl.ts';
import { editText } from '../../shaders/edit-text.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { bindVertices } from './draw-list-webgpu.ts';
import { vertexWindow } from './instance-layout.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from './draw-list.ts';
import { DEPTH_FORMAT, ensureMorphLayouts } from './forward-pipelines.ts';
import { CUSTOM_VARIANT_FIRST, variantHook, variantWord, variantWord2 } from './forward-variants.ts';
import { isShaderDef } from './hook-core.ts';
import { FEATURE_STRETCH, optional } from './materials.ts';
import type { RenderScene } from './renderer.ts';
import type { TaaFrame } from './taa-frame.ts';
import { vertexBufferLayout } from './vertex-layout.ts';

/** Materials the mark knows by index: a bit each. */
const MARKS = 8192;
/** A draw's pipeline, as the movers number it: bit 0 skinned, bit 1 stretched, bit 2 morph targets. */
const SKINNED = 1, STRETCH = 2, MORPH = 4;

export function reactiveWgsl(text: string): string {
  return editText(text, [
    ['@group(3) @binding(0) var<storage, read> prev: array<vec4f>;',
      `@group(3) @binding(0) var<storage, read> prev: array<vec4f>;\n@group(0) @binding(1) var<uniform> marks: array<vec4u, ${MARKS / 128}>;`, 1],
    ['velView.jittered * world, moving || none);',
      `velView.jittered * world, f.inst.material < ${MARKS}u && ((marks[f.inst.material >> 7u][(f.inst.material >> 5u) & 3u] >> (f.inst.material & 31u)) & 1u) != 0u);`, 1],
    [/@fragment\nfn fs_velocity[\s\S]*$/g, '@fragment\nfn fs_velocity(in: VelocityOut) -> @location(0) vec4f {\n  return vec4f(0.0, 0.0, 0.0, 1.0);\n}\n', 1],
  ], 'upscale: reactive');
}

export interface Reactive {
  /** After the velocity passes, on `up`'s velocity target. Allocation-free once every kind drawn has its pipeline. */
  encode(encoder: GPUCommandEncoder, depth: GPUTextureView, rw: number, rh: number): void;
  /** Makes what a scene with reactive materials draws with. Load time; `marked`: an edit brings one. */
  forScene(scene: RenderScene, marked?: boolean): Promise<void>;
}

/** The mark pass of one upscaled target, whose velocity pass and movers are `up`'s. Nothing is made before it is needed. */
export function createReactive(up: TaaFrame, mem: GpuMemory, cache: PipelineCache, format: GPUTextureFormat): Reactive {
  const device = up.device;
  const bits = new Uint32Array(MARKS / 32), written = new Uint32Array(MARKS / 32);
  let groups = new Uint8Array(0), any = false;
  let made: { view: GPUBindGroup; viewLayout: GPUBindGroupLayout; marks: GPUBuffer; module: GPUShaderModule } | null = null;
  const pipelines = new Map<number, GPURenderPipeline>(), pending = new Set<number>();
  let desc: GPURenderPassDescriptor | null = null, descDepth: GPUTextureView | null = null, descColor: GPUTextureView | null = null;

  /** Reads which materials are marked: an edit adds materials, a release takes them. */
  const read = (scene: RenderScene): void => {
    const of = scene.materials.bindGroupOf, n = Math.min(of.length, MARKS);
    const descs = scene.edits?.materials ?? scene.hints, targets = scene.dynamic.targetMaterials;
    if (groups.length < of.length) groups = new Uint8Array(of.length);
    groups.fill(0); bits.fill(0);
    any = false;
    for (let m = 0; m < n; m++) {
      if ((targets === null || !(targets[m] > 0)) && descs?.[m]?.reactive !== true) continue;
      bits[m >>> 5] |= 1 << (m & 31);
      groups[of[m]] = 1;
      any = true;
    }
  };

  const ensure = (): NonNullable<typeof made> => {
    if (made !== null) return made;
    const viewLayout = bindGroupLayout(cache, 'post.upscale.reactive.view', [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
    ]);
    const marks = createBuffer(device, mem, 'upscale reactive marks', bits.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    written.fill(0);
    const view = device.createBindGroup({ label: 'upscale reactive view', layout: viewLayout, entries: [
      { binding: 0, resource: { buffer: up.movers!.viewParams } }, { binding: 1, resource: { buffer: marks } },
    ] });
    return made = { view, viewLayout, marks, module: shaderModule(cache, 'post.upscale.reactive', reactiveWgsl(velocityDrawWgsl)) };
  };

  const make = async (kind: number): Promise<void> => {
    const m = up.movers!, own = ensure(), skinned = (kind & SKINNED) !== 0, morph = (kind & MORPH) !== 0;
    const name = `${skinned ? 'skinned' : 'static'}${morph ? '.morph' : ''}${(kind & STRETCH) !== 0 ? '.stretch' : ''}`;
    // Bits 8 to 12 of a kind are the material's render state, whose depth bias adds to the pass's own.
    const depthStencil: GPUDepthStencilState = { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: 'greater-equal', depthBias: 64, depthBiasSlopeScale: 1 };
    const state = optional.m?.render?.mover(depthStencil, kind) ?? '';
    pipelines.set(kind, await renderPipeline(cache, `post.upscale.reactive.${name}${state}`, {
      layout: pipelineLayout(cache, `post.upscale.reactive${morph ? '.morph' : ''}`, [own.viewLayout, m.emptyLayout, morph ? ensureMorphLayouts(m.forward) : m.forward.drawLayout, m.prevLayout]),
      vertex: { module: own.module, entryPoint: `vs_velocity_${name.split('.').join('_')}`, buffers: [vertexBufferLayout(skinned ? 'skinned' : 'static')] },
      fragment: { module: own.module, entryPoint: 'fs_velocity', targets: [{ format, writeMask: GPUColorWrite.ALPHA }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil,
    }));
    pending.delete(kind);
  };

  const request = (kind: number): void => {
    if (pending.has(kind)) return;
    pending.add(kind);
    beginLoad(cache);
    make(kind).catch((error: unknown) => {
      // What failed stays in `pending`, so it is told once and not made again. Not after destroy or a lost device.
      const host = up.host;
      if (host !== null && !host.mem.released && !host.gpu.lost) host.reportError(`upscaler: could not make the reactive marks' pipeline of kind ${kind} (${error instanceof Error ? error.message : String(error)})`);
    }).finally(() => endLoad(cache));
  };

  const draw = (scene: RenderScene, p: GPURenderPassEncoder, r: RenderScene['dynamicResources'], d: Uint32Array, end: number, statics: boolean): void => {
    const g = r.geometry, features = up.movers!.forward.features, hooks = up.movers!.forward.hooks.list;
    let bound = -1, morphGroup = -1, vertexSlot = -1, indexSlot = -1;
    for (let i = 0; i < end; i++) {
      const o = i * DRAW_FIELDS;
      if (groups[d[o + D_BIND_GROUP]] !== 1) continue;
      const geo = d[o + D_GEOMETRY], pipeline = d[o + D_PIPELINE], morph = g.morph[geo] !== 0;
      const def = pipeline >= CUSTOM_VARIANT_FIRST ? hooks[variantHook(features, pipeline)] : null;
      if (def !== null && (isShaderDef(def) || def.vertex)) continue;
      const kind = g.layout[geo] | ((variantWord(features, pipeline) & FEATURE_STRETCH) !== 0 ? STRETCH : 0) | (morph ? MORPH : 0)
        | (variantWord2(features, pipeline) & 0xf80000) >>> 11;
      if (kind !== bound) {
        const pl = pipelines.get(kind);
        if (pl === undefined) { request(kind); continue; }
        p.setPipeline(pl);
        bound = kind;
        if (morphGroup !== (morph ? 1 : 0)) { p.setBindGroup(2, morph ? r.morphDrawBindGroup! : r.drawBindGroup); morphGroup = morph ? 1 : 0; }
      }
      const vs = g.vertexSlot[geo], base = g.baseVertex[geo], window = vertexWindow(base);
      if (vs + window !== vertexSlot) { bindVertices(p, r, vs, window); vertexSlot = vs + window; }
      const is = g.indexSlot[geo];
      if (is !== indexSlot) { p.setIndexBuffer((is < 2 ? r.indexBuffers[is] : r.indexPages![is])!, (is & 1) === 0 ? 'uint16' : 'uint32'); indexSlot = is; }
      const ranges = statics ? undefined : scene.dynamic.list.ranges;
      p.drawIndexed(ranges?.[i * 2 + 1] ?? g.indexCount[geo], d[o + D_INSTANCE_COUNT], ranges?.[i * 2] ?? g.firstIndex[geo], base - window, d[o + D_FIRST_INSTANCE]);
    }
  };

  return {
    encode(encoder, depth, rw, rh) {
      const m = up.movers, scene = up.scene;
      if (m === null || scene === null || m.prevGroup === null) return;
      read(scene);
      if (!any) return;
      const own = ensure();
      for (let i = 0; i < bits.length; i++) {
        if (bits[i] === written[i]) continue;
        written.set(bits);
        device.queue.writeBuffer(own.marks, 0, bits);
        break;
      }
      device.queue.writeBuffer(m.viewParams, 0, m.viewData);
      if (desc === null || descDepth !== depth || descColor !== up.velocityView) {
        desc = {
          label: 'upscale reactive',
          colorAttachments: [{ view: up.velocityView!, loadOp: 'load', storeOp: 'store' }],
          depthStencilAttachment: { view: depth, depthReadOnly: true },
        };
        descDepth = depth; descColor = up.velocityView;
      }
      const p = encoder.beginRenderPass(desc);
      p.setViewport(0, 0, rw, rh, 0, 1);
      p.setScissorRect(0, 0, Math.min(rw, up.width), Math.min(rh, up.height));
      p.setBindGroup(0, own.view);
      p.setBindGroup(1, m.emptyGroup);
      p.setBindGroup(3, m.prevGroup);
      const dyn = scene.dynamic;
      if (dyn.glassStart > 0) draw(scene, p, scene.dynamicResources, dyn.list.data, dyn.glassStart, false);
      for (let i = 0; i < scene.vis.visibleCount; i++) {
        const c = scene.vis.visible[i], list = scene.world.casterLists[c];
        draw(scene, p, scene.edits?.statics.chunkResources[c] ?? scene.world.resources, list.data, list.count, true);
      }
      p.end();
    },
    async forScene(scene, marked) {
      read(scene);
      // An edit of a scene with view targets may add the first material showing one (view-edits.ts). The render states the
      // page has met come along: their draws take pipelines of their own.
      if ((any || marked || (scene.edits != null && scene.viewTargets.length > 0)) && up.movers !== null) {
        const states = optional.m?.render?.kinds() ?? [0];
        await Promise.all(states.flatMap((s) => [make(s), make(s | SKINNED)]));
      }
    },
  };
}
