// Triangle picking against the meshes a scene opts into (MeshDesc.pick). When the scene is built, the picker
// copies the positions, uv0 and indices of those meshes and the static placements that use them. A pick tests a
// ray against every static placement and live, visible dynamic instance of those meshes, in the instance's local
// space. Nothing of it is on the GPU, so every backend picks alike. Scenes without the option hold none of it.
//
// Placement, as drawn (shaders/forward.wgsl.ts finishVertex, shaders/stretch.wgsl.ts, src/render/static-merge.ts):
// world = position + rotate(q, s · (r ⊙ local)). For a dynamic instance s is word 3 of its transform and r its
// stretch ratios (1 in a scene without stretch); for a static, s = 1 and r is its per-axis scale. The ray goes the
// other way: local = rotate(q⁻¹, world − position) ⊘ (s · r), and its direction likewise, not renormalised, so a
// hit's t is the parameter along the caller's ray. In local space a mirror changes nothing for the test; it is
// two-sided all the same, so a surface seen from behind is hit whatever its material culls.
//
// Positions and uv0 decode as the renderer decodes them (src/render/vertex-layout.ts decodeVertices):
// aabbMin + u16 / 65535 × (aabbMax − aabbMin). Only meshes in the static vertex layout without morph targets can
// take part: a skinned or morphed mesh is drawn in poses this copy does not hold.
//
// Each copy has a bounding volume hierarchy over its triangles, built once: splits of the triangle centroids on
// the longest axis, near the median at a multiple of LEAF so that the leaves are full, the boxes in local space.
// A pick walks it per instance, nearest child first, skipping every box the ray enters beyond the nearest hit.
//
// The input types are structural (the fields of src/render/content-types.ts MeshDesc and StaticInstanceDesc that
// picking reads), so this module depends on core only.

import { fail } from '../core/assert.ts';
import { createMeshHit, resetMeshHit } from './pick-hits.ts';
import type { Instance } from './instance.ts';

/** The fields of a mesh (MeshDesc) that picking reads. */
export interface PickMeshSource {
  readonly name: string;
  readonly layout: string;
  readonly vertexCount: number;
  readonly vertices: Uint8Array;
  readonly indices: Uint8Array;
  readonly indexFormat: string;
  readonly aabbMin: ArrayLike<number>;
  readonly aabbMax: ArrayLike<number>;
  readonly uvMin: ArrayLike<number>;
  readonly uvMax: ArrayLike<number>;
  readonly morph?: unknown;
  readonly submeshes: readonly { readonly firstIndex: number; readonly indexCount: number; readonly baseVertex?: number }[];
  /** MeshDesc.pick: the mesh takes part. */
  readonly pick?: boolean;
}

/** The fields of a static placement (StaticInstanceDesc) that picking reads. */
export interface PickStaticSource {
  readonly mesh: number;
  /** Its visibility bits (StaticInstanceDesc.visibility, default 1): a pick through a camera's mask skips it unless they overlap. */
  readonly visibility?: number;
  readonly position?: ArrayLike<number>;
  readonly rotation?: ArrayLike<number>;
  readonly scale?: number | ArrayLike<number>;
}

/** The fields of scene content (SceneContent) that picking reads. */
export interface PickContentSource {
  readonly meshes: readonly PickMeshSource[];
  readonly statics?: readonly PickStaticSource[];
}

/** Internal selection for standalone picker clients. */
export interface PickOptions {
  /** Mesh names or indices. Each mesh must use the static vertex layout and have no morph targets. */
  readonly meshes: readonly (string | number)[];
}

/** The nearest triangle a pick found (createMeshHit). */
export interface MeshHit {
  /** The object of scene.add hit, or null for a static placement, an instance made otherwise, or no hit. */
  object: Instance | null;
  /** Index of the static placement hit in SceneContent.statics, or −1 for a dynamic instance. */
  staticIndex: number;
  /** Mesh index, −1 when nothing was hit. */
  mesh: number;
  submesh: number;
  /** Triangle within the submesh: its indices are at firstIndex + 3 · triangle in MeshDesc.indices. */
  triangle: number;
  /** Parameter along the ray, metres for a unit direction; Infinity when nothing was hit. */
  t: number;
  /** World position of the hit. */
  readonly point: Float32Array;
  /** Unit world normal of the triangle's front side (its counter-clockwise winding), mirrors included, whichever side was hit. */
  readonly normal: Float32Array;
  /** uv0 interpolated at the hit, in the mesh's coordinates (before the instance's UV transform). */
  readonly uv: Float32Array;
}

