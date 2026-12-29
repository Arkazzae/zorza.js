// The WebGPU side of 3D points and lines (lines.ts, shaders/lines.wgsl.ts): the pipelines a scene's line sets draw
// with, compiled while the scene loads, and per set its records (two instance buffers), its block (world matrix and
// size) and a bind group. The draws are encoded in the main pass after the opaque and masked surfaces and before the
// blended ones (forward-pass.ts, the early hook): opaque sets first, writing depth, then translucent ones, which test
// depth but do not write it. Every set's records are drawn as 4-vertex strips, one instance a record.
//
// What the renderer gives (LineTarget) is all the module reads of it: the scene's colour format and sample count, its
// frame bind group (group 0: the frame block), its memory scope, its fog and the hooks its sets may name. A frame
// allocates nothing; update() replaces a set's buffers only when its records outgrow them.
//
// A set may name one of the scene's line hooks (SceneOptions.lineHooks; line-hooks.ts): it then draws with that hook's
// pipelines, compiled with the others while the scene loads, and binds its hook block at group 1 binding 1 besides its
// own block. Sets without a hook draw with the line module and layout as they did.

import { checkSceneOpen } from './backend.ts';
import linesWgsl, { POINT_ATTRIBUTES, SEGMENT_ATTRIBUTES } from '../../shaders/lines.wgsl.ts';
import { fail } from '../core/assert.ts';
import { admits, ALL_VISIBILITY, checkVisibilityBits } from '../scene-contract/views.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { release, type GpuMemory } from '../gpu/resources.ts';
import { createBuffer, replaceBuffer } from '../gpu/resources-webgpu.ts';
import { layoutEntries, LINE_SET_GROUP, LineSetStruct, type BindingDef } from './bindings.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
import { setSceneViewport, type RenderTargets } from './targets.ts';
import type { HookDef } from './hooks.ts';
import { LINE_HOOK_BINDING, LINE_HOOK_FLOATS } from './hook-core.ts';
import { hookTools } from './forward-variants.ts';
import { createPackedLines, packLines, POINT_FLOATS, SEGMENT_FLOATS, type LinesDesc, type PackedLines } from './lines.ts';

/** What a scene gives its line sets. */
export interface LineTarget {
  readonly device: GPUDevice;
  readonly cache: PipelineCache;
  readonly mem: GpuMemory;
  /** The forward pass's group 0 layout and the scene's bind group of it (the frame block at binding 0). */
  readonly frameLayout: GPUBindGroupLayout;
  readonly frameGroup: GPUBindGroup;
  readonly colorFormat: GPUTextureFormat;
  readonly sampleCount: number;
  /** The scene's fog: none, mixed into scene-linear colour, or into display colour (a display-encoded target). */
  readonly fog: 'none' | 'linear' | 'display';
  /** The hooks its sets may name (SceneOptions.lineHooks), checked by line-hooks.ts checkLineHook; default none. */
  readonly hooks?: readonly HookDef[];
}

/** Group 1 of a hooked line pipeline: the set's block, and its hook block (line-hooks.ts). */
const LINE_HOOK_GROUP: readonly BindingDef[] = [
  ...LINE_SET_GROUP,
  { binding: LINE_HOOK_BINDING, wgsl: '', visibility: 1, entry: { buffer: { type: 'uniform' } } },
];

/** A line hook's pipelines and their group 1 layout. */
interface HookedLines {
  readonly def: HookDef;
  readonly setLayout: GPUBindGroupLayout;
  /** By pipelineKey(shape, opaque, fog). */
  readonly pipelines: Map<string, GPURenderPipeline>;
}

/** Premultiplied colour over what is there (ARCHITECTURE §20); an opaque set's alpha is 1 inside, its coverage at edges. */
const PREMULTIPLIED: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

/** Segments, round points, square points; each opaque or translucent, with fog or without. */
type Shape = 'segment' | 'round' | 'square';
const SHAPES: readonly Shape[] = ['segment', 'round', 'square'];

