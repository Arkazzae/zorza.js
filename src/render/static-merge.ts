// Load-time merge of static geometry. A static mesh placed exactly once has
// nothing to instance, so its submeshes are transformed to world space and
// concatenated with every other such submesh in the same spatial chunk that
// shares material, tint, lightmap atlas, light mask and vertex colours or their absence. The renderer then draws each group with one
// call instead of one call per placed mesh, so statics live in a few big
// buffers. Meshes placed more than once stay instanced, so do meshes with
// morph targets (their vertices move by per-instance weights), and so do meshes of
// more than MERGE_MAX_VERTICES vertices: merging saves one draw call per mesh,
// which matters for many small meshes and not next to the vertex work of a big
// one, while decoding and re-encoding its vertices costs load time.
//
// A placement with a per-axis scale (StaticInstanceDesc.scale as three numbers,
// mirrors included) is baked exactly, by the packer's rule (src/core/math/
// bake-frame.ts): positions through rotation · scale, normals through the inverse
// transpose, tangents through the map with their handedness recomputed, and the
// winding of a mirrored placement flipped. A uniform placement is baked by the
// arithmetic it always was, so its merged vertices are the same bytes.
//
// Pure: no GPU access, so it is tested in Node.
//
// The planning of a scene's statics into chunks (the second half of this file) is here too: it is what calls the merge,
// and both load with the engine, so one file costs less than two.

import { bakeFrame, linearTRS } from '../core/math/bake-frame.ts';
import type { MaterialDesc, MeshDesc } from '../scene-contract/content-types.ts';
import { ALPHA_BLEND, FEATURE_IMPOSTOR, optional } from './materials.ts';
import type { ResolvedStatic } from './content-defaults.ts';
import { decodeVertices, drain, encodeSteps, type VertexStreams } from './vertex-layout.ts';
import * as mat34 from '../core/math/mat34.ts';
import * as aabb from '../core/math/aabb.ts';
import { DEFAULT_VISIBILITY } from '../scene-contract/views.ts';

/**
 * A static's scale as three numbers when it is not one positive uniform scale (a per-axis scale, or a negative one: a
 * mirror), else null: such a placement is drawn as it always was. Three equal positive numbers count as uniform.
 */
export function staticAxes(scale: number | ArrayLike<number>): [number, number, number] | null {
  if (typeof scale === 'number') return scale > 0 ? null : [scale, scale, scale];
  const x = scale[0], y = scale[1], z = scale[2];
  return x === y && y === z && x > 0 ? null : [x, y, z];
}

/** The uniform scale of a static whose staticAxes is null. */
export function staticUniform(scale: number | ArrayLike<number>): number {
  return typeof scale === 'number' ? scale : scale[0];
}

export interface MergeInput {
  readonly meshes: readonly MeshDesc[];
  readonly statics: readonly ResolvedStatic[];
  /** Per material: true when it may be merged (not blended). */
  /** `attributes` are those of the placed mesh: a scene without hooks has no use for them and keeps such a mesh instanced. */
  readonly mergeableMaterial: (material: number, attributes?: MeshDesc['attributes']) => boolean;
  /** Spatial chunk of each static; merging never crosses chunks, so chunks stay cullable. */
  readonly chunkOf?: (staticIndex: number) => number;
  /** Meshes with more vertices stay instanced (default MERGE_MAX_VERTICES). */
  readonly maxVertices?: number;
  /**
   * Placements of each mesh in the whole scene (default: counted over `statics`). A scene edit merges one chunk's
   * statics with the scene's counts, so a mesh placed once in the scene merges as a build of the whole scene would.
   */
  readonly uses?: ArrayLike<number>;
  /**
   * A scene edit's: the statics a build baked with a scale per axis, whose meshes have no stretch twins to be instanced
   * with. For them staysInstanced takes neither the count of placements nor the vertex limit as a reason; the edit
   * refuses one it still calls instanced.
   */
  readonly baked?: (s: ResolvedStatic) => boolean;
}