export { createMeshHit, resetMeshHit };

/** The picking copy of one mesh. */
interface PickMesh {
  /** Local xyz per vertex. */
  readonly positions: Float32Array;
  /** Quantised uv0 per vertex, as stored: uvMin + u16 / 65535 × (uvMax − uvMin). */
  readonly uv: Uint16Array;
  readonly uvMin: Float64Array;
  readonly uvScale: Float64Array;
  /** Every submesh's triangles in order, three vertex indices each, baseVertex added. */
  readonly indices: Uint16Array | Uint32Array;
  /** Triangle where each submesh starts in `indices`, and the total at the end. */
  readonly submeshStart: Int32Array;
  /** BVH node boxes, min xyz and max xyz in local space (node 0 is the root; none for a mesh without triangles). */
  readonly nodes: Float32Array;
  /** Per node: a leaf's first entry in `order` and its count, or an inner node's first child (the second follows) and 0. */
  readonly links: Uint32Array;
  /** Triangles in leaf order. */
  readonly order: Uint32Array;
}

/** Triangles per BVH leaf at most. */
const LEAF = 8;

/** Floats per static placement: position xyz, rotation xyzw, scale xyz. */
const STATIC_FLOATS = 10;

export interface MeshPicker {
  /** Renderer handle from the latest query. Zero on a miss or a static hit. */
  handle: number;
  /** Per mesh index: its picking copy, or null for a mesh that does not take part. */
  readonly meshes: readonly (PickMesh | null)[];
  /** Static placements of the meshes that take part. */
  readonly staticCount: number;
  readonly staticPlace: Float64Array;
  readonly staticMesh: Int32Array;
  /** Their indices in SceneContent.statics. */
  readonly staticIndex: Int32Array;
  /** Their visibility bits. */
  readonly staticVisibility: Uint32Array;
  /** CPU bytes the picker holds. */
  readonly bytes: number;
}

/**
 * Copies what picking needs from the content, for the meshes that say `pick: true` and those `options` lists. Throws
 * EngineError for an unknown mesh, a mesh in another layout than static or with morph targets, and an index out of its
 * mesh's vertex range.
 */