export interface LineRenderer {
  readonly target: LineTarget;
  readonly setLayout: GPUBindGroupLayout;
  /** By pipelineKey(shape, opaque, fog). */
  readonly pipelines: Map<string, GPURenderPipeline>;
  /** Pipeline names this scene uses (shared across scenes through the cache). */
  readonly pipelineNames: string[];
  /** The scene's line hooks by name (LineTarget.hooks). */
  readonly hooked: Map<string, HookedLines>;
  /** The live sets, in creation order (what a picker walks). */
  readonly sets: LineSet[];
  /** The handle the next set gets. */
  nextHandle: number;
  /**
   * This module's functions on the renderer: code that holds one (forward-pass.ts, webgpu-backend.ts, renderer.ts)
   * imports none of them, so a scene without SceneOptions.lines does not load this module (renderer.ts imports it).
   */
  readonly ops: LinePassOps;
}

export interface LinePassOps {
  readonly createLineSet: typeof createLineSet;
  readonly encodeLines: typeof encodeLines;
  readonly encodeTopLines: typeof encodeTopLines;
  readonly destroyLineRenderer: typeof destroyLineRenderer;
}

export interface LineSet {
  readonly label: string;
  /** Unique among the scene's sets, never reused: a pick's tie-break and its answer. */
  readonly handle: number;
  /** The description last given (at creation or update), as given: read it, do not change it. */
  readonly desc: LinesDesc;
  /** The model-to-world matrix setWorld last wrote, column-major: live, read in place. */
  readonly world: Float32Array;
  /** Bumped by every update(): a picker rebuilds what it holds of the set only when it changes. */
  readonly version: number;
  /** Whether picking takes the set (createLineSet's option; default false). */
  readonly pickable: boolean;
  /** Records drawn: points (and a strip's joins), and segments. */
  readonly pointCount: number;
  readonly segmentCount: number;
  /** Drawn when true (default). */
  visible: boolean;
  /**
   * The set's visibility bits (LineSetOptions.mask; default every bit): a camera draws it when its mask (a
   * view's, or Camera.mask without views) overlaps them, as with instances. Write it to move the set to other views. Throws on 0 or a non-integer.
   */
  mask: number;
  /** Drawn over everything, without a depth test (LineSetOptions.onTop; default false). Writable. */
  onTop: boolean;
  /** The set's hook (LineSetOptions.hook): its user values and parameters; null (or absent) for a set without one. */
  readonly hook?: LineSetHook | null;
  /** Replaces the set's points or lines; grows its buffers if the records outgrow them. Throws on a bad description. */
  update(desc: LinesDesc): void;
  /** Model-to-world, a column-major 4 × 4 matrix (16 numbers). Allocation-free. */
  setWorld(m: ArrayLike<number>): void;
  /** Frees the set's buffers; it is drawn no more. */
  remove(): void;
  /** False after remove() or scene destruction. */
  readonly alive: boolean;
}

/** A hooked set's hook values (line-hooks.ts): written into its hook block, uploaded at once. */
export interface LineSetHook {
  /** The hook's name (LineSetOptions.hook). */
  readonly name: string;
  /** Sets parameter `name` (HookDesc.params): `x` for an `f32` up to `x, y, z, w` for a `vec4f`. Allocation-free. */
  setParam(name: string, x: number, y?: number, z?: number, w?: number): void;
  /** Sets the three values the hook reads as `user`. Allocation-free. */
  setUser(a: number, b: number, c: number): void;
}

const key = (shape: Shape, opaque: boolean, fog: boolean): string => `${shape}${opaque ? '' : '.blend'}${fog ? '.fog' : ''}`;