/**
 * How vertex attributes follow their vertices into a merged mesh, set by hook-streams.ts, which a scene with hooks
 * loads. It stays set for the page, so a scene without hooks says by itself that its meshes with attributes stay
 * instanced (MergeInput.mergeableMaterial).
 */
export const carried: { m?: AttributeMerge } = {};

/** The vertex attributes of meshes being merged: what must agree for two to share a merged mesh, and the joined streams. */
export interface AttributeMerge {
  /** Names, sizes and formats in order; '' for a mesh without attributes. */
  key(mesh: MeshDesc): string;
  /** The attributes of the merged mesh whose vertices are `verts` of each unit's mesh, in the units' order. */
  join(meshes: readonly MeshDesc[], units: readonly { readonly mesh: number; readonly verts: Int32Array }[]): { attributes?: MeshDesc['attributes'] };
}

/** Largest mesh, in vertices, that is merged; bigger ones are drawn as they are. */
export const MERGE_MAX_VERTICES = 16384;

export interface MergedStatic {
  /** Index of the merged mesh in MergeResult.meshes. */
  readonly mesh: number;
  readonly chunk: number;
  readonly material: number;
  readonly tint: readonly number[];
  /** Lightmap atlas, or −1 (uv1 already carries the atlas placement). */
  readonly atlas: number;
  readonly lightMask: number;
  /** Source static indices merged into this one. */
  readonly sources: readonly number[];
}

export interface MergeResult {
  /** Statics left for instancing (indices into input.statics). */
  readonly instanced: number[];
  /** New meshes, one submesh each, positions in world space. */
  readonly meshes: MeshDesc[];
  readonly merged: MergedStatic[];
}

const WHITE = [1, 1, 1, 1];

function readIndices(m: MeshDesc): Uint16Array | Uint32Array {
  const isz = m.indexFormat === 'uint32' ? 4 : 2;
  const n = m.indices.byteLength / isz;
  const bytes = m.indices.byteOffset % isz === 0 ? m.indices : m.indices.slice();
  return isz === 4 ? new Uint32Array(bytes.buffer, bytes.byteOffset, n) : new Uint16Array(bytes.buffer, bytes.byteOffset, n);
}

interface Unit {
  stat: number;
  mesh: number;
  /** Source vertex ids in first-use order. */
  verts: Int32Array;
  /** Indices remapped to positions in `verts`. */
  local: Uint32Array;
}

/**
 * Whether the statics drawn with a material may be merged; the build of both backends, scene edits and the stretch plan
 * ask it. A blended one is drawn far to near per instance, a vertex stage works in the mesh's own space, an impostor's
 * quad turns to the camera about its instance, and a bump height in the mesh's space is measured there.
 */
export function materialMerges(alpha: number, vertexStage: boolean, features: number, desc: MaterialDesc): boolean {
  return alpha !== ALPHA_BLEND && !vertexStage && (features & FEATURE_IMPOSTOR) === 0 && !optional.m?.ownSpace?.(desc);
}

/**
 * Whether static `si` stays instanced rather than merged: its mesh is placed more than once (`uses` counts the
 * placements per mesh), skinned, over `maxVertices` vertices, has morph targets or a secondary UV set, or vertex
 * attributes that nothing carries (`carried`) or that edits may update (`mutable`), or one of its materials may not be
 * merged. mergeStatics decides with it, and the scene build asks it ahead (which placements with a per-axis scale need
 * stretch twins).
 * `uses` null says neither the count of placements nor the vertex limit is a reason (MergeInput.baked).
 */
