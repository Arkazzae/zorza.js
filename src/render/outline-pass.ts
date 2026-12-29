// The selected-object outline on WebGPU (scene/outline.ts keeps the selection; gl/outline-pass.ts is the WebGL 2 twin),
// loaded by the first createOutline. It runs after the output pass and the screen chain, on the canvas:
//
//   mask   the selected instances, at the view's output size with the camera's unjittered matrices, one sample, into
//          a depth and stencil target: the shadow depth shaders (shadows/*, hooks included) with the culling of the
//          main pass, the stencil holding the set's number;
//   ids    the stencil as a texture's numbers;
//   rows, final   the outline around them (shaders/outline.wgsl.ts).
//
// Nothing here is read by a later frame, so the outline is in no temporal history. Pipelines are compiled by
// createOutline and prepare(), for every mesh and material the scene holds then. A view's targets are made by the first
// frame that draws its outline and remade when its size changes. All of them are released when the selection empties,
// the outline is destroyed or the scene is; those of a view list the game stops drawing stay until then.

import { fail } from '../core/assert.ts';
import { bindGroupLayout, issueChecked, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { release, releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import { shadowDepthMorphStretchWgsl, shadowDepthMorphWgsl, shadowDepthStretchWgsl, shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { outlineIdWgsl, outlineRowWgsl, outlineWgsl } from '../../shaders/outline.wgsl.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { ALL_VISIBILITY } from '../scene-contract/views.ts';
import type { DrawResources } from './draw-list.ts';
import type { PipelineTable } from './pipeline-table.ts';
import type { WebGpuMorphStore } from './morph.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import { initDepthResolve } from './post-depth-pass.ts';
import { prepareDynamicAt, spawnStatics, type DynamicSet, type WebGpuDynamicStores } from './dynamic-draws.ts';
import { createDynamicSet, enableDynamicMorph } from './dynamic-draws-webgpu.ts';
import { materialLayoutFor, ensureMorphLayouts, type ForwardPipelines } from './forward-pipelines.ts';
import { resolveContent, type ResolvedStatic } from './content-defaults.ts';
import type { SceneContent } from '../scene-contract/content-types.ts';
import { hookStreamLayout, isShaderDef } from './hook-core.ts';
import { hookTools } from './forward-variants.ts';
import { HookShadowViewStruct, SHADOW_VIEW_HOOK, SHADOW_VIEW_PROJECTION } from './material-layout.ts';
import { hookGroupOf } from './materials.ts';
import type { MorphMeshes } from './morph.ts';
import {
  KEY_DOUBLE, KEY_HOOK, KEY_MASK, KEY_MIRROR, KEY_MORPH, KEY_SKINNED, KEY_STRETCH, MAX_OUTLINE_SETS, OutlineDraws,
  sceneMaskKeys, SOURCE_LIVE, SOURCE_STATIC, STYLE_WIDTH, variantMaskKey, type OutlineMesh, type OutlineModel, type OutlinePass,
} from './outline-draws.ts';
import { F_TIME, F_VIEWPORT } from './material-layout.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import type { RenderTargets } from './targets.ts';
import { vertexBufferLayout } from './vertex-layout.ts';

const VERTEX = 1, FRAGMENT = 2;
const MASK_FORMAT: GPUTextureFormat = 'depth24plus-stencil8';
const UNIFORM_FLOATS = 12 + MAX_OUTLINE_SETS * 8;

/**
 * What a frame calls while something is selected (RenderScene.outline), after its output pass and screen chain: draws the
 * outline of `view` over the canvas. A function with one field, to keep the renderer's hook small.
 */
export interface OutlineHook {
  (
    encoder: GPUCommandEncoder, r: Renderer, camera: Camera,
    view: { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly mask: number } | undefined,
  ): void;
  /** A set treats hidden parts differently: the frame keeps the scene depth. */
  readonly depth: boolean;
}

/** What the static set is made from: the content's placements, by the arena's mesh indices. */
/** What the mask reads of the scene's picker (scene/mesh-picking.ts), when it has one. */
export interface PickedContent {
  readonly meshes: readonly (OutlineMesh | null)[];
  readonly statics: readonly unknown[];
}

export interface OutlineContent {
  /** By the arena's mesh index: the picking copies, for imported instanced copies. */
  readonly meshes: readonly (OutlineMesh | null)[];
  readonly statics: readonly ResolvedStatic[];
}

interface Texture {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
}

/** A view's targets. */
interface ViewState {
  readonly mem: GpuMemory;
  readonly width: number;
  readonly height: number;
  readonly mask: Texture;
  readonly maskDepthOnly: GPUTextureView;
  readonly ids: Texture;
  readonly rows: Texture;
  readonly uniform: GPUBuffer;
  readonly data: Float32Array;
  /** The scene depth the row group binds. */
  depth: GPUTextureView | null;
  rowGroup: GPUBindGroup | null;
  readonly finalGroup: GPUBindGroup;
  readonly maskPass: GPURenderPassDescriptor;
  readonly idPass: GPURenderPassDescriptor;
  readonly rowPass: GPURenderPassDescriptor;
}

/** The statics selected, as a dynamic set of their own, with its memory. */
interface StaticSet {
  readonly set: DynamicSet<WebGpuDynamicStores>;
  readonly mem: GpuMemory;
}

/** A source's draw order and the groups that bind it. */
interface Source {
  order: GPUBuffer | null;
  capacity: number;
  records: GPUBuffer | null;
  transforms: GPUBuffer | null;
  joints: GPUBuffer | null;
  morph: GPUBuffer | null;
  group: GPUBindGroup | null;
  morphGroup: GPUBindGroup | null;
}

function emptySource(): Source {
  return { order: null, capacity: 0, records: null, transforms: null, joints: null, morph: null, group: null, morphGroup: null };
}

/** The mask pipeline of a key: the depth module's stages, the main pass's culling, the stencil taking the reference. */
function maskPipeline(cache: PipelineCache, forward: ForwardPipelines, viewLayout: GPUBindGroupLayout, key: number): Promise<GPURenderPipeline> {
  const skinned = (key & KEY_SKINNED) !== 0, mask = (key & KEY_MASK) !== 0, morph = (key & KEY_MORPH) !== 0;
  const stretch = (key & KEY_STRETCH) !== 0, hook = Math.floor(key / KEY_HOOK);
  const def = hook === 0 ? null : forward.hooks.list[hook] ?? fail(`outline: hook ${hook} is not registered`);
  // A hook changes the vertex stage, or only the material's bind group; as the shadow pipelines compose it.
  const shader = def !== null && isShaderDef(def) ? def : null;
  const group = def === null ? 0 : hookGroupOf(def);
  const composed = def !== null && (shader !== null || Boolean(def.vertex));
  const text = morph ? (stretch ? shadowDepthMorphStretchWgsl : shadowDepthMorphWgsl) : stretch ? shadowDepthStretchWgsl : shadowDepthWgsl;
  const module = !composed ? shaderModule(cache, `shadow.depth${morph ? '.morph' : ''}${stretch ? '.stretch' : ''}`, text)
    : shader !== null ? shaderModule(cache, `shadow.depth.shader${shader.id}`, hookTools().shaders.shaderDepthWgsl(shadowDepthWgsl, shader))
      : shaderModule(cache, `shadow.depth.hook${def!.id}${stretch ? '.stretch' : ''}`, hookTools().hooks.hookDepthWgsl(stretch ? shadowDepthStretchWgsl : shadowDepthWgsl, def!));
  const suffix = shader !== null ? '_shader' : composed ? '' : `${morph ? '_morph' : ''}${stretch ? '_stretch' : ''}`;
  const layout = pipelineLayout(cache, `outline.mask${morph ? '.morph' : ''}.g${group}`, [
    viewLayout, group === 0 ? forward.materialLayout : materialLayoutFor(forward, group),
    morph ? ensureMorphLayouts(forward) : forward.drawLayout,
  ]);
  const vertex = vertexBufferLayout(skinned ? 'skinned' : 'static');
  const face: GPUStencilFaceState = { compare: 'always', passOp: 'replace' };
  return renderPipeline(cache, `outline.mask.${key}`, {
    layout,
    vertex: {
      module, entryPoint: `vs_depth_${skinned ? 'skinned' : 'static'}${suffix}`,
      buffers: def !== null && def.attributes.length > 0 ? [vertex, hookStreamLayout(def)] : [vertex],
    },
    fragment: mask ? { module, entryPoint: shader?.shader.blend === 'mask' ? 'fs_depth_shader_mask' : 'fs_depth_mask', targets: [] } : undefined,
    primitive: { topology: 'triangle-list', frontFace: (key & KEY_MIRROR) !== 0 ? 'cw' : 'ccw', cullMode: (key & KEY_DOUBLE) !== 0 ? 'none' : 'back' },
    depthStencil: { format: MASK_FORMAT, depthWriteEnabled: true, depthCompare: 'greater-equal', stencilFront: face, stencilBack: face },
  });
}

interface Screen {
  readonly id: GPURenderPipeline;
  readonly row: GPURenderPipeline;
  readonly final: GPURenderPipeline;
  readonly rowLayout: GPUBindGroupLayout;
  readonly finalLayout: GPUBindGroupLayout;
}

async function screenPipelines(cache: PipelineCache, canvasFormat: GPUTextureFormat): Promise<Screen> {
  const uniform = { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' as const } };
  const float = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: FRAGMENT, texture: { sampleType: 'unfilterable-float' } });
  const depth = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: FRAGMENT, texture: { sampleType: 'depth' } });
  const rowLayout = bindGroupLayout(cache, 'outline.row', [uniform, float(1), depth(2), depth(3)]);
  const finalLayout = bindGroupLayout(cache, 'outline.final', [uniform, float(1), float(2)]);
  const idModule = shaderModule(cache, 'outline.id', outlineIdWgsl);
  const rowModule = shaderModule(cache, 'outline.row', outlineRowWgsl);
  const finalModule = shaderModule(cache, 'outline.final', outlineWgsl);
  const equal: GPUStencilFaceState = { compare: 'equal' };
  const constant: GPUBlendComponent = { srcFactor: 'constant', dstFactor: 'zero' };
  const over: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' };
  const [id, row, final] = await Promise.all([
    renderPipeline(cache, 'outline.id', {
      layout: pipelineLayout(cache, 'outline.id', []),
      vertex: { module: idModule, entryPoint: 'vs_fullscreen' },
      fragment: { module: idModule, entryPoint: 'fs_id', targets: [{ format: 'r8unorm', blend: { color: constant, alpha: constant } }] },
      depthStencil: { format: MASK_FORMAT, depthWriteEnabled: false, depthCompare: 'always', stencilFront: equal, stencilBack: equal },
    }),
    renderPipeline(cache, 'outline.row', {
      layout: pipelineLayout(cache, 'outline.row', [rowLayout]),
      vertex: { module: rowModule, entryPoint: 'vs_fullscreen' },
      fragment: { module: rowModule, entryPoint: 'fs_row', targets: [{ format: 'rgba8unorm' }] },
    }),
    renderPipeline(cache, `outline.final.${canvasFormat}`, {
      layout: pipelineLayout(cache, 'outline.final', [finalLayout]),
      vertex: { module: finalModule, entryPoint: 'vs_fullscreen' },
      fragment: { module: finalModule, entryPoint: 'fs_outline', targets: [{ format: canvasFormat, blend: { color: over, alpha: over } }] },
    }),
  ]);
  return { id, row, final, rowLayout, finalLayout };
}