/** Compiles the pipelines a scene's line sets can use; load work (beginLoad/endLoad), awaited with the scene. */
export async function createLineRenderer(t: LineTarget): Promise<LineRenderer> {
  checkSceneOpen(t.mem, 'lines');
  const cache = t.cache;
  beginLoad(cache);
  try {
    const module = shaderModule(cache, 'lines', linesWgsl);
    const setLayout = bindGroupLayout(cache, 'lines.set', layoutEntries(LINE_SET_GROUP));
    const layout = pipelineLayout(cache, 'lines', [t.frameLayout, setLayout]);
    const display = t.fog === 'display', names: string[] = [];
    const fogs = t.fog === 'none' ? [false] : [false, true];
    // Every shape × opacity × fog of one module: the line module's, and each line hook's (`hook` names it).
    const pipelinesOf = (module: GPUShaderModule, layout: GPUPipelineLayout, hook: string): Promise<[string, GPURenderPipeline]>[] => {
      const jobs: Promise<[string, GPURenderPipeline]>[] = [];
      for (const shape of SHAPES) {
        for (const opaque of [true, false]) {
          for (const fog of fogs) {
            const name = `lines.${hook === '' ? '' : `hook.${hook}.`}${key(shape, opaque, fog)}.${t.colorFormat}.x${t.sampleCount}${display ? '.srgb' : ''}`;
            names.push(name);
            jobs.push(pipelineOf(name, module, layout, shape, opaque, fog));
          }
        }
      }
      return jobs;
    };
    const pipelineOf = (name: string, module: GPUShaderModule, layout: GPUPipelineLayout, shape: Shape, opaque: boolean, fog: boolean): Promise<[string, GPURenderPipeline]> =>
      renderPipeline(cache, name, {
            layout,
            vertex: { module, entryPoint: shape === 'segment' ? 'vs_segment' : 'vs_point', buffers: [shape === 'segment' ? SEGMENT_ATTRIBUTES : POINT_ATTRIBUTES] },
            fragment: {
              module, entryPoint: 'fs_line',
              constants: { ROUND: shape === 'round' ? 1 : 0, FOG: fog ? 1 : 0, DISPLAY_COLOR: display ? 1 : 0 },
              targets: [{ format: t.colorFormat, blend: PREMULTIPLIED }],
            },
            // Quads face the screen: neither side is culled.
            primitive: { topology: 'triangle-strip', cullMode: 'none' },
            depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: opaque, depthCompare: 'greater-equal' },
            multisample: { count: t.sampleCount },
          }).then((p): [string, GPURenderPipeline] => [key(shape, opaque, fog), p]);
    const compiling = Promise.all(pipelinesOf(module, layout, ''));
    compiling.catch(() => {}); // awaited below, after the compilation report
    // The line hooks: a module each, a group 1 layout with the hook block, and their pipelines.
    const hookLayout = (t.hooks ?? []).length === 0 ? null : bindGroupLayout(cache, 'lines.set.hook', layoutEntries(LINE_HOOK_GROUP));
    const hookJobs = (t.hooks ?? []).map((def) => {
      const hooked = shaderModule(cache, `lines.hook.${def.name}`, hookTools().lines.composeLineHook(linesWgsl, def));
      const jobs = pipelinesOf(hooked, pipelineLayout(cache, 'lines.hook', [t.frameLayout, hookLayout!]), def.name);
      return Promise.all(jobs).then((p): [string, HookedLines] => [def.name, { def, setLayout: hookLayout!, pipelines: new Map(p) }]);
    });
    const hooking = Promise.all(hookJobs);
    hooking.catch(() => {});
    await shaderChecks(cache);
    return {
      target: t, setLayout, pipelines: new Map(await compiling), pipelineNames: names, hooked: new Map(await hooking), sets: [], nextHandle: 1,
      ops: OPS,
    };
  } finally {
    endLoad(cache);
  }
}

/** Records a set draws from a buffer someone else owns and writes (a compute buffer, compute-webgpu.ts). */
export interface LineBuffer {
  readonly buffer: GPUBuffer;
  readonly count: number;
  /** Translucent: blended, writing no depth. */
  readonly blend: boolean;
}