export function createMeshPicker(content: PickContentSource, options?: PickOptions): MeshPicker {
  const n = content.meshes.length;
  const meshes: (PickMesh | null)[] = new Array<PickMesh | null>(n).fill(null);
  if (options !== undefined && (!options || !Array.isArray(options.meshes))) fail('pick: expected { meshes: (string | number)[] }');
  const keys: (string | number)[] = [];
  for (let i = 0; i < n; i++) if (content.meshes[i].pick === true) keys.push(i);
  if (options !== undefined) keys.push(...options.meshes);
  let bytes = 0;
  for (const key of keys) {
    let i: number;
    if (typeof key === 'number') {
      if (!(Number.isInteger(key) && key >= 0 && key < n)) fail(`pick: mesh ${key} out of range (the content has ${n} meshes)`);
      i = key;
    } else {
      i = content.meshes.findIndex((m) => m.name === key);
      if (i < 0) fail(`pick: no mesh named ${JSON.stringify(key)}`);
    }
    if (meshes[i] !== null) continue;
    const m = content.meshes[i];
    const where = `pick: mesh ${i} (${m.name})`;
    if (m.layout !== 'static') fail(`${where} uses the ${m.layout} vertex layout; picking supports the static layout only`);
    if (m.morph !== undefined) fail(`${where} has morph targets; picking supports meshes without them`);
    const pm = copyMesh(m, where);
    meshes[i] = pm;
    bytes += pm.positions.byteLength + pm.uv.byteLength + pm.indices.byteLength + pm.submeshStart.byteLength + 64
      + pm.nodes.byteLength + pm.links.byteLength + pm.order.byteLength;
  }
  const statics = content.statics ?? [];
  let count = 0;
  for (const s of statics) if (s.mesh >= 0 && s.mesh < n && meshes[s.mesh] !== null) count++;
  const place = new Float64Array(count * STATIC_FLOATS), staticMesh = new Int32Array(count), staticIndex = new Int32Array(count);
  const staticVisibility = new Uint32Array(count);
  let k = 0;
  for (let j = 0; j < statics.length; j++) {
    const s = statics[j];
    if (!(s.mesh >= 0 && s.mesh < n && meshes[s.mesh] !== null)) continue;
    const b = k * STATIC_FLOATS, p = s.position, q = s.rotation, sc = s.scale ?? 1;
    place[b] = p ? p[0] : 0; place[b + 1] = p ? p[1] : 0; place[b + 2] = p ? p[2] : 0;
    place[b + 3] = q ? q[0] : 0; place[b + 4] = q ? q[1] : 0; place[b + 5] = q ? q[2] : 0; place[b + 6] = q ? q[3] : 1;
    if (typeof sc === 'number') { place[b + 7] = sc; place[b + 8] = sc; place[b + 9] = sc; } else { place[b + 7] = sc[0]; place[b + 8] = sc[1]; place[b + 9] = sc[2]; }
    staticMesh[k] = s.mesh; staticIndex[k] = j; staticVisibility[k] = s.visibility === undefined ? 1 : s.visibility >>> 0;
    k++;
  }
  bytes += place.byteLength + staticMesh.byteLength + staticIndex.byteLength + staticVisibility.byteLength;
  return { handle: 0, meshes, staticCount: count, staticPlace: place, staticMesh, staticIndex, staticVisibility, bytes };
}

/**
 * Copies mesh `index` again from `m`, its vertices as a scene edit's vertex update leaves them (SceneEdit.updateMesh:
 * the same vertex count, triangles and ranges), when the mesh takes part; its tree is built again. No-op otherwise.
 */
export function updatePickMesh(p: MeshPicker, index: number, m: PickMeshSource): void {
  if (!(index >= 0 && index < p.meshes.length) || p.meshes[index] === null) return;
  (p.meshes as (PickMesh | null)[])[index] = copyMesh(m, `pick: mesh ${index} (${m.name})`);
}

function copyMesh(m: PickMeshSource, where: string): PickMesh {
  const vc = m.vertexCount;
  const half = 12; // the static layout's 24 B in u16 units
  if (m.vertices.byteLength !== vc * half * 2) fail(`${where}: ${m.vertices.byteLength} vertex bytes, expected ${vc} × 24`);
  const vb = m.vertices.byteOffset % 2 === 0 ? m.vertices : m.vertices.slice();
  const u16 = new Uint16Array(vb.buffer, vb.byteOffset, vc * half);
  const positions = new Float32Array(vc * 3), uv = new Uint16Array(vc * 2);
  const lo = m.aabbMin, hi = m.aabbMax;
  for (let v = 0; v < vc; v++) {
    const h = v * half;
    for (let k = 0; k < 3; k++) positions[v * 3 + k] = lo[k] + (u16[h + k] / 65535) * (hi[k] - lo[k]);
    uv[v * 2] = u16[h + 8]; uv[v * 2 + 1] = u16[h + 9];
  }
  const isz = m.indexFormat === 'uint16' ? 2 : 4;
  const ib = m.indices.byteOffset % isz === 0 ? m.indices : m.indices.slice();
  const total = ib.byteLength / isz;
  const src = isz === 2 ? new Uint16Array(ib.buffer, ib.byteOffset, total) : new Uint32Array(ib.buffer, ib.byteOffset, total);
  const subs = m.submeshes;
  const submeshStart = new Int32Array(subs.length + 1);
  let tris = 0;
  for (let s = 0; s < subs.length; s++) { submeshStart[s] = tris; tris += Math.floor(subs[s].indexCount / 3); }
  submeshStart[subs.length] = tris;
  const indices = vc <= 65536 ? new Uint16Array(tris * 3) : new Uint32Array(tris * 3);
  for (let s = 0; s < subs.length; s++) {
    const sm = subs[s], base = sm.baseVertex ?? 0, first = sm.firstIndex, o = submeshStart[s] * 3, len = (submeshStart[s + 1] - submeshStart[s]) * 3;
    if (!(first >= 0 && first + len <= total)) fail(`${where} submesh ${s}: index range out of bounds`);
    for (let k = 0; k < len; k++) {
      const x = src[first + k] + base;
      if (!(x < vc)) fail(`${where} submesh ${s}: index ${src[first + k]} + ${base} ≥ vertexCount ${vc}`);
      indices[o + k] = x;
    }
  }
  const uvMin = new Float64Array([m.uvMin[0], m.uvMin[1]]);
  const uvScale = new Float64Array([(m.uvMax[0] - m.uvMin[0]) / 65535, (m.uvMax[1] - m.uvMin[1]) / 65535]);
  return { positions, uv, uvMin, uvScale, indices, submeshStart, ...buildBvh(positions, indices, tris) };
}

