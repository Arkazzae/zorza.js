// The screen-space effects that read the forward pass's extra outputs (zorzajs/screen-effects ambientOcclusion and
// screenReflections) on WebGPU, loaded only for a scene that asks for one. It draws the main pass itself, in place of
// executeForwardPass (forward-pass.ts), split where the opaque surfaces end:
//
//   opaque and masked surfaces, writing the extra targets sample by sample (shaders/screen-inputs.wgsl.ts)
//   occlusion and its blur, the reflection trace              (shaders/screen-occlusion.wgsl.ts)
//   the composite into the scene colour, per sample: light taken away and reflections put in its place
//   the background and the opaque lines
//   glass mips, volumes and the rest, as the split frame always had them
//
// So neither effect touches what comes later: volumes, blended surfaces, glass, particles. Direct light and emission are
// never taken away. Nothing keeps a history, so a camera cut needs nothing.

import type { DrawResources } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { executeBatched, type ForwardPass, type ChunkVisibility } from './forward-pass.ts';
import { setSceneViewport, type RenderTargets } from './targets.ts';
import type { StaticWorld } from './static-world.ts';
import { executeGlassMipChain } from './glass-mip-pass.ts';
import { executeDepthResolve } from './post-depth-pass.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, createTexture } from '../gpu/resources-webgpu.ts';
import { INPUT_AMBIENT, INPUT_SPECULAR, inputFormats, screenInputsWgsl } from '../../shaders/screen-inputs.wgsl.ts';
import { blurWgsl, compositeWgsl, occlusionWgsl, traceWgsl, type PassTexts } from '../../shaders/screen-occlusion.wgsl.ts';
import type { ForwardEffect } from './hook-core.ts';
import type { ScreenParamValues } from './screen-hooks.ts';
import { FRAME_INPUT_AMBIENT, FRAME_INPUT_SPECULAR } from './forward-frame.ts';

const FRAGMENT = 2;
/** What the forward pipelines of a scene with these effects take (pipeline-table.ts PipelineTable.inputs). */
export interface ForwardInputs {
  /** The module of an opaque or masked material, whose composed text `text` gives, writing the extra targets. */
  module(cache: PipelineCache, name: string, text: () => string): GPUShaderModule;
  /** The colour targets of an opaque or masked pipeline, or of a bundle of them: `color`, then the extra ones. */
  targets(first: GPUColorTargetState): GPUColorTargetState[];
  formats(color: GPUTextureFormat): GPUTextureFormat[];
  attachments(t: RenderTargets): readonly GPURenderPassColorAttachment[];
}

/** zorzajs/occlusion on a scene with these effects: it draws the statics it keeps before the main pass, not in place of it. */
export interface StaticCuller {
  /**
   * Draws the early and the late phase into `colors` (the main pass's attachments: the scene colour, then the extra
   * targets) and its depth, and returns what is left of each chunk for the main pass, which then loads them all; null
   * when the frame is drawn whole.
   */
  begin(pass: ForwardPass, encoder: GPUCommandEncoder, vis: ChunkVisibility, t: RenderTargets,
    colors: Iterable<GPURenderPassColorAttachment | null>): readonly (GPURenderBundle[] | null)[] | null;
  /** After the frame's last main pass. */
  end(encoder: GPUCommandEncoder): void;
}

/** One effect of the scene's list: what it was made with and its live parameters. */
export interface PlannedEffect {
  readonly name: string;
  readonly effect: ForwardEffect;
  readonly values: ScreenParamValues;
  readonly textureViews: boolean;
}

interface Pipelines {
  readonly occlusion: GPURenderPipeline | null;
  readonly blur: GPURenderPipeline | null;
  readonly trace: GPURenderPipeline | null;
  readonly takeOcclusion: GPURenderPipeline | null;
  readonly take: GPURenderPipeline | null;
  readonly give: GPURenderPipeline | null;
  /** take and give without occlusion, for a texture view that reflects and is not occluded. */
  readonly takeAlone: GPURenderPipeline | null;
  readonly giveAlone: GPURenderPipeline | null;
  readonly layout: GPUBindGroupLayout;
}

interface Owned {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
}

