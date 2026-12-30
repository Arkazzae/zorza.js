// The WebGPU side of draw-list.ts: encoding a list's draws into a render pass or bundle. Only WebGPU passes import it,
// so a WebGL 2 start, which shares draw-list.ts's list and its records, does not download it
// (tools/check-architecture.ts).

import { vertexWindow } from './instance-layout.ts';
import { STATIC_STRIDE, SKINNED_STRIDE, SECONDARY_UV_STRIDE } from './vertex-layout.ts';
import { BASE_VARIANTS, CUSTOM_VARIANT_FIRST } from './forward-variants.ts';
import { FEATURE_SECONDARY_UV } from './materials.ts';
import { DRAW_FIELDS, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, type DrawList, type DrawResources, type DrawTargets } from './draw-list.ts';

const INDEX_FORMATS: GPUIndexFormat[] = ['uint16', 'uint32'];

/** All streams start at the same vertex. Slots are u16 so slot + window is a unique binding key. */
export function bindVertices(
  enc: GPURenderPassEncoder | GPURenderBundleEncoder, r: DrawResources, slot: number, window: number,
): void {
  const buffer = slot < 2 ? r.vertexBuffers[slot] : r.vertexPages![slot];
  enc.setVertexBuffer(0, buffer!, window * ((slot & 1) === 0 ? STATIC_STRIDE : SKINNED_STRIDE));
}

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
  enc: GPURenderPassEncoder | GPURenderBundleEncoder, list: DrawList, begin: number, end: number, r: DrawResources, targets?: DrawTargets,
): number {
  if (end <= begin) return 0;
  enc.setBindGroup(0, r.frameBindGroup);
  enc.setBindGroup(2, r.drawBindGroup);
  const d = list.data, g = r.geometry;
  // The vertex and index slots bound (GeometryTable.vertexSlot, indexSlot): a row's layout and index format on page 0.
  const bindCoverage = targets === undefined ? undefined : r.bindCoverage;
  let pipeline = -1, bindGroup = -1, vertexSlot = -1, indexSlot = -1, triangles = 0, morph = false, secondarySlot = -1;
  let hook = -1;
  let streams: readonly (GPUBuffer | null)[] | undefined;
  for (let i = begin; i < end; i++) {
    const o = i * DRAW_FIELDS;
    const p = d[o + D_PIPELINE], b = d[o + D_BIND_GROUP], geo = d[o + D_GEOMETRY];
    if (p !== pipeline) {
      enc.setPipeline(r.pipelines.get(p)!); pipeline = p;
      bindCoverage?.(enc, p, targets!);
      if ((g.morph[geo] !== 0) !== morph) { morph = !morph; enc.setBindGroup(2, morph ? r.morphDrawBindGroup! : r.drawBindGroup); }
      // A hook's stream runs beside its vertex buffer, so it is bound again with it.
      hook = r.hookStreams !== undefined && p >= CUSTOM_VARIANT_FIRST ? r.hookStreams.customHook[((p - CUSTOM_VARIANT_FIRST) / BASE_VARIANTS) | 0] : -1;
      streams = hook < 0 ? undefined : r.hookStreams!.byHook[hook];
      if (streams !== undefined) vertexSlot = -1;
    }
    if (b !== bindGroup) { enc.setBindGroup(1, r.materialBindGroups[b]); bindGroup = b; }
    const vs = g.vertexSlot[geo], base = g.baseVertex[geo], window = vertexWindow(base);
    if (vs + window !== vertexSlot) {
      bindVertices(enc, r, vs, window);
      // In the slot of the second UV set, which the hook's program does not read.
      if (streams !== undefined) { enc.setVertexBuffer(1, streams[vs]!, window * r.hookStreams!.strides[hook]); secondarySlot = -1; }
      vertexSlot = vs + window;
    }
    if (r.secondaryUv === true && streams === undefined && (g.features[geo] & FEATURE_SECONDARY_UV) !== 0 && secondarySlot !== vs + window) {
      enc.setVertexBuffer(1, (vs < 2 ? r.vertexBuffers[2 + vs] : r.secondaryPages![vs])!, window * SECONDARY_UV_STRIDE);
      secondarySlot = vs + window;
    }
    const is = g.indexSlot[geo];
    if (is !== indexSlot) { enc.setIndexBuffer((is < 2 ? r.indexBuffers[is] : r.indexPages![is])!, INDEX_FORMATS[is & 1]); indexSlot = is; }
    const n = d[o + D_INSTANCE_COUNT];
    const count = list.ranges?.[i * 2 + 1] ?? g.indexCount[geo], start = list.ranges?.[i * 2] ?? g.firstIndex[geo];
    enc.drawIndexed(count, n, start, base - window, d[o + D_FIRST_INSTANCE]);
    triangles += (count / 3) * n;
  }
  return triangles;
}