/** The BVH of a copy (median splits, LEAF triangles per leaf). Load-time work: it allocates. */
function buildBvh(pos: Float32Array, idx: Uint16Array | Uint32Array, tris: number): { nodes: Float32Array; links: Uint32Array; order: Uint32Array } {
  const order = new Uint32Array(tris);
  if (tris === 0) return { nodes: new Float32Array(0), links: new Uint32Array(0), order };
  // Triangle boxes and centroids.
  const tb = new Float32Array(tris * 6), cen = new Float32Array(tris * 3);
  for (let t = 0; t < tris; t++) {
    order[t] = t;
    for (let k = 0; k < 3; k++) {
      const a = pos[idx[t * 3] * 3 + k], b = pos[idx[t * 3 + 1] * 3 + k], c = pos[idx[t * 3 + 2] * 3 + k];
      const mn = Math.min(a, b, c), mx = Math.max(a, b, c);
      tb[t * 6 + k] = mn; tb[t * 6 + 3 + k] = mx; cen[t * 3 + k] = (mn + mx) * 0.5;
    }
  }
  // Full leaves but the last: ceil(tris / LEAF) of them, and one fewer inner nodes.
  const cap = 2 * Math.ceil(tris / LEAF);
  const nodes = new Float32Array(cap * 6), links = new Uint32Array(cap * 2);
  const work: number[] = [0, 0, tris]; // node, first, end
  let count = 1;
  while (work.length > 0) {
    const end = work.pop()!, first = work.pop()!, node = work.pop()!;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let k = first; k < end; k++) {
      const t = order[k], b = t * 6, c = t * 3;
      x0 = Math.min(x0, tb[b]); y0 = Math.min(y0, tb[b + 1]); z0 = Math.min(z0, tb[b + 2]);
      x1 = Math.max(x1, tb[b + 3]); y1 = Math.max(y1, tb[b + 4]); z1 = Math.max(z1, tb[b + 5]);
      cx0 = Math.min(cx0, cen[c]); cy0 = Math.min(cy0, cen[c + 1]); cz0 = Math.min(cz0, cen[c + 2]);
      cx1 = Math.max(cx1, cen[c]); cy1 = Math.max(cy1, cen[c + 1]); cz1 = Math.max(cz1, cen[c + 2]);
    }
    const o = node * 6;
    nodes[o] = x0; nodes[o + 1] = y0; nodes[o + 2] = z0; nodes[o + 3] = x1; nodes[o + 4] = y1; nodes[o + 5] = z1;
    if (end - first <= LEAF) { links[node * 2] = first; links[node * 2 + 1] = end - first; continue; }
    const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    // The left half: half the leaves (rounded up), all of them full.
    const mid = first + LEAF * Math.ceil(Math.ceil((end - first) / LEAF) / 2);
    selectNth(order, cen, axis, first, end, mid);
    const left = count;
    count += 2;
    links[node * 2] = left; links[node * 2 + 1] = 0;
    work.push(left + 1, mid, end, left, first, mid);
  }
  return { nodes: nodes.slice(0, count * 6), links: links.slice(0, count * 2), order };
}