/** What one view keeps: its targets and the passes and bindings over them. */
interface View {
  width: number;
  height: number;
  mem: GpuMemory;
  depth: GPUTextureView | null;
  picture: GPUTextureView | null;
  readonly inputs: Owned[];
  readonly extra: GPURenderPassColorAttachment[];
  occlusion: Owned[];
  trace: Owned | null;
  groups: GPUBindGroup[];
  readonly descA: GPURenderPassDescriptor;
  readonly color: GPURenderPassColorAttachment;
  readonly colorAfter: GPURenderPassColorAttachment;
  readonly colorComposite: GPURenderPassColorAttachment;
  readonly descAfter: GPURenderPassDescriptor;
  readonly composite: GPURenderPassDescriptor;
  readonly passes: GPURenderPassDescriptor[];
}

const view = (t: GPUTexture): Owned => ({ texture: t, view: t.createView() });

/** A scene's effects: made at load from its list (screen-chain.ts), installed on the scene, drawn each frame. */
export class ScreenInputs implements ForwardInputs {
  private readonly extra: GPUTextureFormat[];
  readonly inputs: number;
  /** The frame set bits of its pipelines: scenes that write different outputs keep different ones. */
  readonly frameSet: number;
  private readonly occluded: PlannedEffect | null;
  private readonly reflected: PlannedEffect | null;
  private pipelines: Pipelines | null = null;
  /** The scene's occlusion culling, while it has one: scene.occlusion stays these effects' (install). */
  culling: StaticCuller | null = null;
  private device: GPUDevice | null = null;
  private params: GPUBuffer | null = null;
  private readonly data = new Float32Array(8);
  private frame: GPUBuffer | null = null;
  private multisampled = false;
  private samples = 1;
  private readonly views = new WeakMap<RenderTargets, View>();
  private memory: GpuMemory | null = null;
  /** The targets the chain's run claimed this frame: only those frames run the effects. */
  private claimed: RenderTargets | null = null;
  private claimedMemory: GpuMemory | null = null;
  private claimedTexture = false;

  readonly effects: readonly PlannedEffect[];
  readonly hdr: GPUTextureFormat;
  // What execute and claim read each frame, worked out once: a frame makes no object.
  private readonly occlusionScale: number;
  private readonly traceScale: number;
  private readonly inViews: boolean;

  constructor(effects: readonly PlannedEffect[], hdr: GPUTextureFormat) {
    this.effects = effects;
    this.hdr = hdr;
    this.occluded = effects.find((e) => e.effect.kind === 'occlusion') ?? null;
    this.reflected = effects.find((e) => e.effect.kind === 'reflections') ?? null;
    this.occlusionScale = this.occluded ? Math.round(1 / this.occluded.effect.resolution) : 1;
    this.traceScale = this.reflected ? Math.round(1 / this.reflected.effect.resolution) : 1;
    this.inViews = effects.some((e) => e.textureViews);
    this.inputs = (this.occluded ? INPUT_AMBIENT : 0) | (this.reflected ? INPUT_SPECULAR : 0);
    this.extra = inputFormats(this.inputs, hdr);
    this.frameSet = (this.occluded ? FRAME_INPUT_AMBIENT : 0) | (this.reflected ? FRAME_INPUT_SPECULAR : 0);
  }

  module(cache: PipelineCache, name: string, text: () => string): GPUShaderModule {
    const key = `inputs${this.inputs}.${name}`;
    return cache.shaderModules.get(key) ?? shaderModule(cache, key, screenInputsWgsl(text(), this.inputs));
  }

  formats(color: GPUTextureFormat): GPUTextureFormat[] {
    return [color, ...this.extra];
  }

  targets(first: GPUColorTargetState): GPUColorTargetState[] {
    return [first, ...this.extra.map((format) => ({ format }))];
  }

  /** Draws `scene`'s main pass from now on. */
  install(scene: { occlusion?: unknown; readonly split: { force: boolean } }): void {
    scene.occlusion = this.execute;
    scene.split.force = true;
  }

  values(name: string): ScreenParamValues | undefined {
    return this.effects.find((e) => e.name === name)?.values;
  }

  private texts(): PassTexts {
    const o = this.occluded?.effect, r = this.reflected?.effect;
    return {
      multisampled: this.multisampled,
      occlusionScale: this.occlusionScale,
      traceScale: this.traceScale,
      slices: o?.slices ?? 0, steps: o?.steps ?? 0, traceSteps: r?.steps ?? 0,
    };
  }