class Outline implements OutlinePass {
  private readonly pipelines = new Map<number, GPURenderPipeline>();
  private readonly draws = new OutlineDraws();
  private views = new WeakMap<RenderTargets, ViewState>();
  private readonly states = new Set<ViewState>();
  private readonly sources = [emptySource(), emptySource()];
  private statics: StaticSet | null = null;
  private staticsVersion = 0;
  private readonly staticSlots = new Map<number, number>();
  private readonly viewData = new Float32Array(HookShadowViewStruct.size / 4);
  private readonly viewBuffer: GPUBuffer;
  private readonly viewGroup: GPUBindGroup;
  private readonly resources: [DrawResources, DrawResources];
  private readonly reported = new Set<number>();
  private readonly constants: readonly GPUColorDict[] = Array.from({ length: MAX_OUTLINE_SETS }, (_, i) => ({ r: (i + 1) / 255, g: 0, b: 0, a: 1 }));
  private destroyed = false;
  private readonly hook: OutlineHook = Object.defineProperty(
    (encoder: GPUCommandEncoder, r: Renderer, camera: Camera, view: Parameters<OutlineHook>[3]) => this.encode(encoder, r, camera, view),
    'depth', { get: () => this.model.needsDepth },
  ) as unknown as OutlineHook;

  private readonly r: Renderer;
  private readonly scene: RenderScene;
  private readonly model: OutlineModel;
  private readonly content: OutlineContent;
  private readonly screen: Screen;
  private readonly viewLayout: GPUBindGroupLayout;