export function staysInstanced(
  meshes: readonly MeshDesc[], statics: readonly ResolvedStatic[], uses: ArrayLike<number> | null, si: number,
  mergeableMaterial: MergeInput['mergeableMaterial'], maxVertices = MERGE_MAX_VERTICES,
): boolean {
  const s = statics[si], m = meshes[s.mesh];
  const materialOf = (k: number): number => s.materials?.[k] ?? m.submeshes[k].material;
  // Keep the vertex order of meshes with morph deltas, an independent material UV stream or attributes edits update.
  // A placement with user values keeps a record of its own (merged geometry has none to hold them), and so does one
  // that asks not to be merged (a scene edit's `merge: false`: a mesh whose vertices edits update in place).
  return !((uses === null || uses[s.mesh] === 1 && m.vertexCount <= maxVertices) && !m.clusterLod && !m.clusterStream && m.layout === 'static' && m.morph === undefined && m.secondaryUv === undefined
    && !(m.attributes?.length && (!carried.m || (m as { readonly mutable?: boolean }).mutable)) && s.user === undefined && s.fields === undefined && s.merge !== false
    && m.submeshes.every((_, k) => mergeableMaterial(materialOf(k), m.attributes)));
}

export function mergeStatics(input: MergeInput): MergeResult {
  return drain(mergeSteps(input));
}

/** mergeStatics in steps, a static or a run of vertices each, for a scene edit, which frames run between. */
export function* mergeSteps(input: MergeInput): Generator<void, MergeResult> {
  const { meshes, statics } = input;
  let uses: ArrayLike<number>;
  if (input.uses !== undefined) uses = input.uses;
  else {
    const counted = new Uint32Array(meshes.length);
    for (const s of statics) counted[s.mesh]++;
    uses = counted;
  }
  const instanced: number[] = [];
  const maxVertices = input.maxVertices ?? MERGE_MAX_VERTICES;
  const groups = new Map<string, { chunk: number; material: number; tint: readonly number[]; atlas: number; lightMask: number; colors: boolean; units: Unit[] }>();
  for (let si = 0; si < statics.length; si++) {
    yield;
    const s = statics[si];
    const m = meshes[s.mesh];
    const materialOf = (k: number): number => s.materials?.[k] ?? m.submeshes[k].material;
    if (staysInstanced(meshes, statics, input.baked?.(s) ? null : uses, si, input.mergeableMaterial, maxVertices)) { instanced.push(si); continue; }
    const indices = readIndices(m);
    for (const [k, sm] of m.submeshes.entries()) {
      const material = materialOf(k);
      const base = sm.baseVertex ?? 0;
      const remap = new Int32Array(m.vertexCount).fill(-1);
      const verts: number[] = [];
      const local = new Uint32Array(sm.indexCount);
      for (let k = 0; k < sm.indexCount; k++) {
        const v = indices[sm.firstIndex + k] + base;
        let r = remap[v];
        if (r < 0) { r = verts.length; remap[v] = r; verts.push(v); }
        local[k] = r;
      }
      const tint = s.tint ? Array.from(s.tint) : WHITE;
      const atlas = s.lightmap ? s.lightmap.atlas : -1;
      const lightMask = (s.lightMask ?? 0xffffffff) >>> 0;
      const chunk = input.chunkOf ? input.chunkOf(si) : 0;
      // uv.zw is a lightmap UV on some meshes and vertex colours on others, so the two never share a merged mesh.
      const colors = m.vertexColors === true;
      const key = `${chunk}|${material}|${tint.join(',')}|${atlas}|${lightMask}${colors ? '|c' : ''}${carried.m?.key(m)}`;
      let g = groups.get(key);
      if (!g) { g = { chunk, material, tint, atlas, lightMask, colors, units: [] }; groups.set(key, g); }
      g.units.push({ stat: si, mesh: s.mesh, verts: Int32Array.from(verts), local });
    }
  }

  const decoded = new Map<number, VertexStreams>();
  const decode = (mi: number): VertexStreams => {
    let d = decoded.get(mi);
    if (!d) {
      const m = meshes[mi];
      d = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
      decoded.set(mi, d);
    }
    return d;
  };

  const outMeshes: MeshDesc[] = [];
  const merged: MergedStatic[] = [];
  for (const g of groups.values()) {
    let vcount = 0, icount = 0;
    for (const u of g.units) { vcount += u.verts.length; icount += u.local.length; }
    const out: VertexStreams = {
      count: vcount,
      positions: new Float32Array(vcount * 3), normals: new Float32Array(vcount * 3),
      tangents: new Float32Array(vcount * 4), uv0: new Float32Array(vcount * 2), uv1: new Float32Array(vcount * 2),
    };
    const indices = vcount > 65535 ? new Uint32Array(icount) : new Uint16Array(icount);
    let vo = 0, io = 0;
    const sources: number[] = [];
    for (const u of g.units) {
      yield;
      sources.push(u.stat);
      bakeUnit(u, statics[u.stat], decode(u.mesh), out, indices, vo, io);
      vo += u.verts.length;
      io += u.local.length;
    }
    let step = Infinity;
    for (const u of g.units) step = Math.min(step, meshes[u.mesh].positionStep ?? Infinity);
    const enc = yield* encodeSteps('static', out, step < Infinity ? step : 0);
    outMeshes.push({
      name: `merged.${outMeshes.length}.m${g.material}`,
      layout: 'static', vertexCount: vcount, vertices: enc.bytes,
      indices: new Uint8Array(indices.buffer), indexFormat: vcount > 65535 ? 'uint32' : 'uint16',
      aabbMin: enc.aabbMin, aabbMax: enc.aabbMax, uvMin: enc.uvMin, uvMax: enc.uvMax, ...enc.grid,
      // The colour bytes pass through decode and encode unchanged: uv1 is plain unorm16, and no lightmap moves it here.
      ...(g.colors ? { vertexColors: true } : {}),
      ...carried.m?.join(meshes, g.units),
      submeshes: [{ firstIndex: 0, indexCount: icount, material: g.material }],
    });
    merged.push({ mesh: outMeshes.length - 1, chunk: g.chunk, material: g.material, tint: g.tint, atlas: g.atlas, lightMask: g.lightMask, sources });
  }
  return { instanced, meshes: outMeshes, merged };
}

