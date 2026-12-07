// The WebGPU side of 3D points and lines (lines.ts, shaders/lines.wgsl.ts): the pipelines a scene's line sets draw
// with, compiled while the scene loads, and per set its records (two instance buffers), its block (world matrix and
// size) and a bind group. The draws are encoded in the main pass after the opaque and masked surfaces and before the
// blended ones (forward-pass.ts, the early hook): opaque sets first, writing depth, then translucent ones, which test
// depth but do not write it. Every set's records are drawn as 4-vertex strips, one instance a record.
//
// What the renderer gives (LineTarget) is all the module reads of it: the scene's colour format and sample count, its
// frame bind group (group 0: the frame block), its memory scope and its fog. A frame allocates nothing; update()
// replaces a set's buffers only when its records outgrow them.

import linesWgsl, { POINT_ATTRIBUTES, SEGMENT_ATTRIBUTES } from '../../shaders/lines.wgsl.ts';
import { fail } from '../core/assert.ts';
import { beginLoad, bindGroupLayout, endLoad, pipelineLayout, renderPipeline, shaderChecks, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer, release, replaceBuffer, type GpuMemory } from '../gpu/resources.ts';
import { layoutEntries, LINE_SET_GROUP, LineSetStruct } from './bindings.ts';
import { DEPTH_FORMAT } from './forward-pipelines.ts';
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
  /** The live sets, in creation order (what a picker walks). */
  readonly sets: LineSet[];
  /** The handle the next set gets. */
  nextHandle: number;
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
  /** Replaces the set's points or lines; grows its buffers if the records outgrow them. Throws on a bad description. */
  update(desc: LinesDesc): void;
  /** Model-to-world, a column-major 4 × 4 matrix (16 numbers). Allocation-free. */
  setWorld(m: ArrayLike<number>): void;
  /** Frees the set's buffers; it is drawn no more. */
  destroy(): void;
}

const key = (shape: Shape, opaque: boolean, fog: boolean): string => `${shape}${opaque ? '' : '.blend'}${fog ? '.fog' : ''}`;

/** Compiles the pipelines a scene's line sets can use; load work (beginLoad/endLoad), awaited with the scene. */
export async function createLineRenderer(t: LineTarget): Promise<LineRenderer> {
  const cache = t.cache;
  beginLoad(cache);
  try {
    const module = shaderModule(cache, 'lines', linesWgsl);
    const setLayout = bindGroupLayout(cache, 'lines.set', layoutEntries(LINE_SET_GROUP));
    const layout = pipelineLayout(cache, 'lines', [t.frameLayout, setLayout]);
    const display = t.fog === 'display', names: string[] = [];
    const fogs = t.fog === 'none' ? [false] : [false, true];
    const jobs: Promise<[string, GPURenderPipeline]>[] = [];
    for (const shape of SHAPES) {
      for (const opaque of [true, false]) {
        for (const fog of fogs) {
          const name = `lines.${key(shape, opaque, fog)}.${t.colorFormat}.x${t.sampleCount}${display ? '.srgb' : ''}`;
          names.push(name);
          jobs.push(renderPipeline(cache, name, {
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
          }).then((p): [string, GPURenderPipeline] => [key(shape, opaque, fog), p]));
        }
      }
    }
    const compiling = Promise.all(jobs);
    compiling.catch(() => {}); // awaited below, after the compilation report
    await shaderChecks(cache);
    return { target: t, setLayout, pipelines: new Map(await compiling), pipelineNames: names, sets: [], nextHandle: 1 };
  } finally {
    endLoad(cache);
  }
}

/** A set of points or lines of `lr`'s scene; `fog` false keeps it clear of the scene's fog. */
export interface LineSetOptions {
  /** Model-to-world, column-major (default identity). */
  readonly world?: ArrayLike<number>;
  readonly label?: string;
  /** False keeps the set clear of the scene's fog (default true). */
  readonly fog?: boolean;
  /** Picking takes the set (default false). */
  readonly pickable?: boolean;
}

export function createLineSet(lr: LineRenderer, desc: LinesDesc, options: LineSetOptions = {}): LineSet {
  const t = lr.target, device = t.device, label = options.label ?? `lines${lr.sets.length}`;
  const packed: PackedLines = packLines(desc, createPackedLines(), label);
  const block = new Float32Array(LineSetStruct.size / 4);
  block.set(IDENTITY, 0);
  if (options.world !== undefined) setMatrix(block, options.world, label);
  block[16] = desc.size ?? 1;
  const uniform = createBuffer(device, t.mem, `${label}.set`, LineSetStruct.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(uniform, 0, block);
  const group = device.createBindGroup({ label: `${label}.set`, layout: lr.setLayout, entries: [{ binding: 0, resource: { buffer: uniform } }] });
  const fog = options.fog !== false && t.fog !== 'none';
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
  shade(desc);
  upload();

  const set: LineSet & { encode(pass: GPURenderPassEncoder, opaquePass: boolean): number } = {
    label,
    handle: lr.nextHandle++,
    get desc() { return last; },
    world,
    get version() { return version; },
    pickable: options.pickable === true,
    get pointCount() { return packed.pointCount; },
    get segmentCount() { return packed.segmentCount; },
    visible: true,
    update(d) {
      if (!alive) fail(`${label}.update: the set was destroyed`);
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
    destroy() {
      if (!alive) return;
      alive = false;
      release(t.mem, points);
      release(t.mem, segments);
      release(t.mem, uniform);
      const i = lr.sets.indexOf(set);
      if (i >= 0) lr.sets.splice(i, 1);
    },
    encode(pass, opaquePass) {
      if (!set.visible || opaque !== opaquePass) return 0;
      let draws = 0;
      pass.setBindGroup(1, group);
      if (packed.segmentCount > 0) {
        pass.setPipeline(lr.pipelines.get(key('segment', opaque, fog))!);
        pass.setVertexBuffer(0, segments!);
        pass.draw(4, packed.segmentCount);
        draws++;
      }
      if (packed.pointCount > 0) {
        pass.setPipeline(lr.pipelines.get(key(round ? 'round' : 'square', opaque, fog))!);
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

/** Which of a scene's sets encodeLines draws: every one (opaque first), or only the opaque or the translucent ones. */
export type LinePhase = 'all' | 'opaque' | 'translucent';

/**
 * Encodes every visible set of `lr` in `phase`: the opaque ones, then the translucent ones. A main pass split around
 * the glass (forward-pass.ts) draws the opaque sets in its first part, so the glass shows them, and the translucent
 * ones in its second, over the glass. Returns the draws. Allocation-free.
 */
export function encodeLines(lr: LineRenderer, pass: GPURenderPassEncoder, phase: LinePhase = 'all'): number {
  if (lr.sets.length === 0) return 0;
  pass.setBindGroup(0, lr.target.frameGroup);
  let draws = 0;
  for (let k = phase === 'translucent' ? 1 : 0; k < (phase === 'opaque' ? 1 : 2); k++) {
    for (let i = 0; i < lr.sets.length; i++) draws += (lr.sets[i] as LineSet & { encode(p: GPURenderPassEncoder, o: boolean): number }).encode(pass, k === 0);
  }
  return draws;
}

/** Frees every set (the scene's scope frees the rest). */
export function destroyLineRenderer(lr: LineRenderer): void {
  while (lr.sets.length > 0) lr.sets[lr.sets.length - 1].destroy();
}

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