  constructor(r: Renderer, scene: RenderScene, model: OutlineModel, content: OutlineContent, screen: Screen, viewLayout: GPUBindGroupLayout) {
    this.r = r; this.scene = scene; this.model = model; this.content = content; this.screen = screen; this.viewLayout = viewLayout;
    this.viewBuffer = createBuffer(r.device, scene.mem, 'outline camera', this.viewData.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.viewGroup = r.device.createBindGroup({ label: 'outline camera', layout: viewLayout, entries: [{ binding: 0, resource: { buffer: this.viewBuffer } }] });
    // The encoder asks a pipeline table by forward variant and uses nothing else of it.
    const lookup = { get: (variant: number) => this.pipelines.get(variantMaskKey(r.forward.features, variant)) } as unknown as PipelineTable;
    const resources = (): DrawResources => ({ ...scene.dynamicResources, pipelines: lookup, frameBindGroup: this.viewGroup, secondaryUv: false });
    this.resources = [resources(), resources()];
  }

  sync(): void {
    if (!this.destroyed && this.model.active) {
      this.scene.outline = this.hook;
      return;
    }
    if (this.scene.outline === this.hook) this.scene.outline = null;
    this.releaseViews();
    this.releaseStatics();
  }

  async prepare(): Promise<void> {
    const keys = sceneMaskKeys(this.scene.arena.geometry, this.scene.materials).filter((k) => !this.pipelines.has(k));
    // A selected static draws with rows its scene build made; the keys above hold them.
    const made = await issueChecked(this.r.cache, () => Promise.all(keys.map((k) => maskPipeline(this.r.cache, this.r.forward, this.viewLayout, k))));
    keys.forEach((k, i) => this.pipelines.set(k, made[i]));
    this.reported.clear();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.sync();
    const mem = this.scene.mem;
    for (const s of this.sources) { if (s.order !== null) release(mem, s.order); s.order = null; s.group = null; s.morphGroup = null; }
    release(mem, this.viewBuffer);
  }

  private releaseStatics(): void {
    const s = this.statics;
    if (s === null) return;
    const g = s.set.stores;
    for (const buffer of [g.recordBuffer, g.transformBuffer, g.orderBuffer]) release(s.mem, buffer);
    if (s.set.morph !== null) release(s.mem, (s.set.morph.store as WebGpuMorphStore).buffer);
    this.statics = null;
    this.staticSlots.clear();
  }

  /** Remakes the set of selected statics when the selection of them changed. Allocates: a change of selection only. */
  private syncStatics(): void {
    if (this.staticsVersion !== this.model.staticsVersion) this.remakeStatics();
  }

  /** Apart from syncStatics: a function with closures makes their context on entry, and a steady frame allocates none. */
  private remakeStatics(): void {
    this.staticsVersion = this.model.staticsVersion;
    this.releaseStatics();
    const indices = this.model.selectedStatics();
    if (indices.length === 0) return;
    const scene = this.scene, forward = this.r.forward, arena = scene.arena;
    let items = 0;
    for (const i of indices) items += arena.submeshCount[this.content.statics[i].mesh];
    const listed = new Uint8Array(arena.submeshCount.length);
    let twins = false;
    for (let m = 0; m < listed.length; m++) if (arena.twinGeometry[m] >= 0) { listed[m] = 1; twins = true; }
    const mem = scene.mem;
    const set = createDynamicSet(this.r.device, mem, forward.drawLayout, scene.jointBuffer, indices.length, items, indices.length, forward.features,
      twins ? { arena, listed } : null, 0, scene.fieldLayout);
    // Held from here, so that a failure below releases what it made.
    this.statics = { set, mem };
    try {
      const morph = scene.dynamic.morph;
      if (morph !== null) enableDynamicMorph(set, morph.meshes as MorphMeshes, ensureMorphLayouts(forward));
      const slots = spawnStatics(set, arena, scene.materials, this.content.statics, indices);
      indices.forEach((index, k) => this.staticSlots.set(index, slots[k]));
      // The upload a frame would make; nothing here is culled by it (the draws come from the slots).
      prepareDynamicAt(set, arena, ALL_PLANES, NO_EYE, false, ALL_VISIBILITY);
    } catch (error) {
      this.releaseStatics();
      throw error;
    }
  }

  /** The groups of a source, remade when a buffer they bind was replaced, and its draw order uploaded. */
  private bindSource(which: number, set: DynamicSet<WebGpuDynamicStores>): void {
    const source = this.sources[which], g = set.stores, device = this.r.device, mem = this.scene.mem, order = this.draws.order[which];
    if (source.order === null || source.capacity < order.length) {
      if (source.order !== null) release(mem, source.order);
      // A failed allocation must not leave the released buffer to be released again.
      source.order = null;
      source.capacity = 0;
      source.group = null;
      source.order = createBuffer(device, mem, 'outline order', order.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      source.capacity = order.length;
    }
    device.queue.writeBuffer(source.order, 0, order.buffer, 0, this.draws.orderCount[which] * 4);
    const joints = this.scene.jointBuffer;
    const morph = set.morph === null ? null : (set.morph.store as WebGpuMorphStore).buffer;
    if (source.group !== null && source.records === g.recordBuffer && source.transforms === g.transformBuffer && source.joints === joints && source.morph === morph) return;
    source.records = g.recordBuffer; source.transforms = g.transformBuffer; source.joints = joints; source.morph = morph;
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: g.recordBuffer } }, { binding: 1, resource: { buffer: g.transformBuffer } },
      { binding: 2, resource: { buffer: joints } }, { binding: 3, resource: { buffer: source.order } },
    ];
    source.group = device.createBindGroup({ label: 'outline draw', layout: this.r.forward.drawLayout, entries });
    source.morphGroup = morph === null ? null : device.createBindGroup({
      label: 'outline draw morph', layout: g.morphLayout!,
      entries: [...entries, { binding: 4, resource: { buffer: g.morphDeltas! } }, { binding: 5, resource: { buffer: morph } }],
    });
  }

  /** Every view's targets: nothing is selected, or the outline is destroyed. */
  private releaseViews(): void {
    for (const state of this.states) this.releaseState(state);
    this.states.clear();
    this.views = new WeakMap();
  }

  private releaseState(v: ViewState): void {
    for (const t of [v.mask, v.ids, v.rows]) releaseTexture(v.mem, t.texture);
    release(v.mem, v.uniform);
  }

  private stateFor(t: RenderTargets, mem: GpuMemory, width: number, height: number): ViewState {
    const v = this.views.get(t);
    if (v !== undefined && v.width === width && v.height === height && !v.mem.released) return v;
    if (v !== undefined) this.drop(t, v);
    return this.makeState(t, mem, width, height);
  }

  private makeState(t: RenderTargets, mem: GpuMemory, width: number, height: number): ViewState {
    const device = this.r.device, made: GPUTexture[] = [];
    let buffer: GPUBuffer | null = null;
    let v: ViewState;
    const make = (label: string, format: GPUTextureFormat): Texture => {
      const texture = createTexture(device, mem, { label, size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }, true);
      made.push(texture);
      return { texture, view: texture.createView() };
    };
    try {
      const mask = make('outline mask', MASK_FORMAT), ids = make('outline ids', 'r8unorm'), rows = make('outline rows', 'rgba8unorm');
      const uniform = buffer = createBuffer(device, mem, 'outline view', UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const maskDepthOnly = mask.texture.createView({ aspect: 'depth-only' });
      v = {
        mem, width, height, mask, maskDepthOnly, ids, rows, uniform, data: new Float32Array(UNIFORM_FLOATS), depth: null, rowGroup: null,
        finalGroup: device.createBindGroup({
          label: 'outline final', layout: this.screen.finalLayout,
          entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: ids.view }, { binding: 2, resource: rows.view }],
        }),
        maskPass: {
          label: 'outline mask', colorAttachments: [], depthStencilAttachment: {
            view: mask.view, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store', stencilClearValue: 0, stencilLoadOp: 'clear', stencilStoreOp: 'store',
          },
        },
        idPass: {
          label: 'outline ids', colorAttachments: [{ view: ids.view, loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: mask.view, depthReadOnly: true, stencilReadOnly: true },
        },
        rowPass: { label: 'outline rows', colorAttachments: [{ view: rows.view, loadOp: 'clear', storeOp: 'store' }] },
      };
    } catch (error) {
      for (const texture of made) releaseTexture(mem, texture);
      if (buffer !== null) release(mem, buffer);
      throw error;
    }
    this.views.set(t, v);
    this.states.add(v);
    return v;
  }

  private drop(t: RenderTargets, v: ViewState): void {
    this.releaseState(v);
    this.states.delete(v);
    this.views.delete(t);
  }

  private encode(encoder: GPUCommandEncoder, r: Renderer, camera: Camera, view: Parameters<OutlineHook>[3]): void {
    const scene = this.scene, device = this.r.device, dynamic = scene.dynamic as DynamicSet<WebGpuDynamicStores>;
    // The targets this frame drew its scene colour into, and its time (renderer.ts).
    const t = scene.colorFormat === r.colorFormat ? r.hdrTargets : r.displayTargets!;
    const width = view === undefined ? this.r.gpu.canvas.width : view.width, height = view === undefined ? this.r.gpu.canvas.height : view.height;
    this.syncStatics();
    const statics = this.statics?.set ?? null;
    const count = this.draws.collect(this.model, dynamic, statics, this.staticSlots, scene.arena, this.r.forward.features, this.content.meshes,
      view === undefined ? camera.mask | 0 : view.mask);
    if (count === 0) {
      // The last held objects were removed: their entries went as they were collected.
      if (!this.model.active) this.sync();
      return;
    }
    // The targets live with the scene, a view's as the canvas's: its release takes them.
    const v = this.stateFor(t, scene.mem, width, height);
    const vd = this.viewData;
    vd.set(camera.viewProj, SHADOW_VIEW_PROJECTION);
    vd[SHADOW_VIEW_HOOK] = r.frame.f32[F_TIME]; vd[SHADOW_VIEW_HOOK + 1] = scene.materials.count; vd[SHADOW_VIEW_HOOK + 2] = scene.fieldLayout?.vec4s ?? 0;
    device.queue.writeBuffer(this.viewBuffer, 0, vd);

    // The scene depth of this frame, or the mask's own where hidden parts are not told apart.
    const depth = this.model.needsDepth && t.sceneDepthValid && t.sceneDepthView !== null ? t.sceneDepthView : null;
    if (v.rowGroup === null || v.depth !== depth) {
      v.depth = depth;
      v.rowGroup = device.createBindGroup({
        label: 'outline rows', layout: this.screen.rowLayout,
        entries: [
          { binding: 0, resource: { buffer: v.uniform } }, { binding: 1, resource: v.ids.view },
          { binding: 2, resource: v.maskDepthOnly }, { binding: 3, resource: depth ?? v.maskDepthOnly },
        ],
      });
    }
    this.writeUniform(v, camera, view, depth !== null);

    const pass = encoder.beginRenderPass(v.maskPass);
    for (let source = SOURCE_LIVE; source <= SOURCE_STATIC; source++) {
      if (this.draws.orderCount[source] === 0) continue;
      const set = source === SOURCE_LIVE ? dynamic : statics!;
      this.bindSource(source, set);
      const res = this.resources[source], sd = scene.dynamicResources;
      res.materialBindGroups = scene.materials.shadowBindGroups;
      res.drawBindGroup = this.sources[source].group!;
      res.morphDrawBindGroup = this.sources[source].morphGroup;
      res.vertexPages = sd.vertexPages; res.indexPages = sd.indexPages; res.hookStreams = sd.hookStreams;
      for (let s = 0; s < MAX_OUTLINE_SETS; s++) {
        const begin = this.draws.start(source, s), end = this.draws.end(source, s);
        if (end === begin) continue;
        pass.setStencilReference(s + 1);
        this.encodeRange(pass, begin, end, res);
      }
    }
    pass.end();

    const ids = encoder.beginRenderPass(v.idPass);
    ids.setPipeline(this.screen.id);
    for (let s = 0; s < MAX_OUTLINE_SETS; s++) {
      if (this.draws.end(SOURCE_LIVE, s) === this.draws.start(SOURCE_LIVE, s) && this.draws.end(SOURCE_STATIC, s) === this.draws.start(SOURCE_STATIC, s)) continue;
      ids.setStencilReference(s + 1);
      ids.setBlendConstant(this.constants[s]);
      ids.draw(3);
    }
    ids.end();

    const rows = encoder.beginRenderPass(v.rowPass);
    rows.setPipeline(this.screen.row);
    rows.setBindGroup(0, v.rowGroup);
    rows.draw(3);
    rows.end();

    const color = this.finalColor;
    // The output pass or the screen chain has drawn on the canvas this frame, so its view is held (renderer.ts
    // canvasView): no view is made here.
    color.view = r.canvasViews[r.canvasTextures.indexOf(r.gpu.context.getCurrentTexture())]!;
    const final = encoder.beginRenderPass(this.finalPass);
    if (view !== undefined) {
      final.setViewport(view.x, view.y, view.width, view.height, 0, 1);
      final.setScissorRect(view.x, view.y, view.width, view.height);
    }
    final.setPipeline(this.screen.final);
    final.setBindGroup(0, v.finalGroup);
    final.draw(3);
    final.end();
  }

  private readonly finalColor: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' };
  private readonly finalPass: GPURenderPassDescriptor = { label: 'outline', colorAttachments: [this.finalColor] };

  /** Draws [begin, end), leaving out (and reporting once) those whose mask pipeline was not prepared. */
  private encodeRange(pass: GPURenderPassEncoder, begin: number, end: number, res: DrawResources): void {
    const list = this.draws.list;
    let from = begin;
    for (let i = begin; i <= end; i++) {
      const key = i < end ? variantMaskKey(this.r.forward.features, list.data[i * 5]) : -1;
      if (i < end && this.pipelines.has(key)) continue;
      if (i > from) encodeDraws(pass, list, from, i, res);
      from = i + 1;
      if (i < end && !this.reported.has(key)) {
        this.reported.add(key);
        this.r.reportError('outline: a mesh or material added after createOutline has no mask pipeline; await outline.prepare()');
      }
    }
  }

  private writeUniform(
    v: ViewState, camera: Camera,
    view: { readonly x: number; readonly y: number } | undefined, depth: boolean,
  ): void {
    const d = v.data, s = this.model.style;
    let width = 0;
    for (let i = 0; i < MAX_OUTLINE_SETS; i++) {
      if (s[STYLE_WIDTH + i * 4] > width) width = s[STYLE_WIDTH + i * 4];
    }
    const ortho = camera.projection === 'orthographic';
    d[0] = Math.floor(width + 0.5); d[1] = v.width; d[2] = v.height; d[3] = depth ? 1 : 0;
    d[4] = view === undefined ? 0 : view.x; d[5] = view === undefined ? 0 : view.y;
    // The raster the depth was drawn at, which the frame uniform keeps: an upscaled frame's targets say output size here.
    const f = this.r.frame.f32;
    d[6] = depth ? f[F_VIEWPORT] : v.width; d[7] = depth ? f[F_VIEWPORT + 1] : v.height;
    // Reverse-Z: a perspective depth is near / distance, so a relative margin is one in distance; an orthographic one is linear.
    d[8] = ortho ? 0 : 0.01; d[9] = ortho ? 0.0005 : 2e-7;
    for (let k = 0; k < MAX_OUTLINE_SETS * 8; k++) d[12 + k] = s[k];
    this.r.device.queue.writeBuffer(v.uniform, 0, d);
  }
}