/**
 * One unit of a merged mesh: its vertices in world space into out at vertex vo, its indices at io. A plain function, so
 * that the loops run as fast as outside the generator that calls it.
 */
function bakeUnit(u: Unit, s: ResolvedStatic, d: VertexStreams, out: VertexStreams, indices: Uint16Array | Uint32Array, vo: number, io: number): void {
  const [px, py, pz] = [s.position[0], s.position[1], s.position[2]];
  const [qx, qy, qz, qw] = [s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3]];
  const axes = staticAxes(s.scale);
  const lm = s.lightmap;
  const rot = (x: number, y: number, z: number, o: Float32Array, at: number): void => {
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    o[at] = x + qw * tx + (qy * tz - qz * ty);
    o[at + 1] = y + qw * ty + (qz * tx - qx * tz);
    o[at + 2] = z + qw * tz + (qx * ty - qy * tx);
  };
  if (axes !== null) {
    bakeStretched(u, d, out, vo, axes, lm, rot, px, py, pz, qx, qy, qz, qw);
    for (let k = 0; k < u.local.length; k++) indices[io + k] = u.local[k] + vo;
    return;
  }
  const sc = staticUniform(s.scale);
  for (let k = 0; k < u.verts.length; k++) {
    const v = u.verts[k], w = vo + k;
    rot(d.positions[v * 3] * sc, d.positions[v * 3 + 1] * sc, d.positions[v * 3 + 2] * sc, out.positions, w * 3);
    out.positions[w * 3] += px; out.positions[w * 3 + 1] += py; out.positions[w * 3 + 2] += pz;
    rot(d.normals[v * 3], d.normals[v * 3 + 1], d.normals[v * 3 + 2], out.normals, w * 3);
    rot(d.tangents[v * 4], d.tangents[v * 4 + 1], d.tangents[v * 4 + 2], out.tangents, w * 4);
    out.tangents[w * 4 + 3] = d.tangents[v * 4 + 3];
    out.uv0[w * 2] = d.uv0[v * 2]; out.uv0[w * 2 + 1] = d.uv0[v * 2 + 1];
    const u1 = d.uv1![v * 2], v1 = d.uv1![v * 2 + 1];
    out.uv1![w * 2] = lm ? u1 * lm.scale[0] + lm.offset[0] : u1;
    out.uv1![w * 2 + 1] = lm ? v1 * lm.scale[1] + lm.offset[1] : v1;
  }
  for (let k = 0; k < u.local.length; k++) indices[io + k] = u.local[k] + vo;
}

