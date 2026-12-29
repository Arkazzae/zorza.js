// A screen pass chain on WebGPU (SceneOptions.screen given as a list; screen-chain-plan.ts plans it, gl/screen-chain.ts
// is the WebGL 2 twin), loaded only for a scene that gives one. Passes before the temporal resolve run after the depth
// resolve, passes after it right after the resolve, both before depth of field and bloom, at render size. Passes after
// the output pass work on display colour at the view's output size: the output pass then draws into a target of the
// chain's, and one more draw puts the result on the canvas.
//
// Each view keeps its own targets (the scratch slots of the plan, the history textures and the display target) in the
// memory scope it is given: the scene's for the canvas, the view list's for a camera view. They are made the first
// frame the view runs the chain and again when the targets' size changes. A frame allocates nothing otherwise.

import fullscreen from '../../shaders/fullscreen.wgsl.ts';
import { bindGroupLayout, issueChecked, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { COUNT_NONE, record, releaseTexture, type GpuMemory, type OwnedGpuObject } from '../gpu/resources.ts';
import { createBuffer, createBufferWithData, createTexture } from '../gpu/resources-webgpu.ts';
import { FRAME_WGSL } from './material-layout.ts';
import type { ScreenPassDesc } from './hook-core.ts';
import type { PostChain } from './post-chain.ts';
import { initDepthResolve } from './post-depth-pass.ts';
import { fail } from '../core/assert.ts';
import { chainOnly, BEFORE_VOLUMES, planScreenChain, type PlannedPass, type ScreenChainPlan } from './screen-chain-plan.ts';
import { atOutputSize, chainValues, historyHolds, isLate, KeptViews, lacksMotion, PassRests, runsIn, targetSize, type ChainTemporal, type HistoryKey, type KeptView, type SceneChain } from './screen-chain-shared.ts';
import { SCREEN_DEPTH_FUNCTIONS, screenStructs, type ScreenHookDef } from './screen-hooks.ts';
import type { RenderTargets } from './targets.ts';

const FRAGMENT = 2;
/** vec4f of a pass's uniform before its sources': the view's origin, and the scene colour's rectangle. */
const HEAD = 2;
/** vec4f after its sources' of a pass that reads motion: the background's reprojection matrix. */
const MOTION = 4;

/** The vec4f of a pass's view uniform. */
const rects = (pass: PlannedPass): number => HEAD + pass.sources.length + (pass.def.effect?.motion === true ? MOTION : 0);

/**
 * An engine-owned pass's module (ScreenEffect): the bindings a hook pass has, the velocity after the inputs, then its
 * fragment stage, which declares `fs_output`.
 */
function composeEffectPass(pass: PlannedPass, source: string, motion: boolean, transparent: boolean): string {
  const def = pass.def;
  const inputs = pass.sources.map((_, k) => `@group(0) @binding(${6 + k}) var screenInput${k}: texture_2d<f32>;\n`).join('');
  return `// ---- screen pass ${pass.name}: effect ${def.name}
${FRAME_WGSL}
${fullscreen}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var sceneColor: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
${def.depth ? '@group(0) @binding(3) var screenDepth: texture_depth_2d;\n' : ''}// The view's origin, the rectangle in use of the scene colour and of each input, then the reprojection.
@group(0) @binding(4) var<uniform> post: array<vec4f, ${rects(pass)}>;
${def.blocks > 0 ? `@group(0) @binding(5) var<uniform> screenParams: array<vec4f, ${def.blocks}>;\n` : ''}${inputs}${
  motion ? `@group(0) @binding(${6 + pass.sources.length}) var velocityTex: texture_2d<f32>;\n` : ''}const TRANSPARENT: bool = ${transparent};
${source}`;
}

/** One pass's module. `transparent`: a transparent canvas's premultiplied scene colour. */
export function composeScreenPass(pass: PlannedPass, transparent: boolean): string {
  const def = pass.def, p = def.params.length > 0;
  if (def.effect !== undefined) return composeEffectPass(pass, def.effect.source, def.effect.motion, transparent);
  const straight = transparent ? 'select(vec3f(0.0), c.rgb / c.a, c.a > 0.0)' : 'c.rgb';
  const fields = def.params.map((q) => `screenParams[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  const tap = (texture: string, rect: string): string => `{
  let size = vec2f(textureDimensions(${texture}));
  return textureSampleLevel(${texture}, linearSampler, min(uv * ${rect}, ${rect} - 0.5) / size, 0.0);
}`;
  const sources = pass.sources.map((s, k) => `@group(0) @binding(${6 + k}) var screenInput${k}: texture_2d<f32>;
fn screenInputTap${k}(uv: vec2f) -> vec4f ${tap(`screenInput${k}`, `post[${HEAD + k}].xy`)}
${s.history ? `fn screenInputRead${k}(uv: vec2f) -> vec4f {
  if (post[${HEAD + k}].z == 0.0) { return vec4f(0.0); }
  let c = screenInputTap${k}(uv).rgb;
  // What is not finite (by the bits) is read as black, so it does not stay in the history.
  return vec4f(select(vec3f(0.0), c, (bitcast<vec3u>(c) & vec3u(0x7f800000u)) != vec3u(0x7f800000u)), 1.0);
}` : s.last ? `fn screenInputRead${k}(uv: vec2f) -> vec4f {
  if (post[${HEAD + k}].z == 0.0) { return vec4f(0.0); }
  let value = screenInputTap${k}(uv);
  return select(value, vec4f(0.0), any((bitcast<vec4u>(value) & vec4u(0x7f800000u)) == vec4u(0x7f800000u)));
}` : `fn screenInputRead${k}(uv: vec2f) -> vec4f { ${s.pass !== BEFORE_VOLUMES ? `return screenInputTap${k}(uv);`
    : `let c = screenInputTap${k}(uv); return vec4f(${straight}, 1.0);`} }`}`).join('\n');
  const aliases = pass.inputs.map((i) => `fn ${i.alias}At(uv: vec2f) -> vec4f { return ${
    i.kind === 'color' ? 'vec4f(sceneColorAt(uv), 1.0)' : i.kind === 'depth' ? 'vec4f(sceneDepthAt(uv), 0.0, 0.0, 1.0)' : `screenInputRead${i.source}(uv)`
  }; }`).join('\n');
  // A pass with its own target takes the scene colour through a filtered tap (its target may be smaller) and writes
  // straight colour; one that writes the scene keeps the texel and its coverage.
  const body = pass.writesColor
    ? `  var c = textureLoad(sceneColor, vec2i(v.position.xy), 0);
${def.distort ? '  c = sceneTap(distort(hc));\n' : ''}`
    : `  let c = sceneTap(${def.distort ? 'distort(hc)' : 'v.uv'});
`;
  const typed = def.textures ?? [];
  const at = 6 + pass.sources.length;
  const textures = typed.length === 0 ? '' : `${typed.map((t, k) => `@group(0) @binding(${at + k}) var ${t.name}: ${t.dimension === '3d' ? 'texture_3d<f32>' : 'texture_2d_array<f32>'};\n`).join('')}@group(0) @binding(${at + typed.length}) var screenSampler: sampler;\n`;
  return `// ---- screen pass ${pass.name}: hook ${def.name}
${FRAME_WGSL}
${fullscreen}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var sceneColor: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
${def.depth ? '@group(0) @binding(3) var screenDepth: texture_depth_2d;\n' : ''}// The view's origin in output pixels, then the rectangle in use of each texture read.
@group(0) @binding(4) var<uniform> post: array<vec4f, ${HEAD + pass.sources.length}>;
${p ? `@group(0) @binding(5) var<uniform> screenParams: array<vec4f, ${def.blocks}>;\n` : ''}${screenStructs(def.params)}
fn sceneTap(uv: vec2f) -> vec4f ${tap('sceneColor', 'post[1].xy')}
fn sceneColorAt(uv: vec2f) -> vec3f {
  let c = sceneTap(uv);
  return ${straight};
}
${def.depth ? SCREEN_DEPTH_FUNCTIONS : ''}
${sources}
${textures}${aliases}
fn screenHookIn(v: FullscreenOut) -> ScreenHookIn {
  return ScreenHookIn(v.uv, post[0].xy + v.uv * frame.output.xy, frame.output.xy, frame.time.x${p ? `, ScreenHookParams(${fields.join(', ')})` : ''});
}

${def.wgsl}

@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let hc = screenHookIn(v);
${body}  var hdr = ${straight};
${def.four ? `  return ${def.display ? 'display' : 'grade'}(hc, ${def.display && def.grade ? 'grade(hc, hdr)' : 'hdr'});` : `${def.grade ? '  hdr = grade(hc, hdr);\n' : ''}${def.display ? '  hdr = display(hc, hdr);\n' : ''}  return ${
    pass.writesColor ? `vec4f(hdr${transparent ? ' * c.a' : ''}, c.a)` : 'vec4f(hdr, 1.0)'};`}
}
`;
}

/** The renderer whose targets hold the pictures before the volumes (renderer.ts Renderer). */
interface PictureOwner {
  readonly mem: GpuMemory;
  readonly hdrTargets: RenderTargets;
  readonly displayTargets: RenderTargets | null;
}

/**
 * Releases the canvas's opaque picture with the scene whose passes read it. A frame that needs it again, for glass or
 * another scene's passes, makes it again (targets.ts ensureOpaqueColor); a view's goes with its list.
 */
function releasePictureWith(mem: GpuMemory, owner: PictureOwner): void {
  record(mem, {
    label: 'screen chain picture', destroy: () => {
      for (const t of [owner.hdrTargets, owner.displayTargets]) {
        if (t === null || t.opaqueColor === null) continue;
        releaseTexture(owner.mem, t.opaqueColor);
        t.opaqueColor = null; t.opaqueColorView = null; t.opaqueColorLevel0 = null; t.glassMips = null; t.opaqueColorBytes = 0;
      }
    },
  } as OwnedGpuObject, COUNT_NONE, 0);
}

/** The draw that puts the chain's display target on the canvas, texel for texel. */
const BLIT = `${fullscreen}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var nearest: sampler;
@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  return textureSampleLevel(source, nearest, v.uv, 0.0);
}
`;

/** What a chain reads of a camera view's destination (renderer.ts ViewDestination). */
interface ChainDestination {
  readonly x: number;
  readonly y: number;
  readonly texture: GPUTexture | null;
  readonly fresh?: boolean;
}

/** Where one view draws this frame, reused. */
interface ChainFrame {
  /** The view's origin in output pixels. */
  x: number;
  y: number;
  frame: number;
  camera: object;
  cuts: number;
  /** With a temporal resolve running, the view's record finds this frame continuous with its last (historyHolds). */
  continuous: boolean;
  /** The view was cut or made this frame. */
  fresh: boolean;
  intoTexture: boolean;
  /** The view's temporal resolve when it runs this frame (taa-frame.ts), else null. */
  temporal?: (ChainTemporal & { readonly velocityView: GPUTextureView | null }) | null;
}

/** One view's chain for the frame (post-chain.ts executePost and renderer.ts call it). */
export interface ChainRun {
  /** The passes before (`after` false) or after the temporal resolve. */
  encode(encoder: GPUCommandEncoder, t: RenderTargets, after: boolean): void;
  /** What the output pass draws into when the view has passes after it, else null. */
  display: GPUTextureView | null;
  /**
   * The passes after the output pass, then the result into `target`: the view's rectangle of it, cleared first or
   * loaded, or the whole (`rect` undefined).
   */
  finish(encoder: GPUCommandEncoder, t: RenderTargets, target: GPUTextureView, rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly clear: boolean }): void;
}

export interface ScreenChain extends SceneChain {
  /** zorzajs/pass-times while it measures: the timestampWrites of pass `index` (pass-times-webgpu.ts). */
  timing: ((index: number) => GPURenderPassTimestampWrites | undefined) | null;
  /**
   * Asks the view's targets for what its passes copy, before they are sized; returns whether the passes read depth.
   * `intoTexture`: the view draws into a texture.
   */
  claim(t: RenderTargets, intoTexture: boolean): boolean;
  /** Whether a pass that runs reads 'beforeVolumes', so the forward pass keeps its opaque picture. */
  keepsPicture(intoTexture: boolean): boolean;
  /**
   * The chain for this frame of the view that draws with `t`, its own made in `mem`. `dest` is where a camera view
   * draws, `continuous` whether its record finds this frame continuous with its last (historyHolds).
   */
  begin(
    t: RenderTargets, mem: GpuMemory, dest: ChainDestination | undefined, frame: number, camera: object, cuts: number,
    continuous: boolean, temporal: ChainFrame['temporal'],
  ): ChainRun;
  /** Writes the parameters changed since the last frame; returns the bytes. */
  upload(): number;
}

interface Target {
  texture: GPUTexture;
  view: GPUTextureView;
  width: number;
  height: number;
}

interface PassState {
  readonly uniform: GPUBuffer;
  readonly data: Float32Array;
  dirty: boolean;
  /** One bind group for each turn of the view's own pairs, and for each of the kept ones beside it (turn). */
  readonly groups: GPUBindGroup[];
  readonly color: GPURenderPassColorAttachment;
  readonly desc: GPURenderPassDescriptor;
  /** Clears the pass's own target on a frame a motion pass is left out: zero is no motion. */
  readonly clear: GPURenderPassDescriptor;
}

/** A view's targets and bindings. */
class ViewState implements ChainRun {
  width = 0; height = 0; canvasWidth = 0; canvasHeight = 0;
  scene: GPUTextureView | null = null;
  depth: GPUTextureView | null = null;
  slots: (Target | null)[] = [];
  /** The two textures of each pass that has a pair. */
  histories: (readonly Target[] | null)[] = [];
  /** The store of this view's kept passes, or null in a chain that keeps none. */
  kept: KeptView<Target> | null = null;
  screen: Target | null = null;
  display: GPUTextureView | null = null;
  readonly passes: PassState[] = [];
  blit: GPUBindGroup | null = null;
  parity = 0;
  holds = false;
  intoTexture = false;
  temporal: ChainFrame['temporal'] = null;
  velocity: GPUTextureView | null = null;
  /** The forward pass's opaque picture the passes are bound to (input 'beforeVolumes'). */
  private picture: GPUTextureView | null = null;
  /** Used width and height of each pass's own target this frame, and the last frame's (history). */
  readonly used: Int32Array;
  readonly before: Int32Array;
  /** PassRests.count of each pass at the last frame this view ran it, and at the last clear of each of its textures. */
  readonly seen: Uint32Array;
  readonly cleared: Uint32Array;
  readonly key: HistoryKey = { frame: -1, camera: null, cuts: 0 };
  readonly copySource = { texture: undefined as unknown as GPUTexture };
  readonly copyTarget = { texture: undefined as unknown as GPUTexture };
  readonly copySize = { width: 1, height: 1, depthOrArrayLayers: 1 };

  readonly chain: Chain;
  readonly mem: GpuMemory;

  constructor(chain: Chain, mem: GpuMemory) {
    this.chain = chain;
    this.mem = mem;
    this.used = new Int32Array(chain.plan.passes.length * 2);
    this.before = new Int32Array(chain.plan.passes.length * 2);
    this.seen = new Uint32Array(chain.plan.passes.length);
    this.cleared = new Uint32Array(chain.plan.passes.length * 2);
  }

  release(): void {
    const mem = this.mem;
    for (const s of this.slots) if (s !== null) releaseTexture(mem, s.texture);
    for (const [i, h] of this.histories.entries()) if (h !== null && !this.chain.plan.passes[i].keep) for (const x of h) releaseTexture(mem, x.texture);
    if (this.screen !== null) releaseTexture(mem, this.screen.texture);
    this.slots = []; this.histories = []; this.screen = null; this.display = null; this.blit = null;
    this.cleared.fill(0);
    for (const p of this.passes) p.groups.length = 0;
  }

  encode(encoder: GPUCommandEncoder, t: RenderTargets, after: boolean): void {
    const passes = this.chain.plan.passes, stage = after ? 'after-temporal' : 'before-temporal';
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i];
      if (p.stage !== stage || !runsIn(p, this.intoTexture)) continue;
      if (this.chain.rests.off[i] !== 0) { this.rest(encoder, i); continue; }
      if (lacksMotion(p, this.temporal ?? null)) {
        // Its readers must not see an earlier frame's motion. A pass on the scene colour just leaves it as it is.
        if (!p.writesColor) this.clear(encoder, i);
        continue;
      }
      if (p.def.effect?.motion === true) this.chain.reprojection(this.passes[i], p, this.temporal!.reproject);
      this.draw(encoder, t, i);
    }
  }

  /** Which of its textures pass `i` draws this frame: 0, or the turn of a pair. */
  private turn(i: number): number {
    const p = this.chain.plan.passes[i];
    return !p.pair ? 0 : p.keep ? this.kept!.parity : this.parity;
  }

  private clear(encoder: GPUCommandEncoder, i: number): void {
    const p = this.chain.plan.passes[i];
    this.passes[i].color.view = p.pair ? this.histories[i]![this.turn(i)].view : this.slots[p.slot]!.view;
    encoder.beginRenderPass(this.passes[i].clear).end();
  }

  /**
   * A resting pass: what reads it this frame finds its output cleared, once for a target of its own, every frame for
   * a slot another pass draws into in between.
   */
  private rest(encoder: GPUCommandEncoder, i: number): void {
    const rests = this.chain.rests, at = i * 2 + this.turn(i);
    if (this.chain.plan.passes[i].writesColor || (rests.shared[i] === 0 && this.cleared[at] === rests.count[i])) return;
    if (!rests.read(i, this.intoTexture)) return;
    this.cleared[at] = rests.count[i];
    this.clear(encoder, i);
  }

  draw(encoder: GPUCommandEncoder, t: RenderTargets, i: number): void {
    // The forward pass makes opaqueColor in the frame, and again after a resize: bound here, before the first pass.
    if (this.chain.plan.beforeVolumes && this.picture !== t.opaqueColorLevel0) {
      this.picture = t.opaqueColorLevel0;
      this.chain.bind(this, t);
    }
    const pass = this.chain.plan.passes[i], state = this.passes[i], late = pass.stage === 'after-output';
    const full = atOutputSize(pass, this.temporal ?? null);
    const rw = full ? t.canvasWidth : t.renderWidth, rh = full ? t.canvasHeight : t.renderHeight;
    let w = rw, h = rh;
    if (pass.writesColor) {
      this.copySource.texture = late ? this.screen!.texture : t.scene!;
      this.copyTarget.texture = this.slots[pass.copySlot]!.texture;
      this.copySize.width = rw; this.copySize.height = rh;
      encoder.copyTextureToTexture(this.copySource, this.copyTarget, this.copySize);
      state.color.view = late ? this.screen!.view : t.sceneView!;
    } else {
      w = this.used[i * 2]; h = this.used[i * 2 + 1];
      state.color.view = pass.pair ? this.histories[i]![pass.keep ? this.kept!.parity : this.parity].view : this.slots[pass.slot]!.view;
      if (pass.keep) this.kept!.written[i] = this.chain.rests.count[i];
    }
    state.desc.timestampWrites = this.chain.timing?.(i);
    const p = encoder.beginRenderPass(state.desc);
    p.setViewport(0, 0, w, h, 0, 1);
    p.setScissorRect(0, 0, w, h);
    p.setPipeline(this.chain.pipelines[i]);
    p.setBindGroup(0, state.groups[this.parity | ((this.kept?.parity ?? 0) << 1)]);
    p.draw(3);
    p.end();
  }

  finish(encoder: GPUCommandEncoder, t: RenderTargets, target: GPUTextureView, rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly clear: boolean }): void {
    const passes = this.chain.plan.passes;
    for (let i = 0; i < passes.length; i++) {
      if (passes[i].stage !== 'after-output') continue;
      if (this.chain.rests.off[i] !== 0) this.rest(encoder, i);
      else this.draw(encoder, t, i);
    }
    const color = this.chain.blitColor;
    color.view = target;
    color.loadOp = rect !== undefined && !rect.clear ? 'load' : 'clear';
    const p = encoder.beginRenderPass(this.chain.blitDesc);
    if (rect !== undefined) {
      p.setViewport(rect.x, rect.y, rect.width, rect.height, 0, 1);
      p.setScissorRect(rect.x, rect.y, rect.width, rect.height);
    }
    p.setPipeline(this.chain.blit!);
    p.setBindGroup(0, this.blit!);
    p.draw(3);
    p.end();
  }
}

/** What the chain is made of once its pipelines are compiled: shared by its views. */
class Chain implements ScreenChain {
  timing: ScreenChain['timing'] = null;
  readonly rests: PassRests;
  private readonly at: ChainFrame = {
    x: 0, y: 0, frame: 0, camera: null as unknown as object, cuts: 0, continuous: false, fresh: false, intoTexture: false,
  };
  readonly views = new WeakMap<RenderTargets, ViewState>();
  private readonly keeps: KeptViews<Target> | null;
  private readonly sceneMem: GpuMemory;
  readonly blitColor: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 },
  };
  readonly blitDesc: GPURenderPassDescriptor = { label: 'screen chain blit', colorAttachments: [this.blitColor] };
  readonly params: (GPUBuffer | null)[];
  readonly linear: GPUSampler;
  readonly nearest: GPUSampler;
  /** What typed textures are sampled with: linear between texels and levels, clamped. */
  private readonly typed: GPUSampler;
  /** Per pass: the typed textures of its hook, made here or by the scene's upload before. */
  private readonly textures: readonly (readonly GPUTexture[])[];
  private readonly size = new Int32Array(2);

  readonly device: GPUDevice;
  readonly plan: ScreenChainPlan;
  readonly frameBuffer: GPUBuffer;
  readonly pipelines: readonly GPURenderPipeline[];
  private readonly layouts: readonly GPUBindGroupLayout[];
  private readonly formats: readonly GPUTextureFormat[];
  readonly blit: GPURenderPipeline | null;
  private readonly blitLayout: GPUBindGroupLayout | null;
  private readonly colorFormat: GPUTextureFormat;
  private readonly canvasFormat: GPUTextureFormat;

  constructor(device: GPUDevice, mem: GpuMemory, plan: ScreenChainPlan, made: Compiled, frameBuffer: GPUBuffer) {
    this.textures = plan.passes.map((p) => (p.textures ?? []).map((d) => d.texels!.make(device, mem, d) as GPUTexture));
    this.sceneMem = mem;
    this.keeps = plan.passes.some((p) => p.keep) ? new KeptViews(plan.passes.length) : null;
    this.rests = new PassRests(plan);
    this.device = device;
    this.plan = plan;
    this.frameBuffer = frameBuffer;
    this.pipelines = made.pipelines;
    this.layouts = made.layouts;
    this.formats = made.formats;
    this.blit = made.blit;
    this.blitLayout = made.blitLayout;
    this.colorFormat = made.colorFormat;
    this.canvasFormat = made.canvasFormat;
    if (made.transparent) this.blitColor.clearValue = { r: 0, g: 0, b: 0, a: 0 };
    this.params = plan.passes.map((p) => {
      p.values.dirty = false;
      return p.def.blocks === 0 ? null : createBufferWithData(device, mem, `screen.${p.name}.params`, p.values.data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    });
    this.linear = device.createSampler({ label: 'screen chain', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    this.nearest = device.createSampler({ label: 'screen chain blit' });
    plan.inputs?.make(device, mem, frameBuffer);
    this.typed = device.createSampler({
      label: 'screen chain typed', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge',
    });
  }

  values(name: string): ReturnType<SceneChain['values']> {
    return chainValues(this.plan, name);
  }

  upload(): number {
    let bytes = this.plan.inputs?.upload() ?? 0;
    for (let i = 0; i < this.params.length; i++) {
      const values = this.plan.passes[i].values, buffer = this.params[i];
      if (!values.dirty) continue;
      if (buffer !== null) { this.device.queue.writeBuffer(buffer, 0, values.data); bytes += values.data.byteLength; }
      values.dirty = false;
    }
    return bytes;
  }

  claim(t: RenderTargets, intoTexture: boolean): boolean {
    if (this.plan.copiesColor && !t.sceneCopy) {
      t.sceneCopy = true;
      t.canvasWidth = 0;
    }
    // The targets are made for every pass, resting or not, so that waking one makes none.
    if ((intoTexture ? this.plan.textureDepth : this.plan.needsDepth) && !t.depthReadable) {
      t.depthReadable = true;
      t.canvasWidth = 0;
    }
    return this.rests.depth(intoTexture);
  }

  keepsPicture(intoTexture: boolean): boolean {
    return this.rests.picture(intoTexture);
  }

  begin(
    t: RenderTargets, mem: GpuMemory, dest: ChainDestination | undefined, frame: number, camera: object, cuts: number,
    continuous: boolean, temporal: ChainFrame['temporal'],
  ): ChainRun {
    const at = this.at;
    at.x = dest?.x ?? 0; at.y = dest?.y ?? 0; at.frame = frame; at.camera = camera; at.cuts = cuts;
    at.continuous = continuous; at.fresh = dest?.fresh === true; at.intoTexture = dest !== undefined && dest.texture !== null; at.temporal = temporal;
    this.plan.inputs?.claim(t, mem, at.intoTexture);
    let v = this.views.get(t);
    if (v === undefined) { v = new ViewState(this, mem); this.views.set(t, v); }
    // Null while every pass that reads it rests and nothing else asks for the depth: they are bound once it is there.
    const depth = this.plan.needsDepth ? t.sceneDepthView : null;
    // A view's targets draw into a texture or into the canvas, for as long as they live.
    v.intoTexture = at.intoTexture;
    v.temporal = at.temporal ?? null;
    const velocity = v.temporal?.velocityView ?? null;
    let made = false;
    // A view's targets keep their place among the views for as long as the list does, the canvas's for the scene.
    const kept = this.keeps === null ? null : this.keeps.next(frame, at.intoTexture);
    if (v.kept !== kept || v.width !== t.width || v.height !== t.height || v.canvasWidth !== t.canvasWidth || v.canvasHeight !== t.canvasHeight) {
      v.kept = kept;
      this.allocate(v, t);
      made = true;
    }
    if (made || v.scene !== t.sceneView || v.depth !== depth || v.velocity !== velocity) {
      v.scene = t.sceneView; v.depth = depth; v.velocity = velocity;
      this.bind(v, t);
    }
    v.holds = historyHolds(v.key, at.frame, at.camera, at.cuts, at.continuous) && !made && !at.fresh;
    // Kept textures outlive a view's targets, so their turn is the store's; the view's own pairs take turns with it.
    v.parity ^= 1;
    if (kept !== null) kept.parity ^= 1;
    this.uniforms(v, t, at);
    v.display = this.rests.late && v.screen !== null ? v.screen.view : null;
    return v;
  }

  /** Makes the view's targets for the sizes of `t`, releasing those it had. */
  private allocate(v: ViewState, t: RenderTargets): void {
    v.release();
    v.width = t.width; v.height = t.height; v.canvasWidth = t.canvasWidth; v.canvasHeight = t.canvasHeight;
    const { device } = this, mem = v.mem, plan = this.plan, size = this.size;
    const make = (label: string, format: GPUTextureFormat, width: number, height: number, copy: number, into = mem): Target => {
      const texture = createTexture(device, into, {
        label, size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | copy,
      }, true);
      return { texture, view: texture.createView(), width, height };
    };
    // Only what the view runs: a view into a texture leaves out the passes that did not opt in.
    const needed = new Set<number>();
    for (const p of plan.passes) if (runsIn(p, v.intoTexture)) needed.add(p.writesColor ? p.copySlot : p.slot);
    v.slots = plan.slots.map((s, i) => {
      if (!needed.has(i)) return null;
      targetSize(s, s.display ? t.canvasWidth : t.width, s.display ? t.canvasHeight : t.height, size, 0);
      const format = s.format !== 'color' ? s.format : s.display ? this.canvasFormat : this.colorFormat;
      return make(`screen chain ${i}`, format, size[0], size[1], GPUTextureUsage.COPY_DST);
    });
    v.histories = plan.passes.map((p, i) => {
      if (!p.pair || !runsIn(p, v.intoTexture)) return null;
      const late = p.stage === 'after-output';
      targetSize(p, late ? t.canvasWidth : t.width, late ? t.canvasHeight : t.height, size, 0);
      const one = (into?: GpuMemory): Target => make(`screen history ${p.name}`, this.formats[i], size[0], size[1], 0, into);
      return p.keep ? v.kept!.pairs[i] ??= [one(this.sceneMem), one(this.sceneMem)] : [one(), one()];
    });
    if (plan.afterOutput && !v.intoTexture) {
      v.screen = make('screen chain display', this.canvasFormat, t.canvasWidth, t.canvasHeight, GPUTextureUsage.COPY_SRC);
    }
  }

  bind(v: ViewState, t: RenderTargets): void {
    const { device, plan } = this;
    for (const [i, pass] of plan.passes.entries()) {
      let state = v.passes[i];
      if (state === undefined) {
        const data = new Float32Array(rects(pass) * 4);
        const color: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: pass.writesColor ? 'load' : 'clear', storeOp: 'store' };
        state = v.passes[i] = {
          uniform: createBuffer(device, v.mem, `screen.${pass.name}.view`, data.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
          data, dirty: true, groups: [], color, desc: { label: `screen pass ${pass.name}`, colorAttachments: [color] },
          clear: { label: `screen clear ${pass.name}`, colorAttachments: [color] },
        };
      }
      const motion = pass.def.effect?.motion === true;
      if (!runsIn(pass, v.intoTexture) || (motion && v.velocity === null) || (pass.def.depth && v.depth === null)) continue;
      // Made by the frame's forward pass, after begin: the pass is bound as it is drawn (draw).
      if (t.opaqueColorLevel0 === null && pass.sources.some((s) => s.pass === BEFORE_VOLUMES)) continue;
      const colorView = pass.writesColor ? v.slots[pass.copySlot]!.view : pass.stage === 'after-output' ? v.screen!.view : t.sceneView!;
      for (let turn = 0; turn < (v.kept === null ? 2 : 4); turn++) {
        const entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: this.frameBuffer } }, { binding: 1, resource: colorView }, { binding: 2, resource: this.linear },
          { binding: 4, resource: { buffer: state.uniform } },
        ];
        if (pass.def.depth) entries.push({ binding: 3, resource: v.depth! });
        const params = this.params[i];
        if (params !== null) entries.push({ binding: 5, resource: { buffer: params } });
        for (const [k, s] of pass.sources.entries()) {
          const source = plan.passes[s.pass];
          // The picture before the volumes is the forward pass's; its own history is the other texture of the pair; an
          // earlier pass's output is the one just drawn. Of a pair, a read a frame late takes the other texture.
          const view = s.pass === BEFORE_VOLUMES ? t.opaqueColorLevel0!
            : source.pair ? v.histories[s.pass]![((source.keep ? turn >> 1 : turn) & 1) ^ (isLate(s) ? 1 : 0)].view : v.slots[source.slot]!.view;
          entries.push({ binding: 6 + k, resource: view });
        }
        if (motion) entries.push({ binding: 6 + pass.sources.length, resource: v.velocity! });
        const bound = this.textures[i], at = 6 + pass.sources.length;
        // A typed texture's views are of its own shape (zorzajs/texels).
        for (const [k, texture] of bound.entries()) entries.push({ binding: at + k, resource: texture.createView() });
        if (bound.length > 0) entries.push({ binding: at + bound.length, resource: this.typed });
        state.groups[turn] = device.createBindGroup({ label: `screen pass ${pass.name}`, layout: this.layouts[i], entries });
      }
    }
    if (v.screen !== null) {
      v.blit = device.createBindGroup({
        label: 'screen chain blit', layout: this.blitLayout!,
        entries: [{ binding: 0, resource: v.screen!.view }, { binding: 1, resource: this.nearest }],
      });
    }
  }

  /** A motion pass's reprojection, which the temporal resolve has set by the time the pass is encoded. */
  reprojection(state: PassState, pass: PlannedPass, reproject: Float32Array): void {
    const at = (HEAD + pass.sources.length) * 4;
    state.data.set(reproject, at);
    this.device.queue.writeBuffer(state.uniform, at * 4, state.data.buffer, at * 4, MOTION * 16);
  }

  /** The sizes in use this frame, and each pass's uniform where they changed. */
  private uniforms(v: ViewState, t: RenderTargets, at: ChainFrame): void {
    const passes = this.plan.passes, used = v.used;
    v.before.set(used);
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i];
      if (p.writesColor) continue;
      const full = atOutputSize(p, v.temporal ?? null);
      targetSize(p, full ? t.canvasWidth : t.renderWidth, full ? t.canvasHeight : t.renderHeight, used, i * 2);
    }
    for (let i = 0; i < passes.length; i++) {
      if (!runsIn(passes[i], v.intoTexture)) continue;
      const pass = passes[i], state = v.passes[i], full = atOutputSize(pass, v.temporal ?? null), data = state.data;
      put(state, 0, at.x); put(state, 1, at.y);
      put(state, 4, full ? t.canvasWidth : t.renderWidth); put(state, 5, full ? t.canvasHeight : t.renderHeight);
      for (let k = 0; k < pass.sources.length; k++) {
        const s = pass.sources[k], j = (HEAD + k) * 4, late = isLate(s);
        // A kept output has a fixed size and is there whenever it was ever drawn.
        const stays = late && passes[s.pass].keep, size = late && !stays ? v.before : used;
        // The picture before the volumes is at render size, whatever the passes work at.
        const before = s.pass === BEFORE_VOLUMES;
        put(state, j, before ? t.renderWidth : size[s.pass * 2]); put(state, j + 1, before ? t.renderHeight : size[s.pass * 2 + 1]);
        // Nothing of a resting pass is read, nor anything it drew before it last rested.
        const count = this.rests.count[s.pass], drawn = stays ? v.kept!.written[s.pass] === count : v.holds && v.seen[s.pass] === count;
        put(state, j + 2, late && drawn && this.rests.off[s.pass] === 0 ? 1 : 0);
      }
      if (!state.dirty) continue;
      state.dirty = false;
      this.device.queue.writeBuffer(state.uniform, 0, data.buffer, 0, data.byteLength);
    }
    for (let i = 0; i < passes.length; i++) if (this.rests.off[i] === 0) v.seen[i] = this.rests.count[i];
  }
}

function put(state: PassState, i: number, value: number): void {
  if (state.data[i] !== value) { state.data[i] = value; state.dirty = true; }
}

interface Compiled {
  readonly pipelines: readonly GPURenderPipeline[];
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly formats: readonly GPUTextureFormat[];
  readonly blit: GPURenderPipeline | null;
  readonly blitLayout: GPUBindGroupLayout | null;
  readonly colorFormat: GPUTextureFormat;
  readonly canvasFormat: GPUTextureFormat;
  readonly transparent: boolean;
}

/**
 * Plans a scene's list of passes (load time; screen-chain-plan.ts) on `device`'s limits, its hooks registered in
 * `hooks`. Null when every pass is left out here.
 */
export async function planSceneChain(
  device: GPUDevice, passes: readonly ScreenPassDesc[], fogSpace: string | null, engineNames: ReadonlySet<string>,
  hooks: Map<string, ScreenHookDef>, check: Parameters<typeof planScreenChain>[3], velocity: boolean,
  splits = false,
): Promise<ScreenChainPlan | null> {
  const plan = await planScreenChain(passes, {
    engineNames, fogSpace, maxTextures: device.limits.maxSampledTexturesPerShaderStage ?? 16,
    floatTargets: true, maxSize: device.limits.maxTextureDimension2D ?? 8192, velocity, splits,
  }, hooks, check);
  if (plan.passes.some((p) => p.def.effect?.forward !== undefined)) return planForward(device, plan, fogSpace, splits);
  return plan.passes.length > 0 ? plan : null;
}

/** Takes the effects inside the main pass out of the chain's passes and makes what draws them. */
async function planForward(device: GPUDevice, plan: ScreenChainPlan, fogSpace: string | null, splits: boolean): Promise<ScreenChainPlan | null> {
  const { ScreenInputs } = await import('./screen-inputs.ts');
  const rest = chainOnly(plan);
  const found = plan.passes.filter((p) => p.def.effect?.forward !== undefined);
  const effects = [];
  for (const p of found) {
    const forward = p.def.effect!.forward!, where = `screen pass ${p.name}`;
    if (found.some((other) => other !== p && other.def.effect!.forward!.kind === forward.kind)) fail(`${where}: one scene takes one ${forward.kind} effect`);
    const reason = fogSpace === 'srgb' ? 'a scene with display-space fog keeps no linear light to work on'
      : !splits ? "it splits the main pass after the opaque surfaces, which this tier does not (opaqueColor 'previous')"
        : null;
    if (reason === null) effects.push({ name: p.name, effect: forward, values: p.values, textureViews: p.textureViews });
    else if (!p.skippable) fail(`${where}: ${reason} (compat: 'skip' leaves the effect out)`);
  }
  if (effects.length === 0 && rest.passes.length === 0) return null;
  const hdr: GPUTextureFormat = device.features.has('rg11b10ufloat-renderable') ? 'rg11b10ufloat' : 'rgba16float';
  const inputs = effects.length > 0 ? new ScreenInputs(effects, hdr) : null;
  return {
    ...rest, needsDepth: rest.needsDepth || effects.length > 0,
    textureViews: rest.textureViews || effects.some((e) => e.textureViews),
    textureDepth: rest.textureDepth || effects.some((e) => e.textureViews),
    ...(inputs === null ? {} : { inputs, frame: inputs.frameSet }),
  };
}

/**
 * Compiles every pass's pipeline (load time), and the depth resolve a multisampled frame's passes need; the returned
 * function makes a scene's chain over its parameter buffers and the engine's frame uniform, in `mem`.
 */
export async function compileSceneChain(
  cache: PipelineCache, plan: ScreenChainPlan, colorFormat: GPUTextureFormat, canvasFormat: GPUTextureFormat, transparent: boolean,
  post: PostChain, samples: number,
): Promise<(mem: GpuMemory, frameBuffer: GPUBuffer, owner?: PictureOwner) => ScreenChain> {
  if (plan.needsDepth && samples > 1 && post.depth === null) post.depth = await initDepthResolve(cache);
  const effects = plan.inputs === undefined ? null : issueChecked(cache, () => plan.inputs!.compile(cache, colorFormat, samples));
  const [maker] = await Promise.all([issueChecked(cache, () => screenChainPipelines(cache, plan, colorFormat, canvasFormat, transparent)), effects]);
  return maker;
}

/**
 * Compiles every pass's pipeline (load time); the returned function makes a scene's chain over its parameter buffers
 * and the engine's frame uniform, in `mem`.
 */
export async function screenChainPipelines(
  cache: PipelineCache, plan: ScreenChainPlan, colorFormat: GPUTextureFormat, canvasFormat: GPUTextureFormat, transparent: boolean,
): Promise<(mem: GpuMemory, frameBuffer: GPUBuffer, owner?: PictureOwner) => ScreenChain> {
  const layouts: GPUBindGroupLayout[] = [], formats: GPUTextureFormat[] = [];
  const compiling = plan.passes.map((pass, i) => {
    const late = pass.stage === 'after-output', def = pass.def;
    const format = pass.format !== 'color' ? pass.format : late ? canvasFormat : colorFormat;
    formats[i] = format;
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 4, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    ];
    if (def.depth) entries.push({ binding: 3, visibility: FRAGMENT, texture: { sampleType: 'depth' } });
    if (def.blocks > 0) entries.push({ binding: 5, visibility: FRAGMENT, buffer: { type: 'uniform' } });
    const motion = def.effect?.motion === true;
    if (motion) entries.push({ binding: 6 + pass.sources.length, visibility: FRAGMENT, texture: { sampleType: 'float' } });
    for (let k = 0; k < pass.sources.length; k++) entries.push({ binding: 6 + k, visibility: FRAGMENT, texture: { sampleType: 'float' } });
    const typed = def.textures ?? [], at = 6 + pass.sources.length;
    for (const [k, t] of typed.entries()) entries.push({ binding: at + k, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: t.dimension } });
    if (typed.length > 0) entries.push({ binding: at + typed.length, visibility: FRAGMENT, sampler: { type: 'filtering' } });
    const key = `screen.chain.${def.depth ? 'd' : ''}${def.blocks > 0 ? 'p' : ''}${motion ? 'v' : ''}${pass.sources.length}${typed.map((t) => `.${t.dimension}`).join('')}`;
    layouts[i] = bindGroupLayout(cache, key, entries);
    // Everything the module's text depends on besides the hook, which keeps its name's source for the engine's life.
    const signature = `${def.name}.${def.depth}.${pass.writesColor}.${pass.sources.map((s) => (s.last ? 2 : Number(s.history))).join('')}.`
      + `${pass.inputs.map((x) => `${x.alias}=${x.kind}${x.source}`).join(',')}.${typed.map((t) => `${t.name}=${t.dimension}`).join(',')}.${transparent}`;
    const module = shaderModule(cache, `screen.chain.${signature}`, composeScreenPass(pass, transparent));
    return renderPipeline(cache, `screen.chain.${signature}.${format}`, {
      layout: pipelineLayout(cache, key, [layouts[i]]),
      vertex: { module, entryPoint: 'vs_fullscreen' },
      fragment: { module, entryPoint: 'fs_output', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
  });
  let blit: Promise<GPURenderPipeline> | null = null, blitLayout: GPUBindGroupLayout | null = null;
  if (plan.afterOutput) {
    const module = shaderModule(cache, 'screen.chain.blit', BLIT);
    const layout = blitLayout = bindGroupLayout(cache, 'screen.chain.blit', [
      { binding: 0, visibility: FRAGMENT, texture: { sampleType: 'float' } }, { binding: 1, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    ]);
    blit = renderPipeline(cache, `screen.chain.blit.${canvasFormat}`, {
      layout: pipelineLayout(cache, 'screen.chain.blit', [layout]),
      vertex: { module, entryPoint: 'vs_fullscreen' },
      fragment: { module, entryPoint: 'fs_output', targets: [{ format: canvasFormat }] },
      primitive: { topology: 'triangle-list' },
    });
  }
  const made: Compiled = {
    pipelines: await Promise.all(compiling), blit: await blit, blitLayout, layouts, formats, colorFormat, canvasFormat, transparent,
  };
  return (mem, frameBuffer, owner) => {
    if (plan.beforeVolumes && owner !== undefined) releasePictureWith(mem, owner);
    return new Chain(cache.device, mem, plan, made, frameBuffer);
  };
}