  /** Compiles the passes (load time). `colorFormat` is the scene colour's, `samples` its sample count. */
  async compile(cache: PipelineCache, colorFormat: GPUTextureFormat, samples: number): Promise<void> {
    this.samples = samples;
    this.multisampled = samples > 1;
    const o = this.texts(), ms = this.multisampled, occ = this.occluded !== null, ref = this.reflected !== null;
    const tex = (binding: number, sampleType: GPUTextureSampleType, multisampled = false): GPUBindGroupLayoutEntry =>
      ({ binding, visibility: FRAGMENT, texture: { sampleType, multisampled } });
    const color: GPUTextureSampleType = 'unfilterable-float';
    const key = `screen.inputs.${samples}.${this.inputs}.${o.occlusionScale}.${o.traceScale}.${o.slices}.${o.steps}.${o.traceSteps}`;
    // One layout for every pass; a pass reads the entries its text declares.
    const layout = bindGroupLayout(cache, key, [
      { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
      tex(1, 'depth', ms), tex(2, 'uint', ms),
      { binding: 3, visibility: FRAGMENT, buffer: { type: 'uniform' } },
      tex(4, color), tex(5, color, ms), tex(6, color, ms), tex(7, color),
    ]);
    const make = (name: string, code: () => string, format: GPUTextureFormat, count = 1, blend?: GPUBlendState): Promise<GPURenderPipeline> => {
      const module = shaderModule(cache, `${key}.${name}`, code());
      return renderPipeline(cache, `${key}.${name}.${format}`, {
        layout: pipelineLayout(cache, key, [layout]),
        vertex: { module, entryPoint: 'vs_fullscreen' },
        fragment: { module, entryPoint: 'fs_main', targets: [{ format, ...(blend ? { blend } : {}) }] },
        primitive: { topology: 'triangle-list' },
        multisample: { count },
      });
    };
    // Alpha, the coverage of the scene colour, stays as it is.
    const keep: GPUBlendComponent = { srcFactor: 'zero', dstFactor: 'one', operation: 'add' };
    const take: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one', operation: 'reverse-subtract' }, alpha: keep };
    const give: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: keep };
    // Only where a texture view reflects without being occluded: the two composites with no occlusion to read.
    const alone = occ && this.reflected !== null && this.reflected.textureViews && !this.occluded!.textureViews;
    const [occlusion, blur, trace, takeOcclusion, takeSpecular, giveSpecular, takeAlone, giveAlone] = await Promise.all([
      occ ? make('occlusion', () => occlusionWgsl(o), 'r8unorm') : null,
      occ ? make('blur', () => blurWgsl(o), 'r8unorm') : null,
      ref ? make('trace', () => traceWgsl(o), 'rgba16float') : null,
      occ ? make('take.occlusion', () => compositeWgsl(o, 'occlusion', ref, true), colorFormat, samples, take) : null,
      ref ? make('take.specular', () => compositeWgsl(o, 'take', ref, occ), colorFormat, samples, take) : null,
      ref ? make('give', () => compositeWgsl(o, 'give', ref, occ), colorFormat, samples, give) : null,
      alone ? make('take.alone', () => compositeWgsl(o, 'take', ref, false), colorFormat, samples, take) : null,
      alone ? make('give.alone', () => compositeWgsl(o, 'give', ref, false), colorFormat, samples, give) : null,
    ]);
    this.pipelines = { occlusion, blur, trace, takeOcclusion, take: takeSpecular, give: giveSpecular, takeAlone, giveAlone, layout };
  }

