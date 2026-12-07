// Triangle picking against the meshes a scene opts into (SceneOptions.pick). When the scene is built, the picker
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
// The input types are structural (the fields of src/render/content-types.ts MeshDesc and StaticInstanceDesc that
// picking reads), so this module depends on core only.

import { fail } from '../core/assert.ts';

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
}

/** The fields of a static placement (StaticInstanceDesc) that picking reads. */
export interface PickStaticSource {
  readonly mesh: number;
  readonly position?: ArrayLike<number>;
  readonly rotation?: ArrayLike<number>;
  readonly scale?: number | ArrayLike<number>;
}

/** The fields of scene content (SceneContent) that picking reads. */
export interface PickContentSource {
  readonly meshes: readonly PickMeshSource[];
  readonly statics?: readonly PickStaticSource[];
}

/** SceneOptions.pick: the meshes a pick can hit. */
export interface PickOptions {
  /** Mesh names or indices. Each mesh must use the static vertex layout and have no morph targets. */
  readonly meshes: readonly (string | number)[];
}

/** The nearest triangle a pick found (createMeshHit). */
export interface MeshHit {
  /** Handle of the dynamic instance hit, or 0 for a static placement. */
  handle: number;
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

export function createMeshHit(): MeshHit {
  return {
    handle: 0, staticIndex: -1, mesh: -1, submesh: -1, triangle: -1, t: Infinity,
    point: new Float32Array(3), normal: new Float32Array(3), uv: new Float32Array(2),
  };
}

export function resetMeshHit(h: MeshHit): MeshHit {
  h.handle = 0; h.staticIndex = -1; h.mesh = -1; h.submesh = -1; h.triangle = -1; h.t = Infinity;
  return h;
}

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
  /** Local bounds of the positions: min xyz, max xyz. */
  readonly box: Float64Array;
}

/** Floats per static placement: position xyz, rotation xyzw, scale xyz. */
const STATIC_FLOATS = 10;

export interface MeshPicker {
  /** Per mesh index: its picking copy, or null for a mesh that does not take part. */
  readonly meshes: readonly (PickMesh | null)[];
  /** Static placements of the meshes that take part. */
  readonly staticCount: number;
  readonly staticPlace: Float64Array;
  readonly staticMesh: Int32Array;
  /** Their indices in SceneContent.statics. */
  readonly staticIndex: Int32Array;
  /** CPU bytes the picker holds. */
  readonly bytes: number;
}

/**
 * Checks the options and copies what picking needs from the content. Throws EngineError for an unknown mesh, a
 * mesh in another layout than static or with morph targets, and an index out of its mesh's vertex range.
 */
export function createMeshPicker(content: PickContentSource, options: PickOptions): MeshPicker {
  const n = content.meshes.length;
  const meshes: (PickMesh | null)[] = new Array<PickMesh | null>(n).fill(null);
  if (!options || !Array.isArray(options.meshes)) fail('pick: expected { meshes: (string | number)[] }');
  let bytes = 0;
  for (const key of options.meshes) {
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
    bytes += pm.positions.byteLength + pm.uv.byteLength + pm.indices.byteLength + pm.submeshStart.byteLength + 64;
  }
  const statics = content.statics ?? [];
  let count = 0;
  for (const s of statics) if (s.mesh >= 0 && s.mesh < n && meshes[s.mesh] !== null) count++;
  const place = new Float64Array(count * STATIC_FLOATS), staticMesh = new Int32Array(count), staticIndex = new Int32Array(count);
  let k = 0;
  for (let j = 0; j < statics.length; j++) {
    const s = statics[j];
    if (!(s.mesh >= 0 && s.mesh < n && meshes[s.mesh] !== null)) continue;
    const b = k * STATIC_FLOATS, p = s.position, q = s.rotation, sc = s.scale ?? 1;
    place[b] = p ? p[0] : 0; place[b + 1] = p ? p[1] : 0; place[b + 2] = p ? p[2] : 0;
    place[b + 3] = q ? q[0] : 0; place[b + 4] = q ? q[1] : 0; place[b + 5] = q ? q[2] : 0; place[b + 6] = q ? q[3] : 1;
    if (typeof sc === 'number') { place[b + 7] = sc; place[b + 8] = sc; place[b + 9] = sc; } else { place[b + 7] = sc[0]; place[b + 8] = sc[1]; place[b + 9] = sc[2]; }
    staticMesh[k] = s.mesh; staticIndex[k] = j;
    k++;
  }
  bytes += place.byteLength + staticMesh.byteLength + staticIndex.byteLength;
  return { meshes, staticCount: count, staticPlace: place, staticMesh, staticIndex, bytes };
}