/**
 * One unit of a placement with a per-axis scale `axes`, baked into out at vertex vo: positions rot(axes ⊙ p) + position,
 * the frame by the packer's rule (bakeFrame), uv0 as it is and uv1 through the lightmap placement, as for any static.
 * A mirror flips the winding of the unit's triangles in place.
 */
function bakeStretched(
  u: Unit, d: VertexStreams, out: VertexStreams, vo: number, axes: readonly number[], lm: ResolvedStatic['lightmap'],
  rot: (x: number, y: number, z: number, o: Float32Array, at: number) => void,
  px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number,
): void {
  const sx = axes[0], sy = axes[1], sz = axes[2];
  const m: number[] = [], nm: number[] = [], f = [0, 0, 0, 0, 0, 0, 0];
  const det = linearTRS(qx, qy, qz, qw, sx, sy, sz, m, nm);
  for (let k = 0; k < u.verts.length; k++) {
    const v = u.verts[k], w = vo + k;
    rot(d.positions[v * 3] * sx, d.positions[v * 3 + 1] * sy, d.positions[v * 3 + 2] * sz, out.positions, w * 3);
    out.positions[w * 3] += px; out.positions[w * 3 + 1] += py; out.positions[w * 3 + 2] += pz;
    bakeFrame(m, nm, d.normals[v * 3], d.normals[v * 3 + 1], d.normals[v * 3 + 2],
      d.tangents[v * 4], d.tangents[v * 4 + 1], d.tangents[v * 4 + 2], d.tangents[v * 4 + 3], true, f);
    out.normals[w * 3] = f[0]; out.normals[w * 3 + 1] = f[1]; out.normals[w * 3 + 2] = f[2];
    out.tangents[w * 4] = f[3]; out.tangents[w * 4 + 1] = f[4]; out.tangents[w * 4 + 2] = f[5]; out.tangents[w * 4 + 3] = f[6];
    out.uv0[w * 2] = d.uv0[v * 2]; out.uv0[w * 2 + 1] = d.uv0[v * 2 + 1];
    const u1 = d.uv1![v * 2], v1 = d.uv1![v * 2 + 1];
    out.uv1![w * 2] = lm ? u1 * lm.scale[0] + lm.offset[0] : u1;
    out.uv1![w * 2 + 1] = lm ? v1 * lm.scale[1] + lm.offset[1] : v1;
  }
  if (det < 0) for (let t = 0; t < u.local.length; t += 3) { const a = u.local[t + 1]; u.local[t + 1] = u.local[t + 2]; u.local[t + 2] = a; }
}

// Load-time planning of a scene's statics, pure (no GPU work), shared by both renderers: which chunk each static goes
// in (a cell of the chunk size, a no-cast material's statics in chunks of their own), which are merged into a chunk's
// geometry and which drawn as instances (static-merge.ts), and which are drawn through the dynamic set instead. The
// WebGPU scene records each chunk's bundles from the plan (static-world.ts); the WebGL 2 scene draws each merged mesh
// as one instance of the dynamic set (gl/static-plan.ts).

