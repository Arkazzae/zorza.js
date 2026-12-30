// A draw list is a flat Uint32Array of instanced draws. The same encoder
// records static lists into render bundles at scene build and replays the
// per-frame dynamic list into the pass, setting state only when it changes.

import type { PipelineTable } from './pipeline-table.ts';
import type { GeometryTable } from './meshes.ts';

export const DRAW_FIELDS = 5;
export const D_PIPELINE = 0;
export const D_BIND_GROUP = 1;
export const D_GEOMETRY = 2;
export const D_FIRST_INSTANCE = 3;
export const D_INSTANCE_COUNT = 4;

export interface DrawList {
  readonly data: Uint32Array;
  /** Absolute first index and count per draw for a view with cluster selections. */
  ranges?: Uint32Array;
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

export interface DrawTargets {
  opaque: GPUBindGroup | null;
  fade: GPUBindGroup | null;
  glass: GPUBindGroup | null;
  /** The scene depth of hooks that call sceneDepthAt (scene-depth.ts). */
  depth?: GPUBindGroup;
}

/** Everything a list refers to by index. */
export interface DrawResources {
  pipelines: PipelineTable;
  /** Group 3 used by a variant in scenes that have volume-faded blends. */
  bindCoverage?: (encoder: GPURenderPassEncoder | GPURenderBundleEncoder, variant: number, targets: DrawTargets) => void;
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
  /** Vertex stride in bytes for each hook with a stream. */
  readonly strides: readonly number[];
  /**
   * By hook id: the stream beside each vertex buffer, by GeometryTable.vertexSlot (a scene's own by layout, then an
   * editable scene's arena pages), undefined for a hook that reads no attribute.
   */
  readonly byHook: readonly ((readonly (GPUBuffer | null)[]) | undefined)[];
}