/** Reorders order[first, end) so that entry nth has the centroid it would have sorted on `axis`, smaller ones before it. */
function selectNth(order: Uint32Array, cen: Float32Array, axis: number, first: number, end: number, nth: number): void {
  let lo = first, hi = end - 1;
  while (hi > lo) {
    const pivot = cen[order[(lo + hi) >> 1] * 3 + axis];
    let i = lo, j = hi;
    while (i <= j) {
      while (cen[order[i] * 3 + axis] < pivot) i++;
      while (cen[order[j] * 3 + axis] > pivot) j--;
      if (i <= j) { const t = order[i]; order[i] = order[j]; order[j] = t; i++; j--; }
    }
    if (nth <= j) hi = j;
    else if (nth >= i) lo = i;
    else return;
  }
}

/** The scene's dynamic instance slots, read where the renderer keeps them (src/render/dynamic-draws.ts DynamicSet). */
export interface PickInstances {
  /** Slots ever used: slots 1 … count − 1 are read (slot 0 is the null slot). */
  readonly count: number;
  /** Live handle per slot, 0 while free. */
  readonly handles: Int32Array;
  /** Draw-only copies of static placements already tested in double precision. */
  readonly staticSlot?: Uint8Array;
  readonly mesh: Int32Array;
  readonly visible: Uint8Array;
  /** 8 floats per slot: px py pz s | qx qy qz qw. */
  readonly transforms: Float32Array;
  /** 4 floats per slot, the per-axis ratios; empty in a scene without stretch. */
  readonly stretch: Float32Array;
}

// Scratch, so the per-instance test takes and returns no doubles (V8 boxes them across calls it does not inline).
/** The instance in test: position xyz, rotation xyzw, axis scale xyz. */
const place = new Float64Array(10);
/** The caller's ray: origin xyz, direction xyz. */
const wray = new Float64Array(6);
/** BVH nodes still to visit. A median split halves every node, so 2 · 32 levels cover any mesh. */
const stack = new Int32Array(64);
/** Where enterBox's ray enters the box. */
const entry = new Float64Array(1);

/** The local ray of the instance in test: origin xyz, direction xyz, inverse direction xyz, nearest hit so far. */
const lray = new Float64Array(10);

/**
 * 1 when the local ray (lray) enters node's box at some t in [0, nearest hit so far], with entry[0] = that t, else 0.
 * An axis the ray runs along (d = 0) is a slab test of the origin alone. Reads the ray from lray: doubles passed to
 * a call V8 does not inline are boxed.
 */
function enterBox(nodes: Float32Array, node: number): number {
  const b = node * 6, r = lray;
  let t0 = 0, t1 = r[9];
  for (let k = 0; k < 3; k++) {
    const o = r[k], d = r[3 + k], lo = nodes[b + k], hi = nodes[b + 3 + k];
    if (d === 0) { if (o < lo || o > hi) return 0; continue; }
    const inv = r[6 + k], a = (lo - o) * inv, c = (hi - o) * inv;
    if (a < c) { if (a > t0) t0 = a; if (c < t1) t1 = c; } else { if (c > t0) t0 = c; if (a < t1) t1 = a; }
  }
  entry[0] = t0;
  return t0 <= t1 ? 1 : 0;
}

/**
 * Nearest triangle along ray r (Float32Array(6) origin, direction; picking.ts rayFromCss) among the static
 * placements and the live, visible dynamic instances of the meshes that take part. Writes it to hit (reset first)
 * and returns whether there was one. Hits behind the origin do not count. `mask`: a camera view's (src/scene/views.ts):
 * statics whose visibility bits it does not admit are skipped (the dynamic instances' come in `inst.visible`, filtered
 * by the caller). Allocation-free.
 */