/** Load-time planning, pure: chunk assignment and merge (tested in Node). */
/**
 * When the CPU culls through a hierarchy (cull-tree.ts, loaded then) instead of the flat loop, chosen at scene build
 * from the counts: static chunks on WebGPU, static instances on WebGL 2. Tests and benches set `force` (true: always,
 * false: never) before they create a scene. Below the counts the flat loop wins or there is little to gain
 * (bench/culling); above them the instance groups still leave a view that keeps much of the scene to the flat loop.
 */
export const CULL_HIERARCHY = { chunks: 1024, instances: 2048, force: null as boolean | null };

/** Whether a scene with `count` chunks or static instances takes the hierarchy, whose threshold is `from`. */
export function useHierarchy(count: number, from: number): boolean {
  return count > 0 && (CULL_HIERARCHY.force ?? count >= from);
}

export interface StaticPlan {
  chunkCount: number;
  /** Per static: its chunk, or −1 for one in `spawned`. */
  chunkOfStatic: Int32Array;
  /** Per chunk: 1 when its statics cast shadows. */
  chunkCasts: Uint8Array;
  /** Per chunk: its statics' visibility bits (StaticInstanceDesc.visibility), or null when every static has the default. */
  chunkVisibility: Uint32Array | null;
  instanced: number[];
  merged: MergedStatic[];
  mergedMeshes: MeshDesc[];
  /** Statics that read group 3 (staticReadsTargets), in content order: in no chunk, spawned into the dynamic set (spawnStatics). */
  spawned: number[];
}

/**
 * Whether static `s` draws, on any submesh, a material for which `readsTargets` holds (one that reads group 3: the
 * engine's glass, materials.ts FEATURE_GLASS). Such a static is spawned into the dynamic set at scene build instead of
 * being bundled or merged (ARCHITECTURE §20, Group 3 and bundles). `readsTargets` must answer false for an index out of
 * range, which the static world reports.
 */
export function staticReadsTargets(meshes: readonly MeshDesc[], s: ResolvedStatic, readsTargets: (material: number) => boolean): boolean {
  const subs = meshes[s.mesh].submeshes;
  for (let k = 0; k < subs.length; k++) if (readsTargets(s.materials?.[k] ?? subs[k].material)) return true;
  return false;
}

/**
 * The cell of a static's chunk: the cell of `chunkSize` that its box's centre is in, with `,n` for a static that casts
 * no shadow (castShadows false, or a material whose hook casts none), which goes in a chunk of its own. A scene edit
 * finds an added static's chunk by it. The last three arguments are scratch.
 */
export function staticCell(
  meshes: readonly MeshDesc[], s: ResolvedStatic, chunkSize: number, noCastMaterial: ((material: number) => boolean) | null,
  m34 = mat34.create(), box = aabb.create(), local = aabb.create(),
): string {
  const m = meshes[s.mesh];
  const lo = m.positionStep && m.boundsMin || m.aabbMin, hi = m.positionStep && m.boundsMax || m.aabbMax;
  aabb.set(local, lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]);
  const axes = staticAxes(s.scale);
  if (axes === null) mat34.writeTRS(m34, 0, s.position[0], s.position[1], s.position[2], s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3], staticUniform(s.scale));
  else mat34.writeTRS3(m34, 0, s.position[0], s.position[1], s.position[2], s.rotation[0], s.rotation[1], s.rotation[2], s.rotation[3], axes[0], axes[1], axes[2]);
  aabb.transformMat34(box, local, m34);
  // A static with a material whose hook casts no shadow (HookDesc.castShadows) goes in a chunk without shadows, whole.
  const noCast = s.castShadows === false || (noCastMaterial !== null && staticReadsTargets(meshes, s, noCastMaterial));
  // Statics with visibility bits other than the default share chunks only with statics of the same bits, so a camera's
  // mask picks whole chunks and merging, which stays inside a chunk, keeps the bits apart.
  const bits = s.visibility === undefined ? DEFAULT_VISIBILITY : s.visibility >>> 0;
  return `${Math.floor((box[0] + box[3]) * 0.5 / chunkSize)},${Math.floor((box[1] + box[4]) * 0.5 / chunkSize)},${Math.floor((box[2] + box[5]) * 0.5 / chunkSize)}${bits !== DEFAULT_VISIBILITY ? `,v${bits}` : ''}${noCast ? ',n' : ''}`;
}

