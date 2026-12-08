// A draw list is a flat Uint32Array of instanced draws. The same encoder
// records static lists into render bundles at scene build and replays the
// per-frame dynamic list into the pass, setting state only when it changes.

import type { PipelineTable } from './pipeline-table.ts';
import { BASE_VARIANTS, CUSTOM_VARIANT_FIRST } from './forward-variants.ts';
import { FEATURE_SECONDARY_UV } from './materials.ts';
import type { GeometryTable } from './meshes.ts';

export const DRAW_FIELDS = 5;
export const D_PIPELINE = 0;
export const D_BIND_GROUP = 1;
export const D_GEOMETRY = 2;
export const D_FIRST_INSTANCE = 3;
export const D_INSTANCE_COUNT = 4;

export interface DrawList {
  readonly data: Uint32Array;
  count: number;
  readonly capacity: number;
}

export function createDrawList(capacity: number): DrawList {
  return { data: new Uint32Array(Math.max(1, capacity) * DRAW_FIELDS), count: 0, capacity };
}

export function pushDraw(list: DrawList, pipeline: number, bindGroup: number, geometry: number, firstInstance: number, instanceCount: number): void {
  const o = list.count * DRAW_FIELDS;
  const d = list.data;
  d[o + D_PIPELINE] = pipeline;
  d[o + D_BIND_GROUP] = bindGroup;
  d[o + D_GEOMETRY] = geometry;
  d[o + D_FIRST_INSTANCE] = firstInstance;
  d[o + D_INSTANCE_COUNT] = instanceCount;
  list.count++;
}

/** Everything a list refers to by index. */
export interface DrawResources {
  pipelines: PipelineTable;
  materialBindGroups: GPUBindGroup[];
  frameBindGroup: GPUBindGroup;
  drawBindGroup: GPUBindGroup;
  /** Group 2 of the morph variants (feature word bit materials.ts FEATURE_MORPH): the same buffers and the morph ones; null without morph targets. */
  morphDrawBindGroup: GPUBindGroup | null;
  geometry: GeometryTable;
  vertexBuffers: readonly (GPUBuffer | null)[];
  indexBuffers: readonly (GPUBuffer | null)[];
  /**
   * An editable scene's arena pages past page 0 (RFC 22), by GeometryTable.vertexSlot and indexSlot: page × 2 + layout
   * or index format, so entries 0 and 1 are unused (page 0 is vertexBuffers and indexBuffers). Absent with one page.
   */
  vertexPages?: readonly (GPUBuffer | null)[];
  secondaryPages?: readonly (GPUBuffer | null)[];
  indexPages?: readonly (GPUBuffer | null)[];
  /** Shadow pipelines use the primary vertex buffer alone. */
  secondaryUv?: boolean;
  /** The streams of hooks that read mesh vertex attributes (hook-streams.ts); absent in a scene without such hooks. */
  hookStreams?: HookDrawStreams;
}

/**
 * The vertex streams of a scene's hooks that read mesh attributes, bound at slot 1 (hooks.ts HOOK_STREAM_SLOT) where a
 * draw's pipeline is a custom variant of such a hook, forward or depth.
 */
export interface HookDrawStreams {
  /** The engine's hook id of each custom index (forward-variants.ts FeatureTable.customHook). */
  readonly customHook: Uint8Array;
  /** By hook id: each layout's stream, undefined for a hook that reads no attribute. */
  readonly byHook: readonly ((readonly (GPUBuffer | null)[]) | undefined)[];
}

const INDEX_FORMATS: GPUIndexFormat[] = ['uint16', 'uint32'];

/**
 * Encodes draws [begin, end) of `list`. Sets groups 0 and 2 first because a
 * bundle starts with empty state and executeBundles resets the pass state.
 * A morph variant's pipeline has another group 2 layout, so group 2 is set
 * again where draws go from other variants to morph ones and back (lists keep
 * equal variants together; content without morph targets never switches). A
 * variant is a morph one exactly when its geometry has morph targets, since the
 * geometry's half of the feature word holds that bit, so the draw's geometry
 * tells, where its pipeline changes.
 * Returns the triangle count.
 */
export function encodeDraws(
  enc: GPURenderPassEncoder | GPURenderBundleEncoder, list: DrawList, begin: number, end: number, r: DrawResources,
): number {
  if (end <= begin) return 0;
  enc.setBindGroup(0, r.frameBindGroup);
  enc.setBindGroup(2, r.drawBindGroup);
  const d = list.data, g = r.geometry;
  // The vertex and index slots bound (GeometryTable.vertexSlot, indexSlot): a row's layout and index format on page 0.
  let pipeline = -1, bindGroup = -1, vertexSlot = -1, indexSlot = -1, triangles = 0, morph = false, secondarySlot = -1;
  for (let i = begin; i < end; i++) {
    const o = i * DRAW_FIELDS;
    const p = d[o + D_PIPELINE], b = d[o + D_BIND_GROUP], geo = d[o + D_GEOMETRY];
    if (p !== pipeline) {
      enc.setPipeline(r.pipelines.get(p)!); pipeline = p;
      if ((g.morph[geo] !== 0) !== morph) { morph = !morph; enc.setBindGroup(2, morph ? r.morphDrawBindGroup! : r.drawBindGroup); }
      // A hook's pipeline draws one layout, so its stream is bound with the pipeline (a secondary UV set's slot,
      // which a hooked mesh cannot have).
      const hs = r.hookStreams;
      if (hs !== undefined && p >= CUSTOM_VARIANT_FIRST) {
        const streams = hs.byHook[hs.customHook[((p - CUSTOM_VARIANT_FIRST) / BASE_VARIANTS) | 0]];
        if (streams !== undefined) { enc.setVertexBuffer(1, streams[g.layout[geo]]!); secondarySlot = -1; }
      }
    }
    if (b !== bindGroup) { enc.setBindGroup(1, r.materialBindGroups[b]); bindGroup = b; }
    const vs = g.vertexSlot[geo];
    if (vs !== vertexSlot) { enc.setVertexBuffer(0, (vs < 2 ? r.vertexBuffers[vs] : r.vertexPages![vs])!); vertexSlot = vs; }
    if (r.secondaryUv === true && (g.features[geo] & FEATURE_SECONDARY_UV) !== 0 && secondarySlot !== vs) {
      enc.setVertexBuffer(1, (vs < 2 ? r.vertexBuffers[2 + vs] : r.secondaryPages![vs])!);
      secondarySlot = vs;
    }
    const is = g.indexSlot[geo];
    if (is !== indexSlot) { enc.setIndexBuffer((is < 2 ? r.indexBuffers[is] : r.indexPages![is])!, INDEX_FORMATS[is & 1]); indexSlot = is; }
    const n = d[o + D_INSTANCE_COUNT];
    enc.drawIndexed(g.indexCount[geo], n, g.firstIndex[geo], g.baseVertex[geo], d[o + D_FIRST_INSTANCE]);
    triangles += (g.indexCount[geo] / 3) * n;
  }
  return triangles;
}