export function pickMeshes(p: MeshPicker, r: ArrayLike<number>, inst: PickInstances, hit: MeshHit, mask = 0xffffffff): boolean {
  p.handle = 0;
  resetMeshHit(hit);
  for (let k = 0; k < 6; k++) wray[k] = r[k];
  const sp = p.staticPlace;
  mask >>>= 0;
  for (let i = 0; i < p.staticCount; i++) {
    if (((p.staticVisibility[i] & mask) >>> 0) === 0) continue;
    for (let k = 0; k < STATIC_FLOATS; k++) place[k] = sp[i * STATIC_FLOATS + k];
    testInstance(p, p.meshes[p.staticMesh[i]]!, p.staticMesh[i], 0, p.staticIndex[i], hit);
  }
  const tr = inst.transforms, st = inst.stretch, stretched = st.length > 0, meshes = p.meshes, n = meshes.length;
  for (let slot = 1; slot < inst.count; slot++) {
    const handle = inst.handles[slot];
    if (handle === 0 || inst.visible[slot] === 0 || inst.staticSlot?.[slot]) continue;
    const mesh = inst.mesh[slot];
    if (!(mesh >= 0 && mesh < n)) continue;
    const pm = meshes[mesh];
    if (pm === null) continue;
    const b = slot * 8, s = tr[b + 3];
    place[0] = tr[b]; place[1] = tr[b + 1]; place[2] = tr[b + 2];
    place[3] = tr[b + 4]; place[4] = tr[b + 5]; place[5] = tr[b + 6]; place[6] = tr[b + 7];
    if (stretched) { place[7] = s * st[slot * 4]; place[8] = s * st[slot * 4 + 1]; place[9] = s * st[slot * 4 + 2]; } else { place[7] = s; place[8] = s; place[9] = s; }
    testInstance(p, pm, mesh, handle, -1, hit);
  }
  return hit.t < Infinity;
}