/** Planes that hold everything, for the static set's one upload. */
const ALL_PLANES = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
const NO_EYE = new Float64Array(6);

/** Makes the scene's outline pass and compiles its pipelines (load time). */
export async function createGpuOutline(r: Renderer, scene: RenderScene, model: OutlineModel, picker: PickedContent | null): Promise<OutlinePass> {
  // The picking copies, and the statics with their defaults filled in, to be spawned into the mask's own set.
  const content: OutlineContent = {
    meshes: picker?.meshes ?? [],
    statics: picker === null ? [] : resolveContent({ meshes: [], statics: picker.statics as SceneContent['statics'] }).statics,
  };
  const viewLayout = bindGroupLayout(r.cache, 'shadow.view', [{ binding: 0, visibility: VERTEX, buffer: { type: 'uniform' } }]);
  const screen = await issueChecked(r.cache, () => screenPipelines(r.cache, r.output.canvasFormat));
  // Telling hidden parts apart reads the single-sample scene depth, which multisampled scenes resolve by a pass of
  // the post chain (as a screen pass that reads depth asks for it).
  if (r.forward.sampleCount > 1 && r.post.depth === null) r.post.depth = await issueChecked(r.cache, () => initDepthResolve(r.cache));
  if (scene.mem.released) fail('createOutline: the scene was destroyed');
  const outline = new Outline(r, scene, model, content, screen, viewLayout);
  await outline.prepare();
  if (scene.mem.released) fail('createOutline: the scene was destroyed');
  return outline;
}