function copyMesh(m: PickMeshSource, where: string): PickMesh {
  const vc = m.vertexCount;
  const half = 12; // the static layout's 24 B in u16 units
  if (m.vertices.byteLength !== vc * half * 2) fail(`${where}: ${m.vertices.byteLength} vertex bytes, expected ${vc} × 24`);
  const vb = m.vertices.byteOffset % 2 === 0 ? m.vertices : m.vertices.slice();
  const u16 = new Uint16Array(vb.buffer, vb.byteOffset, vc * half);
  const positions = new Float32Array(vc * 3), uv = new Uint16Array(vc * 2);
  const box = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  const lo = m.aabbMin, hi = m.aabbMax;
  for (let v = 0; v < vc; v++) {
    const h = v * half;
    for (let k = 0; k < 3; k++) {
      const x = (positions[v * 3 + k] = lo[k] + (u16[h + k] / 65535) * (hi[k] - lo[k]));
      if (x < box[k]) box[k] = x;
      if (x > box[k + 3]) box[k + 3] = x;
    }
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
  return { positions, uv, uvMin, uvScale, indices, submeshStart, box };
}

/** The scene's dynamic instance slots, read where the renderer keeps them (src/render/dynamic-draws.ts DynamicSet). */
export interface PickInstances {
  /** Slots ever used: slots 1 … count − 1 are read (slot 0 is the null slot). */
  readonly count: number;
  /** Live handle per slot, 0 while free. */
  readonly handles: Int32Array;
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

/**
 * Nearest triangle along ray r (Float32Array(6) origin, direction; picking.ts rayFromCss) among the static
 * placements and the live, visible dynamic instances of the meshes that take part. Writes it to hit (reset first)
 * and returns whether there was one. Hits behind the origin do not count. Allocation-free.
 */
export function pickMeshes(p: MeshPicker, r: ArrayLike<number>, inst: PickInstances, hit: MeshHit): boolean {
  resetMeshHit(hit);
  for (let k = 0; k < 6; k++) wray[k] = r[k];
  const sp = p.staticPlace;
  for (let i = 0; i < p.staticCount; i++) {
    for (let k = 0; k < STATIC_FLOATS; k++) place[k] = sp[i * STATIC_FLOATS + k];
    testInstance(p.meshes[p.staticMesh[i]]!, p.staticMesh[i], 0, p.staticIndex[i], hit);
  }
  const tr = inst.transforms, st = inst.stretch, stretched = st.length > 0, meshes = p.meshes, n = meshes.length;
  for (let slot = 1; slot < inst.count; slot++) {
    const handle = inst.handles[slot];
    if (handle === 0 || inst.visible[slot] === 0) continue;
    const mesh = inst.mesh[slot];
    if (!(mesh >= 0 && mesh < n)) continue;
    const pm = meshes[mesh];
    if (pm === null) continue;
    const b = slot * 8, s = tr[b + 3];
    place[0] = tr[b]; place[1] = tr[b + 1]; place[2] = tr[b + 2];
    place[3] = tr[b + 4]; place[4] = tr[b + 5]; place[5] = tr[b + 6]; place[6] = tr[b + 7];
    if (stretched) { place[7] = s * st[slot * 4]; place[8] = s * st[slot * 4 + 1]; place[9] = s * st[slot * 4 + 2]; } else { place[7] = s; place[8] = s; place[9] = s; }
    testInstance(pm, mesh, handle, -1, hit);
  }
  return hit.t < Infinity;
}

/** Tests the instance in `place` and writes a nearer hit to h. */
function testInstance(pm: PickMesh, mesh: number, handle: number, staticIndex: number, h: MeshHit): void {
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
  // Bounds first: the slab test against the local box, within [0, nearest so far].
  const box = pm.box;
  let t0 = 0, t1 = h.t;
  for (let k = 0; k < 3; k++) {
    const o = k === 0 ? ox : k === 1 ? oy : oz, d = k === 0 ? dx : k === 1 ? dy : dz;
    if (d === 0) { if (o < box[k] || o > box[k + 3]) return; continue; }
    let a = (box[k] - o) / d, b = (box[k + 3] - o) / d;
    if (a > b) { const t = a; a = b; b = t; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return;
  }
  // Möller–Trumbore, both sides.
  const pos = pm.positions, idx = pm.indices, tris = pm.submeshStart[pm.submeshStart.length - 1];
  let best = h.t, found = -1, bu = 0, bv = 0;
  for (let t = 0; t < tris; t++) {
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
    const kx = sy * e1z - sz * e1y, ky = sz * e1x - sx * e1z, kz = sx * e1y - sy * e1x;
    const v = (dx * kx + dy * ky + dz * kz) * inv;
    if (v < 0 || u + v > 1) continue;
    const d = (e2x * kx + e2y * ky + e2z * kz) * inv;
    if (d < 0 || d >= best) continue;
    best = d; found = t; bu = u; bv = v;
  }
  if (found < 0) return;
  let sub = 0;
  while (pm.submeshStart[sub + 1] <= found) sub++;
  h.t = best; h.handle = handle; h.staticIndex = staticIndex; h.mesh = mesh; h.submesh = sub; h.triangle = found - pm.submeshStart[sub];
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
