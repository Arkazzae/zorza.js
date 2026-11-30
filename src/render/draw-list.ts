// A draw list is a flat Uint32Array of instanced draws. The same encoder
// records static lists into render bundles at scene build and replays the
// per-frame dynamic list into the pass, setting state only when it changes.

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
  pipelines: GPURenderPipeline[];
  materialBindGroups: GPUBindGroup[];
  frameBindGroup: GPUBindGroup;
  drawBindGroup: GPUBindGroup;
  geometry: GeometryTable;
  vertexBuffers: (GPUBuffer | null)[];
  indexBuffers: (GPUBuffer | null)[];
}

const INDEX_FORMATS: GPUIndexFormat[] = ['uint16', 'uint32'];

/**
 * Encodes draws [begin, end) of `list`. Sets groups 0 and 2 first because a
 * bundle starts with empty state and executeBundles resets the pass state.
 * Returns the triangle count.
 */
export function encodeDraws(
  enc: GPURenderPassEncoder | GPURenderBundleEncoder, list: DrawList, begin: number, end: number, r: DrawResources,
): number {
  if (end <= begin) return 0;
  enc.setBindGroup(0, r.frameBindGroup);
  enc.setBindGroup(2, r.drawBindGroup);
  const d = list.data, g = r.geometry;
  let pipeline = -1, bindGroup = -1, layout = -1, indexFormat = -1, triangles = 0;
  for (let i = begin; i < end; i++) {
    const o = i * DRAW_FIELDS;
    const p = d[o + D_PIPELINE], b = d[o + D_BIND_GROUP], geo = d[o + D_GEOMETRY];
    if (p !== pipeline) { enc.setPipeline(r.pipelines[p]); pipeline = p; }
    if (b !== bindGroup) { enc.setBindGroup(1, r.materialBindGroups[b]); bindGroup = b; }
    const l = g.layout[geo];
    if (l !== layout) { enc.setVertexBuffer(0, r.vertexBuffers[l]!); layout = l; }
    const f = g.indexFormat[geo];
    if (f !== indexFormat) { enc.setIndexBuffer(r.indexBuffers[f]!, INDEX_FORMATS[f]); indexFormat = f; }
    const n = d[o + D_INSTANCE_COUNT];
    enc.drawIndexed(g.indexCount[geo], n, g.firstIndex[geo], g.baseVertex[geo], d[o + D_FIRST_INSTANCE]);
    triangles += (g.indexCount[geo] / 3) * n;
  }
  return triangles;
}