/** A set of points or lines of `lr`'s scene; `fog` false keeps it clear of the scene's fog. */
export interface LineSetOptions {
  /** Model-to-world, column-major (default identity). */
  readonly world?: ArrayLike<number>;
  readonly label?: string;
  /** False keeps the set clear of the scene's fog (default true). */
  readonly fog?: boolean;
  /** Picking takes the set (default false). Not with `hook`: picking reads the description's positions. */
  readonly pickable?: boolean;
  /** One of the scene's line hooks (SceneOptions.lineHooks) whose vertex function moves the set's vertices. */
  readonly hook?: string;
  /** The hook's parameters by name (HookDesc.params): a number for an `f32`, 2–4 numbers for a vector; 0 where unset. */
  readonly hookParams?: Readonly<Record<string, number | readonly number[]>>;
  /** The three values the hook reads as `user` (default 0, 0, 0). */
  readonly user?: readonly number[];
  /**
   * Visibility bits, a non-zero 32-bit integer: a camera draws the set only when its mask (a view's, or
   * Camera.mask without views) overlaps them, by the rule instances follow. Default: every bit. Picking
   * (Scene.pickLines) does not read it.
   */
  readonly mask?: number;
  /**
   * Draw the set after everything else of the view's scene pass, without a depth test and without writing depth
   * (default false), so it shows through surfaces.
   */
  readonly onTop?: boolean;
}