/** Tests the instance in `place` and writes a nearer hit to h. */
function testInstance(picker: MeshPicker, pm: PickMesh, mesh: number, handle: number, staticIndex: number, h: MeshHit): void {
  const ax = place[7], ay = place[8], az = place[9];
  if (ax === 0 || ay === 0 || az === 0) return;
  // The ray in local space: rotate by the conjugate, divide by the axis scale.
  const qx = -place[3], qy = -place[4], qz = -place[5], qw = place[6];
  let vx = wray[0] - place[0], vy = wray[1] - place[1], vz = wray[2] - place[2];
  // v + 2w(q × v) + 2 q × (q × v) for the unit quaternion (qx, qy, qz, qw).
  let cx = qy * vz - qz * vy, cy = qz * vx - qx * vz, cz = qx * vy - qy * vx;
  let ox = vx + 2 * (qw * cx + qy * cz - qz * cy), oy = vy + 2 * (qw * cy + qz * cx - qx * cz), oz = vz + 2 * (qw * cz + qx * cy - qy * cx);
  vx = wray[3]; vy = wray[4]; vz = wray[5];
  cx = qy * vz - qz * vy; cy = qz * vx - qx * vz; cz = qx * vy - qy * vx;
  let dx = vx + 2 * (qw * cx + qy * cz - qz * cy), dy = vy + 2 * (qw * cy + qz * cx - qx * cz), dz = vz + 2 * (qw * cz + qx * cy - qy * cx);
  ox /= ax; oy /= ay; oz /= az; dx /= ax; dy /= ay; dz /= az;
  const nodes = pm.nodes, links = pm.links, order = pm.order;
  if (nodes.length === 0) return;
  const pos = pm.positions, idx = pm.indices;
  const r = lray;
  r[0] = ox; r[1] = oy; r[2] = oz; r[3] = dx; r[4] = dy; r[5] = dz; r[6] = 1 / dx; r[7] = 1 / dy; r[8] = 1 / dz; r[9] = h.t;
  let best = h.t, found = -1, bu = 0, bv = 0;
  let sp = 0;
  stack[sp++] = 0;
  while (sp > 0) {
    const node = stack[--sp];
    if (enterBox(nodes, node) === 0) continue;
    const n = links[node * 2 + 1];
    if (n === 0) {
      // Nearer child first: pushed last.
      const a = links[node * 2], b = a + 1;
      const hitA = enterBox(nodes, a), tA = entry[0];
      const hitB = enterBox(nodes, b), tB = entry[0];
      if (hitA !== 0 && hitB !== 0) {
        if (tA <= tB) { stack[sp++] = b; stack[sp++] = a; } else { stack[sp++] = a; stack[sp++] = b; }
      } else if (hitA !== 0) stack[sp++] = a;
      else if (hitB !== 0) stack[sp++] = b;
      continue;
    }
    // Möller–Trumbore, both sides.
    for (let k = links[node * 2], e = k + n; k < e; k++) {
      const t = order[k];
      const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
      const x0 = pos[i0], y0 = pos[i0 + 1], z0 = pos[i0 + 2];
      const e1x = pos[i1] - x0, e1y = pos[i1 + 1] - y0, e1z = pos[i1 + 2] - z0;
      const e2x = pos[i2] - x0, e2y = pos[i2 + 1] - y0, e2z = pos[i2 + 2] - z0;
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (det === 0) continue;
      const inv = 1 / det;
      const sx = ox - x0, sy = oy - y0, sz = oz - z0;
      const u = (sx * px + sy * py + sz * pz) * inv;
      if (u < 0 || u > 1) continue;
      const qx2 = sy * e1z - sz * e1y, qy2 = sz * e1x - sx * e1z, qz2 = sx * e1y - sy * e1x;
      const v = (dx * qx2 + dy * qy2 + dz * qz2) * inv;
      if (v < 0 || u + v > 1) continue;
      const d = (e2x * qx2 + e2y * qy2 + e2z * qz2) * inv;
      if (d < 0 || d >= best) continue;
      best = d; found = t; bu = u; bv = v; r[9] = d;
    }
  }
  if (found < 0) return;
  let sub = 0;
  while (pm.submeshStart[sub + 1] <= found) sub++;
  h.t = best; picker.handle = handle; h.staticIndex = staticIndex; h.mesh = mesh; h.submesh = sub; h.triangle = found - pm.submeshStart[sub];
  h.point[0] = wray[0] + wray[3] * best; h.point[1] = wray[1] + wray[4] * best; h.point[2] = wray[2] + wray[5] * best;
  const j0 = idx[found * 3], j1 = idx[found * 3 + 1], j2 = idx[found * 3 + 2], w0 = 1 - bu - bv;
  const uv = pm.uv, um = pm.uvMin, us = pm.uvScale;
  h.uv[0] = um[0] + us[0] * (w0 * uv[j0 * 2] + bu * uv[j1 * 2] + bv * uv[j2 * 2]);
  h.uv[1] = um[1] + us[1] * (w0 * uv[j0 * 2 + 1] + bu * uv[j1 * 2 + 1] + bv * uv[j2 * 2 + 1]);
  // Front normal: the local e1 × e2 through the inverse transpose of rotate · scale, rotate(q, n ⊘ axes).
  const a0 = j0 * 3, a1 = j1 * 3, a2 = j2 * 3;
  const f1x = pos[a1] - pos[a0], f1y = pos[a1 + 1] - pos[a0 + 1], f1z = pos[a1 + 2] - pos[a0 + 2];
  const f2x = pos[a2] - pos[a0], f2y = pos[a2 + 1] - pos[a0 + 1], f2z = pos[a2 + 2] - pos[a0 + 2];
  vx = (f1y * f2z - f1z * f2y) / ax; vy = (f1z * f2x - f1x * f2z) / ay; vz = (f1x * f2y - f1y * f2x) / az;
  const rx = place[3], ry = place[4], rz = place[5];
  cx = ry * vz - rz * vy; cy = rz * vx - rx * vz; cz = rx * vy - ry * vx;
  const nx = vx + 2 * (qw * cx + ry * cz - rz * cy), ny = vy + 2 * (qw * cy + rz * cx - rx * cz), nz = vz + 2 * (qw * cz + rx * cy - ry * cx);
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  h.normal[0] = nx / len; h.normal[1] = ny / len; h.normal[2] = nz / len;
}