  /** The scene's own buffers, made once after compile. */
  make(device: GPUDevice, mem: GpuMemory, frameBuffer: GPUBuffer): void {
    this.device = device;
    this.memory = mem;
    this.frame = frameBuffer;
    this.params = createBuffer(device, mem, 'screen.inputs.params', this.data.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    for (const e of this.effects) e.values.dirty = true;
  }

  /** The chain runs this frame for the view that draws with `t`, whose targets are made in `mem`. */
  claim(t: RenderTargets, mem: GpuMemory, intoTexture: boolean): void {
    this.claimed = intoTexture && !this.inViews ? null : t;
    this.claimedMemory = mem;
    this.claimedTexture = intoTexture;
  }

  /** Writes the parameters changed since the last frame; returns the bytes. */
  upload(): number {
    const o = this.occluded?.values, r = this.reflected?.values;
    if (!o?.dirty && !r?.dirty) return 0;
    const d = this.data;
    if (o) { d[0] = o.data[0]; d[1] = o.data[1]; o.dirty = false; }
    if (r) { d[2] = r.data[0]; d[3] = r.data[1]; d[4] = r.data[2]; r.dirty = false; }
    this.device!.queue.writeBuffer(this.params!, 0, d);
    return d.byteLength;
  }

  private viewOf(t: RenderTargets): View {
    let v = this.views.get(t);
    if (v === undefined) {
      const color: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store' };
      const colorAfter: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' };
      const colorComposite: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' };
      const pass = (label: string): GPURenderPassDescriptor => ({ label, colorAttachments: [{ view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store' }] });
      v = {
        width: 0, height: 0, mem: this.memory!, depth: null, picture: null, inputs: [], extra: [], occlusion: [], trace: null, groups: [],
        descA: { label: 'forward A', colorAttachments: [color] }, color, colorAfter, colorComposite,
        descAfter: { label: 'forward after effects', colorAttachments: [colorAfter] },
        composite: { label: 'screen effects composite', colorAttachments: [colorComposite] },
        passes: [pass('screen occlusion'), pass('screen occlusion blur'), pass('screen reflection trace')],
      };
      this.views.set(t, v);
    }
    return v;
  }

  /**
   * The attachments after the colour for a pass that draws with the scene's opaque pipelines once the effects ran
   * (zorzajs/first-person): nobody reads what it writes there, and the effects never see what it draws.
   */
  attachments(t: RenderTargets): readonly GPURenderPassColorAttachment[] {
    return this.viewOf(t).extra;
  }

  private release(v: View): void {
    for (const x of [...v.inputs, ...v.occlusion, ...(v.trace ? [v.trace] : [])]) releaseTexture(v.mem, x.texture);
    v.inputs.length = 0; v.occlusion = []; v.trace = null; v.groups.length = 0; v.depth = null; v.picture = null;
  }

  private allocate(v: View, t: RenderTargets, mem: GpuMemory): void {
    this.release(v);
    v.mem = mem; v.width = t.width; v.height = t.height;
    const device = this.device!;
    const make = (label: string, format: GPUTextureFormat, scale: number, sampleCount = 1): Owned => view(createTexture(device, mem, {
      label, format, sampleCount, size: [Math.ceil(t.width / scale), Math.ceil(t.height / scale)],
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    }, true));
    const names = ['surface', ...(this.occluded ? ['ambient'] : []), ...(this.reflected ? ['specular'] : [])];
    for (let k = 0; k < names.length; k++) v.inputs.push(make(`screen effects ${names[k]}`, this.extra[k], 1, this.samples));
    const os = this.occlusionScale;
    if (this.occluded) v.occlusion = [make('screen effects occlusion', 'r8unorm', os), make('screen effects occlusion blurred', 'r8unorm', os)];
    if (this.reflected) v.trace = make('screen effects reflections', 'rgba16float', this.traceScale);
    const colors = v.descA.colorAttachments as GPURenderPassColorAttachment[];
    colors.length = 1;
    v.extra.length = 0;
    for (const x of v.inputs) v.extra.push({ view: x.view, loadOp: 'load', storeOp: 'discard' });
    for (const x of v.inputs) colors.push({ view: x.view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } });
  }

  /** One bind group a pass: what a pass does not read is bound to a texture it does not write. */
  private bind(v: View, t: RenderTargets): void {
    const device = this.device!, layout = this.pipelines!.layout;
    v.depth = t.depthView; v.picture = t.opaqueColorLevel0;
    const surface = v.inputs[0].view;
    const ambient = this.occluded ? v.inputs[1].view : null;
    const specular = this.reflected ? v.inputs[v.inputs.length - 1].view : null;
    // What a pass writes must not be bound to it, so each pass gets the textures it reads and stand-ins for the rest.
    const any = ambient ?? specular!;
    const group = (label: string, four: GPUTextureView, seven: GPUTextureView): GPUBindGroup => device.createBindGroup({
      label, layout,
      entries: [
        { binding: 0, resource: { buffer: this.frame! } }, { binding: 1, resource: t.depthView! }, { binding: 2, resource: surface },
        { binding: 3, resource: { buffer: this.params! } }, { binding: 4, resource: four },
        { binding: 5, resource: ambient ?? any }, { binding: 6, resource: specular ?? any }, { binding: 7, resource: seven },
      ],
    });
    const spare = this.spare();
    const raw = v.occlusion[0]?.view ?? spare, done = v.occlusion[1]?.view ?? spare, traced = v.trace?.view ?? spare;
    v.groups = [
      group('screen occlusion', spare, spare),
      group('screen occlusion blur', raw, spare),
      group('screen reflection trace', t.opaqueColorLevel0 ?? spare, spare),
      group('screen effects composite', done, traced),
    ];
  }

  private spareView: GPUTextureView | null = null;

  /** A texel for the bindings a pass declares none of. */
  private spare(): GPUTextureView {
    return this.spareView ??= createTexture(this.device!, this.memory!, {
      label: 'screen effects unused', format: 'r8unorm', size: [1, 1], usage: GPUTextureUsage.TEXTURE_BINDING,
    }, true).createView();
  }

  private draw(encoder: GPUCommandEncoder, desc: GPURenderPassDescriptor, target: GPUTextureView, width: number, height: number, pipeline: GPURenderPipeline, group: GPUBindGroup): void {
    (desc.colorAttachments as GPURenderPassColorAttachment[])[0].view = target;
    const p = encoder.beginRenderPass(desc);
    p.setViewport(0, 0, width, height, 0, 1);
    p.setScissorRect(0, 0, width, height);
    p.setPipeline(pipeline);
    p.setBindGroup(0, group);
    p.draw(3);
    p.end();
  }

  /** The main pass of a frame of this scene (renderer.ts draws it in place of executeForwardPass). */
  readonly execute = (
    pass: ForwardPass, encoder: GPUCommandEncoder, world: StaticWorld, vis: ChunkVisibility, dyn: DynamicSet, resources: DrawResources,
    t: RenderTargets,
  ): number => {
    const on = this.claimed === t;
    // A view that runs no effect still writes the extra targets: they are its view's, and leave with it.
    const mem = on ? this.claimedMemory! : pass.volumeMemory ?? this.memory!;
    this.claimed = null;
    // A view into a texture runs the effects that asked for those views, and no other.
    const occlude = on && this.occluded !== null && (!this.claimedTexture || this.occluded.textureViews);
    const reflect = on && this.reflected !== null && (!this.claimedTexture || this.reflected.textureViews);
    const v = this.viewOf(t);
    if (v.width !== t.width || v.height !== t.height) this.allocate(v, t, mem);
    // Only the effects read the depth, and only the views that run them have one that can be read.
    if (on && (v.depth !== t.depthView || v.picture !== t.opaqueColorLevel0)) this.bind(v, t);
    pass.lineDraws = 0;
    const ms = t.sampleCount > 1, pipelines = this.pipelines!;
    const trace = reflect && pass.captureOpaque;

    // What occlusion culling keeps of the statics is drawn by now, into the same targets: the main pass loads them.
    const kept = this.culling?.begin(pass, encoder, vis, t, v.descA.colorAttachments) ?? null;
    const chunks = kept ?? world.opaqueBundles;
    const colors = v.descA.colorAttachments as GPURenderPassColorAttachment[];
    for (let k = 0; k < colors.length; k++) colors[k].loadOp = kept === null ? 'clear' : 'load';

    // Opaque and masked surfaces. The reflection trace reads their resolved colour.
    const a = v.color;
    a.view = pass.colorA.view;
    a.resolveTarget = trace && ms ? t.opaqueColorLevel0! : undefined;
    a.clearValue = pass.colorA.clearValue;
    v.descA.depthStencilAttachment = pass.depthA;
    v.descA.timestampWrites = pass.descA.timestampWrites;
    let p = encoder.beginRenderPass(v.descA);
    setSceneViewport(p, t);
    let n = 0;
    for (let i = 0; i < vis.visibleCount; i++) {
      const bundles = chunks[vis.visible[i]];
      if (bundles !== null) pass.pending[n++] = bundles[0];
    }
    executeBatched(p, pass, n);
    let triangles = encodeDraws(p, dyn.list, 0, dyn.glassStart, resources);
    p.end();

    const w = t.renderWidth, h = t.renderHeight;
    if (trace && !ms) encoder.copyTextureToTexture(pass.copySrc, pass.copyDst, pass.copySize);
    if (on) {
      if (occlude) {
        const ow = Math.ceil(w / this.occlusionScale), oh = Math.ceil(h / this.occlusionScale);
        this.draw(encoder, v.passes[0], v.occlusion[0].view, ow, oh, pipelines.occlusion!, v.groups[0]);
        this.draw(encoder, v.passes[1], v.occlusion[1].view, ow, oh, pipelines.blur!, v.groups[1]);
      }
      if (trace) this.draw(encoder, v.passes[2], v.trace!.view, Math.ceil(w / this.traceScale), Math.ceil(h / this.traceScale), pipelines.trace!, v.groups[2]);
      v.colorComposite.view = pass.colorA.view;
      const c = encoder.beginRenderPass(v.composite);
      setSceneViewport(c, t);
      c.setBindGroup(0, v.groups[3]);
      if (occlude) { c.setPipeline(pipelines.takeOcclusion!); c.draw(3); }
      if (trace) {
        const unread = !occlude && this.occluded !== null;
        c.setPipeline(unread ? pipelines.takeAlone! : pipelines.take!); c.draw(3);
        c.setPipeline(unread ? pipelines.giveAlone! : pipelines.give!); c.draw(3);
      }
      c.end();
    }

    // The background, behind everything, and the opaque lines: neither writes the extra targets.
    const after = v.colorAfter;
    after.view = pass.colorA.view;
    after.resolveTarget = ms && pass.captureOpaque ? t.opaqueColorLevel0! : undefined;
    v.descAfter.depthStencilAttachment = pass.depthB;
    const depthStore = pass.depthB.depthStoreOp;
    pass.depthB.depthStoreOp = 'store';
    p = encoder.beginRenderPass(v.descAfter);
    setSceneViewport(p, t);
    dyn.sky?.encode!(p);
    if (pass.lines !== null) pass.lineDraws += pass.lines.ops.encodeLines(pass.lines, p, 'opaque', pass.lineMask);
    p.end();
    pass.depthB.depthStoreOp = depthStore;

    if (pass.captureOpaque && !ms) encoder.copyTextureToTexture(pass.copySrc, pass.copyDst, pass.copySize);
    if (pass.glassMips !== null) executeGlassMipChain(pass.glassMips, encoder);
    if (pass.opaqueDepth) {
      const resolve = pass.depthResolve!;
      resolve.desc.timestampWrites = undefined;
      executeDepthResolve(resolve, encoder, t);
    }
    pass.water?.encode(encoder, pass, t, dyn);
    pass.volumes?.draw(encoder, t, true, pass.volumeHistoryFrames, pass.volumeMemory);

    pass.reader?.encode(encoder, t, pass);

    // Part B, as executeSplit (forward-pass.ts) draws it.
    const b = encoder.beginRenderPass(pass.descB);
    setSceneViewport(b, t);
    const bindings = pass.drawTargets;
    bindings.opaque = pass.captureOpaque ? pass.targetsGroup : null;
    bindings.glass = pass.captureOpaque ? pass.volumes?.glassGroup?.(pass.targetsView!, pass.targetsSampler!) ?? null : null;
    bindings.fade = pass.volumes?.fadeGroup?.() ?? null;
    const group = bindings.glass ?? bindings.opaque;
    if (group !== null) b.setBindGroup(3, group);
    if (!pass.skipBlended) {
      triangles += encodeDraws(b, dyn.list, dyn.glassStart, dyn.opaqueEnd, resources, bindings);
      if (pass.lines !== null) pass.lineDraws += pass.lines.ops.encodeLines(pass.lines, b, 'translucent', pass.lineMask);
      for (let i = 0; i < vis.blendCount; i++) pass.pending[i] = world.blendBundles[vis.blend[i]]![0];
      executeBatched(b, pass, vis.blendCount);
      if (vis.blendCount > 0 && group !== null) b.setBindGroup(3, group);
      triangles += encodeDraws(b, dyn.list, dyn.opaqueEnd, dyn.list.count, resources, bindings);
      if (pass.late !== null) pass.late.encode(b, t, pass.opaqueDepth);
    }
    if (pass.lines !== null) pass.lineDraws += pass.lines.ops.encodeTopLines(pass.lines, b, t, pass.lineMask, pass.skipBlended);
    b.end();
    this.culling?.end(encoder);
    return triangles;
  };
}