/**
 * Chunks and merging of the statics. `readsTargets` (per material; default none) picks the statics spawned into the
 * dynamic set instead (staticReadsTargets): they get no chunk and are neither merged nor instanced here, and the
 * others are planned exactly as without them, merging counting only their own placements.
 */
export function planStatics(...args: Parameters<typeof planSteps>): StaticPlan {
  return drain(planSteps(...args));
}

/** planStatics in the steps of its merge (mergeSteps). */
export function* planSteps(
  meshes: readonly MeshDesc[], statics: readonly ResolvedStatic[], chunkSize: number, merge: boolean,
  mergeableMaterial: MergeInput['mergeableMaterial'], readsTargets: ((material: number) => boolean) | null = null,
  noCastMaterial: ((material: number) => boolean) | null = null, uses: ArrayLike<number> | null = null, baked?: MergeInput['baked'],
): Generator<void, StaticPlan> {
  const chunkOfStatic = new Int32Array(statics.length);
  const cells = new Map<string, number>();
  const casts: number[] = [];
  const visibility: number[] = [];
  let anyVisibility = false;
  const spawned: number[] = [];
  const m34 = mat34.create(), box = aabb.create(), local = aabb.create();
  for (let i = 0; i < statics.length; i++) {
    const s = statics[i];
    if (readsTargets !== null && (meshes[s.mesh].clusterLod || meshes[s.mesh].clusterStream || staticReadsTargets(meshes, s, readsTargets))) { chunkOfStatic[i] = -1; spawned.push(i); continue; }
    const key = staticCell(meshes, s, chunkSize, noCastMaterial, m34, box, local);
    const noCast = key.endsWith(',n');
    let c = cells.get(key);
    if (c === undefined) {
      c = cells.size; cells.set(key, c); casts.push(noCast ? 0 : 1);
      const bits = s.visibility === undefined ? DEFAULT_VISIBILITY : s.visibility >>> 0;
      visibility.push(bits);
      if (bits !== DEFAULT_VISIBILITY) anyVisibility = true;
    }
    chunkOfStatic[i] = c;
  }
  // The statics left: all of them unless some are spawned, then merged as a list of their own and numbered back.
  const kept = spawned.length === 0 ? null : statics.flatMap((_, i) => (chunkOfStatic[i] < 0 ? [] : [i]));
  const own = kept === null ? statics : kept.map(i => statics[i]);
  const back = (j: number): number => (kept === null ? j : kept[j]);
  const result = merge
    ? yield* mergeSteps({ meshes, statics: own, mergeableMaterial, chunkOf: j => chunkOfStatic[back(j)], ...(uses !== null ? { uses } : {}), baked })
    : { instanced: own.map((_, j) => j), meshes: [], merged: [] };
  const instanced = kept === null ? result.instanced : result.instanced.map(back);
  const merged = kept === null ? result.merged : result.merged.map(m => ({ ...m, sources: m.sources.map(back) }));
  const chunkCasts = new Uint8Array(Math.max(1, cells.size));
  chunkCasts.set(casts);
  const chunkVisibility = anyVisibility ? Uint32Array.from({ length: Math.max(1, cells.size) }, (_, c) => visibility[c] ?? DEFAULT_VISIBILITY) : null;
  return { chunkCount: Math.max(1, cells.size), chunkOfStatic, chunkCasts, chunkVisibility, instanced, merged, mergedMeshes: result.meshes, spawned };
}