export function createLineSet(lr: LineRenderer, desc: LinesDesc, options: LineSetOptions = {}, source?: LineBuffer): LineSet {
  const t = lr.target, device = t.device, label = options.label ?? `lines${lr.sets.length}`;
  const packed: PackedLines = packLines(desc, createPackedLines(), label);
  const block = new Float32Array(LineSetStruct.size / 4);
  block.set(IDENTITY, 0);
  if (options.world !== undefined) setMatrix(block, options.world, label);
  block[16] = desc.size ?? 1;
  let mask = ALL_VISIBILITY;
  if (options.mask !== undefined) { checkVisibilityBits(options.mask, label); mask = options.mask >>> 0; }
  const uniform = createBuffer(device, t.mem, `${label}.set`, LineSetStruct.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(uniform, 0, block);
  const fog = options.fog !== false && t.fog !== 'none';
  // A hooked set: its hook's pipelines, and a hook block of its own bound beside its block.
  let hooked: HookedLines | null = null, hookBlock: Float32Array | null = null, hookUniform: GPUBuffer | null = null;
  if (options.hook !== undefined) {
    if (options.pickable === true) fail(`${label}: a hooked set is not pickable: picking reads the description's positions, which the hook moves on the GPU`);
    hooked = lr.hooked.get(options.hook) ?? null;
    if (hooked === null) fail(`${label}: hook '${String(options.hook)}' is not one of the scene's line hooks (SceneOptions.lineHooks: ${[...lr.hooked.keys()].join(', ') || 'none'})`);
    hookBlock = hookTools().lines.lineHookBlock(hooked.def, options.user, options.hookParams, label);
  } else if (options.hookParams !== undefined || options.user !== undefined) {
    fail(`${label}: hookParams and user need a hook (LineSetOptions.hook)`);
  }
  if (hookBlock !== null) {
    hookUniform = createBuffer(device, t.mem, `${label}.hook`, LINE_HOOK_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(hookUniform, 0, hookBlock);
  }
  let points: GPUBuffer | null = null, segments: GPUBuffer | null = null, pointBytes = 0, segmentBytes = 0;
  let opaque = true, alive = true, last = desc, version = 0;
  const world = block.subarray(0, 16);
  // A strip's joins are round; points as asked.
  let round = desc.kind !== 'points' || desc.round !== false;

  const upload = (): void => {
    const pb = packed.pointCount * POINT_FLOATS * 4, sb = packed.segmentCount * SEGMENT_FLOATS * 4;
    if (pb > pointBytes) {
      points = replaceBuffer(device, t.mem, points, `${label}.points`, pb, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
      pointBytes = pb;
    }
    if (sb > segmentBytes) {
      segments = replaceBuffer(device, t.mem, segments, `${label}.segments`, sb, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
      segmentBytes = sb;
    }
    if (pb > 0) device.queue.writeBuffer(points!, 0, packed.points, 0, packed.pointCount * POINT_FLOATS);
    if (sb > 0) device.queue.writeBuffer(segments!, 0, packed.segments, 0, packed.segmentCount * SEGMENT_FLOATS);
  };
  const shade = (d: LinesDesc): void => {
    // Translucent when any colour drawn has alpha below 1: it then writes no depth.
    opaque = (d.color === undefined || d.color[3] >= 1) && (d.colors == null || everyAlphaOne(d.colors));
  };
  if (source === undefined) {
    shade(desc);
    upload();
  } else {
    points = segments = source.buffer;
    packed[desc.kind === 'points' ? 'pointCount' : 'segmentCount'] = source.count;
    opaque = !source.blend;
  }
  const group = hooked === null
    ? device.createBindGroup({ label: `${label}.set`, layout: lr.setLayout, entries: [{ binding: 0, resource: { buffer: uniform } }] })
    : device.createBindGroup({
      label: `${label}.set`, layout: hooked.setLayout,
      entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: LINE_HOOK_BINDING, resource: { buffer: hookUniform! } }],
    });
  const pipelines = hooked === null ? lr.pipelines : hooked.pipelines;
  const hookControls: LineSetHook | null = hooked === null ? null : {
    name: hooked.def.name,
    setParam(name, x, y, z, w) {
      if (!alive) fail(`${label}.hook.setParam: the set was destroyed`);
      if (hookTools().lines.setLineHookParam(hooked!.def, hookBlock!, name, x, y, z, w, `${label}.hook.setParam`)) device.queue.writeBuffer(hookUniform!, 0, hookBlock!);
    },
    setUser(a, b, c) {
      if (!alive) fail(`${label}.hook.setUser: the set was destroyed`);
      if (hookTools().lines.setLineHookUser(hookBlock!, a, b, c, `${label}.hook.setUser`)) device.queue.writeBuffer(hookUniform!, 0, hookBlock!, 0, 4);
    },
  };

  const set: LineSet & EncodedSet = {
    label,
    handle: lr.nextHandle++,
    get desc() { return last; },
    world,
    get version() { return version; },
    pickable: options.pickable === true,
    hook: hookControls,
    get pointCount() { return packed.pointCount; },
    get segmentCount() { return packed.segmentCount; },
    visible: true,
    onTop: options.onTop === true,
    get mask() { return mask; },
    set mask(bits) { checkVisibilityBits(bits, `${label}.mask`); mask = bits >>> 0; },
    drawn(viewMask) {
      return set.visible && (mask === ALL_VISIBILITY || admits(viewMask, mask));
    },
    update(d) {
      if (!alive) fail(`${label}.update: the set was destroyed`);
      if (source !== undefined) fail(`${label}.update: the set draws a compute buffer; write it with a compute pass`);
      packLines(d, packed, label);
      last = d;
      version++;
      shade(d);
      block[16] = d.size ?? 1;
      device.queue.writeBuffer(uniform, 0, block);
      round = d.kind !== 'points' || d.round !== false;
      upload();
    },
    setWorld(m) {
      if (!alive) fail(`${label}.setWorld: the set was destroyed`);
      setMatrix(block, m, label);
      device.queue.writeBuffer(uniform, 0, block, 0, 16);
    },
    get alive() { return alive; },
    remove() {
      if (!alive) return;
      alive = false;
      if (source === undefined) {
        release(t.mem, points);
        release(t.mem, segments);
      }
      release(t.mem, uniform);
      release(t.mem, hookUniform);
      const i = lr.sets.indexOf(set);
      if (i >= 0) lr.sets.splice(i, 1);
    },
    encode(pass, opaquePass, viewMask, top) {
      if (opaque !== opaquePass || set.onTop !== top || !set.drawn(viewMask)) return 0;
      // On top, nothing writes depth: the translucent pipeline, at a depth that passes every test (encodeTopLines).
      const solid = opaque && !top;
      let draws = 0;
      pass.setBindGroup(1, group);
      if (packed.segmentCount > 0) {
        pass.setPipeline(pipelines.get(key('segment', solid, fog))!);
        pass.setVertexBuffer(0, segments!);
        pass.draw(4, packed.segmentCount);
        draws++;
      }
      if (packed.pointCount > 0) {
        pass.setPipeline(pipelines.get(key(round ? 'round' : 'square', solid, fog))!);
        pass.setVertexBuffer(0, points!);
        pass.draw(4, packed.pointCount);
        draws++;
      }
      return draws;
    },
  };
  lr.sets.push(set);
  return set;
}

/** A set as the encoders walk it. */
type EncodedSet = {
  drawn(viewMask: number): boolean;
  encode(pass: GPURenderPassEncoder, opaquePass: boolean, viewMask: number, top: boolean): number;
};

/** Which of a scene's sets encodeLines draws: every one (opaque first), or only the opaque or the translucent ones. */
export type LinePhase = 'all' | 'opaque' | 'translucent';

/**
 * Encodes every visible set of `lr` in `phase` that the view's mask admits and that is not on top: the opaque ones, then
 * the translucent ones. A main pass split around the glass (forward-pass.ts) draws the opaque sets in its first part, so
 * the glass shows them, and the translucent ones in its second, over the glass. Returns the draws. Allocation-free.
 */
export function encodeLines(lr: LineRenderer, pass: GPURenderPassEncoder, phase: LinePhase = 'all', viewMask = ALL_VISIBILITY): number {
  if (lr.sets.length === 0) return 0;
  pass.setBindGroup(0, lr.target.frameGroup);
  let draws = 0;
  for (let k = phase === 'translucent' ? 1 : 0; k < (phase === 'opaque' ? 1 : 2); k++) {
    for (let i = 0; i < lr.sets.length; i++) draws += (lr.sets[i] as LineSet & EncodedSet).encode(pass, k === 0, viewMask, false);
  }
  return draws;
}

/**
 * Encodes the on-top sets the view admits, last in the scene pass; `skipBlended` leaves out the translucent ones. The
 * depth test cannot be turned off in an existing pipeline, so the viewport's depth range is pinned to 1, the near plane
 * of reverse-Z, where greater-equal passes against any stored depth; no on-top draw writes depth. No pipeline of its own,
 * so a set made at any time draws without a late compile. Restores the viewport. Allocation-free.
 */
export function encodeTopLines(
  lr: LineRenderer, pass: GPURenderPassEncoder, t: RenderTargets, viewMask: number, skipBlended: boolean,
): number {
  let any = false;
  for (let i = 0; i < lr.sets.length; i++) {
    const s = lr.sets[i] as LineSet & EncodedSet;
    if (s.onTop && s.drawn(viewMask)) any = true;
  }
  if (!any) return 0;
  pass.setViewport(0, 0, t.renderWidth, t.renderHeight, 1, 1);
  pass.setBindGroup(0, lr.target.frameGroup);
  let draws = 0;
  for (let k = 0; k < (skipBlended ? 1 : 2); k++) {
    for (let i = 0; i < lr.sets.length; i++) draws += (lr.sets[i] as LineSet & EncodedSet).encode(pass, k === 0, viewMask, true);
  }
  setSceneViewport(pass, t);
  return draws;
}

/** Frees every set (the scene's scope frees the rest). */
export function destroyLineRenderer(lr: LineRenderer): void {
  while (lr.sets.length > 0) lr.sets[lr.sets.length - 1].remove();
}

const OPS: LinePassOps = { createLineSet, encodeLines, encodeTopLines, destroyLineRenderer };

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function setMatrix(block: Float32Array, m: ArrayLike<number>, label: string): void {
  if (m === null || typeof m !== 'object' || m.length !== 16) fail(`${label}: world must be a 4 × 4 matrix of 16 numbers`);
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(m[i])) fail(`${label}: world[${i}] is ${m[i]}, not a finite number`);
    block[i] = m[i];
  }
}

function everyAlphaOne(colors: ArrayLike<number>): boolean {
  for (let i = 3; i < colors.length; i += 4) if (!(colors[i] >= 1)) return false;
  return true;
}
