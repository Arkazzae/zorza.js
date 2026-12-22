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
// aabbMin + u16 / 65535 × (aabbMax − aabbMin).
//
// Rigid parts stored as joints (rigid node animation and selected nodes, src/pack/rigid.ts) are a skinned mesh in
// which every vertex follows one joint at full weight and every triangle one joint. Their triangles are grouped by
// joint, and a pick moves the ray by the inverse of the joint's matrix in the scene's palette (the 3×4 row-major
// rows that shaders/common.wgsl.ts skinRows reads, at the instance's joint offset), so the hit is on the part where it
// is drawn. A mesh that bends (a vertex with two joints, a triangle across joints) or has morph targets is refused,
// unless it says pick: 'posed' (posed-picking.ts): then each pick that may meet it poses its vertices on the CPU.
//
// Each copy has a bounding volume hierarchy per joint over its triangles (one for a static mesh), built once: splits
// of the triangle centroids on the longest axis, near the median at a multiple of LEAF so that the leaves are full,
// the boxes in mesh space. A pick walks them per instance, nearest child first, skipping every box the ray enters
// beyond the nearest hit.
//
// The meshes are indexed as the instance slots name them (arena indices); an editable scene's edits move them
// (syncPickMeshes).
//
// The input types are structural (the fields of src/scene-contract/content-types.ts MeshDesc and StaticInstanceDesc
// that picking reads), so this module depends on core only.

import { fail } from '../core/assert.ts';
import { viewVisibleOf, type DynamicSet } from '../render/dynamic-draws.ts';
import { I_JOINT_OFFSET, INSTANCE_FLOATS } from '../render/instance-layout.ts';
import { createMeshHit, resetMeshHit } from './instance-transform.ts';
import { createPosedMesh, poseMesh, posedBounds, posedBytes, type PosedMesh, type PosedMorphSource } from './posed-picking.ts';
import { objectAt, type Instance, type ObjectRoot } from './instance.ts';
import type { Many } from './many.ts';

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
  /** MorphDesc; read only with pick: 'posed'. */
  readonly morph?: unknown;
  /** MeshDesc.instanceSources: which index ranges are copies of an instanced node. */
  readonly instanceSources?: readonly { readonly firstIndex: number; readonly indexCount: number; readonly node: number; readonly instance: number }[];
  readonly submeshes: readonly { readonly firstIndex: number; readonly indexCount: number; readonly baseVertex?: number }[];
  /** MeshDesc.pick: the mesh takes part; 'posed' also as skinning and morph targets deform it. */
  readonly pick?: boolean | 'posed';
}

/** The fields of a static placement (StaticInstanceDesc) that picking reads. */
export interface PickStaticSource {
  readonly mesh: number;
  /** Its visibility bits (StaticInstanceDesc.visibility, default 1): a pick through a camera's mask skips it unless they overlap. */
  readonly visibility?: number;
  readonly source?: { readonly node: number; readonly instance: number };
  readonly position?: ArrayLike<number>;
  readonly rotation?: ArrayLike<number>;
  readonly scale?: number | ArrayLike<number>;
  readonly morphWeights?: ArrayLike<number>;
}

/** The fields of scene content (SceneContent) that picking reads. */
export interface PickContentSource {
  readonly meshes: readonly PickMeshSource[];
  readonly statics?: readonly PickStaticSource[];
}

/** Internal selection for standalone picker clients. */
export interface PickOptions {
  /** Mesh names or indices. A mesh that deforms or has morph targets also needs pick: 'posed'. */
  readonly meshes: readonly (string | number)[];
}

/** The nearest triangle a pick found (createMeshHit). */
export interface MeshHit {
  /** The object of scene.add hit, or null for a static placement, an instance of addMany, or no hit. */
  object: Instance | null;
  /** The block of addMany hit, or null. */
  block: Many | null;
  /** Instance of `block` hit, from 0 (its poses start at blockIndex × 8 of Many.transforms), or −1. */
  blockIndex: number;
  /**
   * For a triangle of an imported EXT_mesh_gpu_instancing copy: the glTF node that carries the extension, else −1. For
   * a copy of a mesh packed with sharedGeometry, the node that places it (sourceInstance −1 without the extension).
   * Only packs made from 0.9.0 say it.
   */
  sourceNode: number;
  /** Which of that node's instances, from 0 in the order of its accessors, or −1. */
  sourceInstance: number;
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

/** One hierarchy of a picking copy: the triangles that follow one joint, or all of a static mesh. */
interface PickTree {
  /** Joint within the instance's palette, or −1 for a static mesh. */
  readonly joint: number;
  /** BVH node boxes, min xyz and max xyz in mesh space (node 0 is the root; none for a mesh without triangles). */
  readonly nodes: Float32Array;
  /** Per node: a leaf's first entry in `order` and its count, or an inner node's first child (the second follows) and 0. */
  readonly links: Uint32Array;
  /** Triangles in leaf order. */
  readonly order: Uint32Array;
}

/** The picking copy of one mesh. */
interface PickMesh {
  /** The mesh's index in the scene's content (MeshHit.mesh); its own place in MeshPicker.meshes is the arena's. */
  readonly content: number;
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
  /** Each submesh's firstIndex in MeshDesc.indices. */
  readonly submeshFirst: Uint32Array;
  /** instanceSources as four words a range (first index, end, node, instance), by first index; empty without. */
  readonly sources: Int32Array;
  readonly trees: readonly PickTree[];
  /** What poses a deforming mesh of pick: 'posed' (`positions` then holds the latest pose), else null. */
  readonly posed: PosedMesh | null;
}

/** Triangles per BVH leaf at most. */
const LEAF = 8;

/** Floats per static placement: position xyz, rotation xyzw, scale xyz. */
const STATIC_FLOATS = 10;

export interface MeshPicker {
  /** Renderer handle from the latest query. Zero on a miss or a static hit. */
  handle: number;
  /** Per arena mesh index (the content index until an edit moves it): its picking copy, or null. */
  readonly meshes: (PickMesh | null)[];
  /** Static placements of the meshes that take part. */
  readonly staticCount: number;
  readonly staticPlace: Float64Array;
  /** Their meshes, as `meshes` indexes them. */
  readonly staticMesh: Int32Array;
  /** Their indices in SceneContent.statics. */
  readonly staticIndex: Int32Array;
  /** Their visibility bits. */
  readonly staticVisibility: Uint32Array;
  /** Their sources (StaticInstanceDesc.source), node and instance each; −1 without. */
  readonly staticSource: Int32Array;
  /** Their morph weights (StaticInstanceDesc.morphWeights), for posed meshes. */
  readonly staticWeights: readonly (ArrayLike<number> | undefined)[];
  /** The content's placements, all of them, as given: what an outline draws a selected static from. */
  readonly statics: readonly PickStaticSource[];
  /** CPU bytes the picker holds. */
  bytes: number;
  /** The scene's view of its dynamic slots (pickScene), made at the first query and refilled on each. */
  view?: PickView;
}

type PickView = { -readonly [K in keyof PickInstances]: PickInstances[K] };

/** What a scene's queries read of it: its live instances and joint palette. */
export interface PickedScene {
  readonly dyn: DynamicSet;
  readonly internal: { readonly joints: Float32Array };
}

/** The stretch ratios of a scene without stretch. */
const NO_STRETCH = new Float32Array(0);

/**
 * The dynamic slots as they are now (their arrays are replaced when storage grows), through a camera view's mask
 * (CameraView.mask). Allocates at the first call of a picker only.
 */
function viewOf(p: MeshPicker, { dyn, internal }: PickedScene, blocks: readonly Many[], mask: number): PickInstances {
  const v = p.view ??= { recordWords: INSTANCE_FLOATS, jointWord: I_JOINT_OFFSET, blocks } as unknown as PickView;
  v.count = dyn.count; v.handles = dyn.handles; v.mesh = dyn.mesh; v.visible = viewVisibleOf(dyn, mask);
  v.staticSlot = dyn.staticSlot;
  v.transforms = dyn.transforms; v.stretch = dyn.st !== null ? dyn.st.ratios : NO_STRETCH;
  v.joints = internal.joints; v.records = dyn.recordsU32; v.firstItem = dyn.firstItem; v.morph = dyn.morph;
  return v;
}

/** Scene.pick: pickMeshes over the scene as it is, with hit.object and the source of an imported copy. */
export function pickScene(
  p: MeshPicker, scene: PickedScene, objects: ObjectRoot | null, blocks: readonly Many[],
  r: ArrayLike<number>, hit: MeshHit, mask = 0xffffffff,
): boolean {
  const found = pickMeshes(p, r, viewOf(p, scene, blocks, mask), hit, mask);
  hit.object = found && objects !== null ? objectAt(objects, p.handle) : null;
  if (hit.object !== null) noteSource(hit, objects!.objects[p.handle & scene.dyn.slotMask]);
  return found;
}

/** Scene.pickAll: pickAll over the scene as it is. */
export function pickAllInScene(
  p: MeshPicker, scene: PickedScene, objects: ObjectRoot | null, blocks: readonly Many[],
  r: ArrayLike<number>, hits: MeshHit[], mask = 0xffffffff,
): number {
  return pickAll(p, r, viewOf(p, scene, blocks, mask), hits, mask, objects);
}

/**
 * Copies what picking needs from the content, for the meshes that say `pick` and those `options` lists. Throws
 * EngineError for an unknown mesh, a mesh that bends (skinned but not rigid parts) or has morph targets without
 * pick: 'posed', and an index out of its mesh's vertex range.
 */
export function createMeshPicker(content: PickContentSource, options?: PickOptions): MeshPicker {
  const n = content.meshes.length;
  const meshes: (PickMesh | null)[] = new Array<PickMesh | null>(n).fill(null);
  if (options !== undefined && (!options || !Array.isArray(options.meshes))) fail('pick: expected { meshes: (string | number)[] }');
  const keys: (string | number)[] = [];
  for (let i = 0; i < n; i++) {
    const pick: unknown = content.meshes[i].pick;
    if (pick === true || pick === 'posed') keys.push(i);
    else if (pick !== undefined && pick !== false) fail(`pick: mesh ${i} (${content.meshes[i].name}): pick is true, false or 'posed'`);
  }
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
    const pm = copyMesh(m, i);
    meshes[i] = pm;
    bytes += sizeOf(pm);
  }
  const statics = content.statics ?? [];
  let count = 0;
  for (const s of statics) if (s.mesh >= 0 && s.mesh < n && meshes[s.mesh] !== null) count++;
  const place = new Float64Array(count * STATIC_FLOATS), staticMesh = new Int32Array(count), staticIndex = new Int32Array(count);
  const staticVisibility = new Uint32Array(count);
  const staticSource = new Int32Array(count * 2).fill(-1);
  const staticWeights = new Array<ArrayLike<number> | undefined>(count);
  let k = 0;
  for (let j = 0; j < statics.length; j++) {
    const s = statics[j];
    if (!(s.mesh >= 0 && s.mesh < n && meshes[s.mesh] !== null)) continue;
    const b = k * STATIC_FLOATS, p = s.position, q = s.rotation, sc = s.scale ?? 1;
    place[b] = p ? p[0] : 0; place[b + 1] = p ? p[1] : 0; place[b + 2] = p ? p[2] : 0;
    place[b + 3] = q ? q[0] : 0; place[b + 4] = q ? q[1] : 0; place[b + 5] = q ? q[2] : 0; place[b + 6] = q ? q[3] : 1;
    if (typeof sc === 'number') { place[b + 7] = sc; place[b + 8] = sc; place[b + 9] = sc; } else { place[b + 7] = sc[0]; place[b + 8] = sc[1]; place[b + 9] = sc[2]; }
    if (s.source !== undefined) { staticSource[k * 2] = s.source.node; staticSource[k * 2 + 1] = s.source.instance; }
    if (s.morphWeights !== undefined && meshes[s.mesh]!.posed !== null) {
      staticWeights[k] = Float32Array.from(s.morphWeights);
      bytes += s.morphWeights.length * 4;
    }
    staticMesh[k] = s.mesh; staticIndex[k] = j; staticVisibility[k] = s.visibility === undefined ? 1 : s.visibility >>> 0;
    k++;
  }
  bytes += place.byteLength + staticMesh.byteLength + staticIndex.byteLength + staticVisibility.byteLength + staticSource.byteLength;
  return { handle: 0, meshes, staticCount: count, staticPlace: place, staticMesh, staticIndex, staticVisibility, staticSource, staticWeights, statics, bytes };
}

function sizeOf(pm: PickMesh): number {
  let bytes = pm.positions.byteLength + pm.uv.byteLength + pm.indices.byteLength + pm.submeshStart.byteLength + 64
    + pm.submeshFirst.byteLength + pm.sources.byteLength;
  for (const t of pm.trees) bytes += t.nodes.byteLength + t.links.byteLength + t.order.byteLength;
  return bytes + (pm.posed === null ? 0 : posedBytes(pm.posed));
}

/** The mesh changes of a published scene edit (EditPlan), as far as picking reads them; by content index. */
export interface PickEditPlan {
  readonly addMeshes: { readonly first: number; readonly descs: readonly PickMeshSource[] };
  readonly replaceMeshes: readonly { readonly index: number; readonly desc: PickMeshSource }[];
  readonly updateMeshes: readonly { readonly index: number; readonly desc: PickMeshSource }[];
  readonly release: { readonly meshes: readonly number[] };
}

/**
 * Keeps the copies of `p` in step with the edits `editor` publishes. A function of its own, so the listener holds the
 * picker and the arena map only, not the scene being created (a destroyed Scene object must hold none of it).
 */
export function followEdits(editor: { onPublished(listener: (plan: PickEditPlan) => void): void }, p: MeshPicker, meshArena: ArrayLike<number>): void {
  editor.onPublished((plan) => syncPickMeshes(p, plan, meshArena));
}

/**
 * Follows a published edit: released meshes leave, added and replaced ones with `pick` are copied, updated ones
 * that take part are copied again, each at its place in `meshArena` (content index → arena index, as the edit left
 * it). Static placements keep their mesh; those of a released one are no longer hit. Throws, after the other meshes
 * are done, for a mesh that cannot be picked.
 */
export function syncPickMeshes(p: MeshPicker, plan: PickEditPlan, meshArena: ArrayLike<number>): void {
  let error: unknown = null;
  /** Takes content mesh `c` out; returns the arena index it had, or −1. */
  const drop = (c: number): number => {
    const at = p.meshes.findIndex((pm) => pm !== null && pm.content === c);
    if (at >= 0) { p.bytes -= sizeOf(p.meshes[at]!); p.meshes[at] = null; }
    return at;
  };
  const put = (c: number, m: PickMeshSource, was: number): void => {
    // An index an edit skipped or gave back has no mesh in the arena.
    const at = meshArena[c] ?? -1;
    if (at < 0) return;
    try {
      const pm = copyMesh(m, c);
      while (p.meshes.length <= at) p.meshes.push(null);
      p.meshes[at] = pm;
      p.bytes += sizeOf(pm);
      if (was >= 0) for (let i = 0; i < p.staticCount; i++) if (p.staticMesh[i] === was) p.staticMesh[i] = at;
    } catch (e) {
      error ??= e;
      if (was >= 0) hideStatics(p, was);
    }
  };
  for (const c of plan.release.meshes) {
    const at = drop(c);
    if (at >= 0) hideStatics(p, at);
  }
  for (const u of [...plan.replaceMeshes, ...plan.updateMeshes]) {
    const was = drop(u.index);
    if (was >= 0) put(u.index, u.desc, was);
  }
  plan.addMeshes.descs.forEach((m, k) => { if (m.pick === true || m.pick === 'posed') put(plan.addMeshes.first + k, m, -1); });
  if (error !== null) throw error;
}

/** The statics of the mesh at arena index `at` are hit no more, and no later mesh there takes them over. */
function hideStatics(p: MeshPicker, at: number): void {
  for (let i = 0; i < p.staticCount; i++) if (p.staticMesh[i] === at) { p.staticVisibility[i] = 0; p.staticMesh[i] = -1; }
}

const RIGID = 'picking supports static meshes and rigid parts stored as joints (one joint at full weight for every vertex of a triangle)';

/**
 * Per vertex of a skinned mesh, the joint it follows alone; null when a vertex blends joints or a triangle spans two,
 * with `why` saying which.
 */
function rigidJoints(vertices: Uint8Array, count: number, idx: Uint16Array | Uint32Array, why: string[]): Uint8Array | null {
  const out = new Uint8Array(count);
  for (let v = 0; v < count; v++) {
    const b = v * 32;
    let joint = -1, sum = 0;
    for (let k = 0; k < 4; k++) {
      const w = vertices[b + 28 + k];
      sum += w;
      if (w === 255) joint = vertices[b + 24 + k];
    }
    if (joint < 0 || sum !== 255) { why.push(`vertex ${v} follows several joints`); return null; }
    out[v] = joint;
  }
  for (let t = 0; t < idx.length / 3; t++) {
    const j = out[idx[t * 3]];
    if (out[idx[t * 3 + 1]] !== j || out[idx[t * 3 + 2]] !== j) { why.push(`triangle ${t} spans joints`); return null; }
  }
  return out;
}

function copyMesh(m: PickMeshSource, content: number): PickMesh {
  const where = `pick: mesh ${content} (${m.name})`;
  if (m.layout !== 'static' && m.layout !== 'skinned') fail(`${where} uses the ${m.layout} vertex layout; ${RIGID}`);
  const posable = m.pick === 'posed';
  if (m.morph !== undefined && !posable) fail(`${where} has morph targets; say pick: 'posed' to pick it as they shape it`);
  const vc = m.vertexCount;
  const stride = m.layout === 'skinned' ? 32 : 24, half = stride / 2;
  if (m.vertices.byteLength !== vc * stride) fail(`${where}: ${m.vertices.byteLength} vertex bytes, expected ${vc} × ${stride}`);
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
  const submeshStart = new Int32Array(subs.length + 1), submeshFirst = new Uint32Array(subs.length);
  let tris = 0;
  for (let s = 0; s < subs.length; s++) { submeshStart[s] = tris; submeshFirst[s] = subs[s].firstIndex; tris += Math.floor(subs[s].indexCount / 3); }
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
  const ranges = [...(m.instanceSources ?? [])].sort((a, b) => a.firstIndex - b.firstIndex);
  const sources = new Int32Array(ranges.length * 4);
  ranges.forEach((r, i) => sources.set([r.firstIndex, r.firstIndex + r.indexCount, r.node, r.instance], i * 4));
  const why: string[] = [];
  const rigid = m.layout === 'skinned' ? rigidJoints(vb, vc, indices, why) : null;
  const bends = m.layout === 'skinned' && rigid === null;
  if (bends && !posable) fail(`${where} deforms (${why[0]}); ${RIGID}, or with pick: 'posed' as it is posed`);
  if (bends || m.morph !== undefined) {
    // One leaf over every triangle, its box the bounds of the latest pose.
    const posed = createPosedMesh(positions, m.layout === 'skinned' ? vb : null, m.morph as PosedMorphSource | undefined, where);
    const tree: PickTree = { joint: -1, nodes: posed.box, links: Uint32Array.of(0, tris), order: Uint32Array.from({ length: tris }, (_, t) => t) };
    return { content, positions, uv, uvMin, uvScale, indices, submeshStart, submeshFirst, sources, trees: [tree], posed };
  }
  const trees = buildTrees(positions, indices, tris, rigid);
  return { content, positions, uv, uvMin, uvScale, indices, submeshStart, submeshFirst, sources, trees, posed: null };
}

/** One tree over all triangles, or one per joint of a rigid mesh. */
function buildTrees(pos: Float32Array, idx: Uint16Array | Uint32Array, tris: number, joints: Uint8Array | null): PickTree[] {
  const all = new Uint32Array(tris);
  for (let t = 0; t < tris; t++) all[t] = t;
  if (joints === null) return [{ joint: -1, ...buildBvh(pos, idx, all) }];
  const byJoint = new Map<number, number[]>();
  for (let t = 0; t < tris; t++) {
    const j = joints[idx[t * 3]];
    let list = byJoint.get(j);
    if (list === undefined) byJoint.set(j, list = []);
    list.push(t);
  }
  return [...byJoint].map(([joint, list]) => ({ joint, ...buildBvh(pos, idx, Uint32Array.from(list)) }));
}

/** The BVH of a copy (median splits, LEAF triangles per leaf). Load-time work: it allocates. */
function buildBvh(pos: Float32Array, idx: Uint16Array | Uint32Array, order: Uint32Array): Omit<PickTree, 'joint'> {
  const tris = order.length;
  if (tris === 0) return { nodes: new Float32Array(0), links: new Uint32Array(0), order };
  // Triangle boxes and centroids.
  const total = idx.length / 3, tb = new Float32Array(total * 6), cen = new Float32Array(total * 3);
  for (let i = 0; i < tris; i++) {
    const t = order[i];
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
  /**
   * The scene's joint palette (12 floats a joint: the rows of a 3×4 matrix) and where each slot's joint offset is:
   * word jointWord of record firstItem[slot], records of recordWords words. Without them rigid parts are at rest.
   */
  readonly joints?: Float32Array;
  readonly records?: Uint32Array;
  readonly firstItem?: Uint32Array;
  readonly recordWords?: number;
  readonly jointWord?: number;
  /** The blocks of addMany, by first slot. */
  readonly blocks?: readonly Many[];
  /** The slots' morph weights (DynamicSet.morph); without them posed meshes have their default weights. */
  readonly morph?: {
    readonly blockOf: Uint32Array;
    readonly weights: Float32Array;
    readonly blockSize: number;
    readonly meshes: { readonly maxTargets: number };
  } | null;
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

/** The ray of the tree in test, in mesh space: origin xyz, direction xyz, inverse direction xyz, nearest hit so far, hit in collection. */
const lray = new Float64Array(11);
/** The ray of the instance in test, in its local space: origin xyz, direction xyz. */
const iray = new Float64Array(6);
/** The inverse of the joint matrix in test: its 3×3 rows. */
const inverse = new Float64Array(9);
/** The barycentrics of walk's hit, and of the best one of the instance with its mesh-space normal's inverse rows. */
const bary = new Float64Array(2);
const bestBary = new Float64Array(2);
const bestInverse = new Float64Array(9);
/** writeHit's t and barycentrics. */
const record = new Float64Array(3);
/** The morph weights of the instance in test, and where they start (posed meshes). */
let shapeWeights: ArrayLike<number> | undefined;
let shapeAt = 0;
/** pickAll's state: the caller's hits (null for a nearest pick), how many were found, and each kept hit's slot. */
let collected: MeshHit[] | null = null;
let total = 0;
let slots = new Int32Array(16);
/** The instance in collection: its slot (0 for a static), placement and whether a joint moved the tree. */
let atSlot = 0, atStatic = -1, atPosed = false;
/** What the scan of a pickAll writes its nearest-hit state to, which stays unhit. */
const unhit = createMeshHit();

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
 * and returns whether there was one. Hits behind the origin do not count. `mask`: a camera view's (src/scene-contract/views.ts):
 * statics whose visibility bits it does not admit are skipped (the dynamic instances' come in `inst.visible`, filtered
 * by the caller). Allocation-free.
 */
export function pickMeshes(p: MeshPicker, r: ArrayLike<number>, inst: PickInstances, hit: MeshHit, mask = 0xffffffff): boolean {
  p.handle = 0;
  resetMeshHit(hit);
  const hitSlot = scan(p, r, inst, hit, mask);
  if (hitSlot !== 0 && hit.staticIndex < 0 && inst.blocks !== undefined) findBlock(inst.blocks, hitSlot, hit);
  if (hit.staticIndex >= 0) noteStaticSource(p, hit);
  return hit.t < Infinity;
}

/**
 * Every triangle along the ray, nearest first, into `hits` (createMeshHit each), and how many there are: more than
 * hits.length means that only the nearest hits.length are in it. A triangle is one hit; a ray through an edge can hit
 * both of its triangles. The entries of `hits` are reordered, and those past the count are reset. `objects`: the
 * scene's objects, for hit.object. Allocates only when `hits` is longer than any before it.
 */
export function pickAll(
  p: MeshPicker, r: ArrayLike<number>, inst: PickInstances, hits: MeshHit[], mask: number, objects: ObjectRoot | null,
): number {
  p.handle = 0;
  for (let i = 0; i < hits.length; i++) resetMeshHit(hits[i]);
  if (slots.length < hits.length) slots = new Int32Array(hits.length * 2);
  collected = hits;
  total = 0;
  resetMeshHit(unhit);
  scan(p, r, inst, unhit, mask);
  collected = null;
  const n = Math.min(total, hits.length);
  for (let i = 0; i < n; i++) {
    const h = hits[i], slot = slots[i];
    if (h.staticIndex >= 0) { h.object = null; noteStaticSource(p, h); continue; }
    if (inst.blocks !== undefined) findBlock(inst.blocks, slot, h);
    h.object = objects === null ? null : objectAt(objects, inst.handles[slot]);
    if (h.object !== null) noteSource(h, objects!.objects[slot]);
  }
  return total;
}

/** Tests every placement and instance; returns the slot of the nearest dynamic hit, else 0. */
function scan(p: MeshPicker, r: ArrayLike<number>, inst: PickInstances, hit: MeshHit, mask: number): number {
  for (let k = 0; k < 6; k++) wray[k] = r[k];
  let hitSlot = 0;
  const sp = p.staticPlace;
  mask >>>= 0;
  atSlot = 0;
  for (let i = 0; i < p.staticCount; i++) {
    if (((p.staticVisibility[i] & mask) >>> 0) === 0) continue;
    for (let k = 0; k < STATIC_FLOATS; k++) place[k] = sp[i * STATIC_FLOATS + k];
    const pm = p.meshes[p.staticMesh[i]]!;
    atStatic = p.staticIndex[i];
    if (pm.posed !== null) { shapeWeights = p.staticWeights[i] ?? pm.posed.defaults; shapeAt = 0; }
    testInstance(p, pm, 0, atStatic, 0, undefined, hit);
  }
  const tr = inst.transforms, st = inst.stretch, stretched = st.length > 0, meshes = p.meshes, n = meshes.length, morph = inst.morph;
  atStatic = -1;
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
    const offset = inst.records === undefined ? 0 : inst.records[inst.firstItem![slot] * inst.recordWords! + inst.jointWord!];
    if (pm.posed !== null) {
      const block = morph ? morph.blockOf[slot] : 0;
      shapeWeights = block === 0 ? pm.posed.defaults : morph!.weights;
      shapeAt = block === 0 ? 0 : ((block - 1) / morph!.blockSize) * morph!.meshes.maxTargets;
    }
    atSlot = slot;
    if (testInstance(p, pm, handle, -1, offset, inst.joints, hit)) hitSlot = slot;
  }
  return hitSlot;
}

/** Counts the triangle walk met (t in lray[10], barycentrics in bary) and keeps it if it is among the nearest. */
function collect(pm: PickMesh, triangle: number): void {
  const hits = collected!, kept = Math.min(total, hits.length);
  total++;
  let at = kept;
  while (at > 0 && lray[10] < hits[at - 1].t) at--;
  if (at >= hits.length) return;
  // The hit pushed out, or the next unused one, takes the new place.
  const last = Math.min(kept, hits.length - 1), spare = hits[last];
  for (let i = last; i > at; i--) { hits[i] = hits[i - 1]; slots[i] = slots[i - 1]; }
  hits[at] = spare;
  slots[at] = atSlot;
  record[0] = lray[10]; record[1] = bary[0]; record[2] = bary[1];
  writeHit(pm, triangle, spare, atStatic, atPosed, inverse);
}

/** The source of a static hit that stands for an imported copy of a shared mesh. */
function noteStaticSource(p: MeshPicker, h: MeshHit): void {
  let lo = 0, hi = p.staticCount - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (p.staticIndex[mid] < h.staticIndex) lo = mid + 1; else hi = mid;
  }
  if (p.staticSource[lo * 2] < 0) return;
  h.sourceNode = p.staticSource[lo * 2];
  h.sourceInstance = p.staticSource[lo * 2 + 1];
}

/** The source of a hit on the dynamic instance `o`, when it is an imported copy of a shared mesh. */
function noteSource(h: MeshHit, o: Instance | undefined): void {
  const copy = o?._source;
  if (copy === undefined || h.staticIndex >= 0 || h.block !== null) return;
  h.sourceNode = copy.node;
  h.sourceInstance = copy.instance;
}

/** Writes the block holding `slot` among its drawn instances, when one does: the last that starts at or before it. */
function findBlock(blocks: readonly Many[], slot: number, h: MeshHit): void {
  let lo = 0, hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid]._first <= slot) lo = mid + 1; else hi = mid;
  }
  if (lo === 0) return;
  const block = blocks[lo - 1];
  if (slot - block._first >= block._count || !block.alive) return;
  h.block = block;
  h.blockIndex = slot - block._first;
}

/**
 * The nearest triangle of `tree` along lray in front of lray[9], or −1; lray[9] then is its t and `bary` its
 * barycentrics.
 */
function walk(pm: PickMesh, tree: PickTree): number {
  const nodes = tree.nodes, links = tree.links, order = tree.order;
  if (nodes.length === 0) return -1;
  const pos = pm.positions, idx = pm.indices, r = lray;
  const ox = r[0], oy = r[1], oz = r[2], dx = r[3], dy = r[4], dz = r[5];
  let found = -1, fu = 0, fv = 0;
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
      if (d < 0 || d >= r[9]) continue;
      bary[0] = u; bary[1] = v;
      if (collected !== null) { r[10] = d; collect(pm, t); continue; }
      found = t; r[9] = d; fu = u; fv = v;
    }
  }
  if (found >= 0) { bary[0] = fu; bary[1] = fv; }
  return found;
}

/**
 * Sets lray to iray moved into the mesh space of the part that follows `joint` of the palette, and `inverse` to the
 * inverse of the joint matrix's 3×3. False for a matrix that cannot be inverted (a part scaled to nothing).
 */
function unpose(joints: Float32Array, joint: number): boolean {
  const o = joint * 12;
  const a = joints[o], b = joints[o + 1], c = joints[o + 2], d = joints[o + 4], e = joints[o + 5], f = joints[o + 6];
  const g = joints[o + 8], h = joints[o + 9], i = joints[o + 10];
  const c0 = e * i - f * h, c1 = f * g - d * i, c2 = d * h - e * g;
  const det = a * c0 + b * c1 + c * c2;
  if (det === 0 || det !== det) return false;
  const k = 1 / det, m = inverse;
  m[0] = c0 * k; m[1] = (c * h - b * i) * k; m[2] = (b * f - c * e) * k;
  m[3] = c1 * k; m[4] = (a * i - c * g) * k; m[5] = (c * d - a * f) * k;
  m[6] = c2 * k; m[7] = (b * g - a * h) * k; m[8] = (a * e - b * d) * k;
  const x = iray[0] - joints[o + 3], y = iray[1] - joints[o + 7], z = iray[2] - joints[o + 11];
  const u = iray[3], v = iray[4], w = iray[5];
  lray[0] = m[0] * x + m[1] * y + m[2] * z; lray[1] = m[3] * x + m[4] * y + m[5] * z; lray[2] = m[6] * x + m[7] * y + m[8] * z;
  lray[3] = m[0] * u + m[1] * v + m[2] * w; lray[4] = m[3] * u + m[4] * v + m[5] * w; lray[5] = m[6] * u + m[7] * v + m[8] * w;
  return true;
}

/** Tests the instance in `place` and writes a nearer hit to h; true when it did. */
function testInstance(
  picker: MeshPicker, pm: PickMesh, handle: number, staticIndex: number, jointOffset: number, joints: Float32Array | undefined, h: MeshHit,
): boolean {
  const ax = place[7], ay = place[8], az = place[9];
  if (ax === 0 || ay === 0 || az === 0) return false;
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
  iray[0] = ox; iray[1] = oy; iray[2] = oz; iray[3] = dx; iray[4] = dy; iray[5] = dz;
  const shape = pm.posed;
  if (shape !== null) {
    // Refit the bounds to this instance's pose before posing a vertex: a ray that misses them costs no posing.
    lray.set(iray); lray[9] = h.t;
    lray[6] = 1 / lray[3]; lray[7] = 1 / lray[4]; lray[8] = 1 / lray[5];
    posedBounds(shape, shapeWeights!, shapeAt, joints, jointOffset);
    if (enterBox(shape.box, 0) === 0) return false;
    poseMesh(shape, pm.positions, shapeWeights!, shapeAt, joints, jointOffset);
  }
  lray[9] = h.t;
  let found = -1, posed = false;
  const trees = pm.trees;
  for (let i = 0; i < trees.length; i++) {
    const tree = trees[i], joint = tree.joint;
    const moved = joint >= 0 && joints !== undefined;
    if (!moved) for (let k = 0; k < 6; k++) lray[k] = iray[k];
    else if (!unpose(joints, jointOffset + joint)) continue;
    lray[6] = 1 / lray[3]; lray[7] = 1 / lray[4]; lray[8] = 1 / lray[5];
    atPosed = moved;
    const t = walk(pm, tree);
    if (t < 0) continue;
    found = t; posed = moved;
    bestBary[0] = bary[0]; bestBary[1] = bary[1];
    if (moved) bestInverse.set(inverse);
  }
  if (found < 0) return false;
  picker.handle = handle;
  record[0] = lray[9]; record[1] = bestBary[0]; record[2] = bestBary[1];
  writeHit(pm, found, h, staticIndex, posed, bestInverse);
  return true;
}

/** Writes triangle `found` of the instance in `place`, hit at record's t and barycentrics, to h. */
function writeHit(pm: PickMesh, found: number, h: MeshHit, staticIndex: number, posed: boolean, joint: Float64Array): void {
  const ax = place[7], ay = place[8], az = place[9], qw = place[6];
  const pos = pm.positions, idx = pm.indices, best = record[0], bu = record[1], bv = record[2];
  let sub = 0;
  while (pm.submeshStart[sub + 1] <= found) sub++;
  h.t = best; h.staticIndex = staticIndex; h.mesh = pm.content; h.block = null; h.blockIndex = -1; h.submesh = sub; h.triangle = found - pm.submeshStart[sub];
  findSource(pm, pm.submeshFirst[sub] + (found - pm.submeshStart[sub]) * 3, h);
  h.point[0] = wray[0] + wray[3] * best; h.point[1] = wray[1] + wray[4] * best; h.point[2] = wray[2] + wray[5] * best;
  const j0 = idx[found * 3], j1 = idx[found * 3 + 1], j2 = idx[found * 3 + 2], w0 = 1 - bu - bv;
  const uv = pm.uv, um = pm.uvMin, us = pm.uvScale;
  h.uv[0] = um[0] + us[0] * (w0 * uv[j0 * 2] + bu * uv[j1 * 2] + bv * uv[j2 * 2]);
  h.uv[1] = um[1] + us[1] * (w0 * uv[j0 * 2 + 1] + bu * uv[j1 * 2 + 1] + bv * uv[j2 * 2 + 1]);
  // Front normal: the mesh e1 × e2 through the inverse transpose of rotate · scale · joint, rotate(q, (J⁻ᵀ n) ⊘ axes).
  const a0 = j0 * 3, a1 = j1 * 3, a2 = j2 * 3;
  const f1x = pos[a1] - pos[a0], f1y = pos[a1 + 1] - pos[a0 + 1], f1z = pos[a1 + 2] - pos[a0 + 2];
  const f2x = pos[a2] - pos[a0], f2y = pos[a2 + 1] - pos[a0 + 1], f2z = pos[a2 + 2] - pos[a0 + 2];
  let vx = f1y * f2z - f1z * f2y, vy = f1z * f2x - f1x * f2z, vz = f1x * f2y - f1y * f2x;
  if (posed) {
    const m = joint, x = vx, y = vy, z = vz;
    vx = m[0] * x + m[3] * y + m[6] * z; vy = m[1] * x + m[4] * y + m[7] * z; vz = m[2] * x + m[5] * y + m[8] * z;
  }
  vx /= ax; vy /= ay; vz /= az;
  const rx = place[3], ry = place[4], rz = place[5];
  const cx = ry * vz - rz * vy, cy = rz * vx - rx * vz, cz = rx * vy - ry * vx;
  const nx = vx + 2 * (qw * cx + ry * cz - rz * cy), ny = vy + 2 * (qw * cy + rz * cx - rx * cz), nz = vz + 2 * (qw * cz + rx * cy - ry * cx);
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  h.normal[0] = nx / len; h.normal[1] = ny / len; h.normal[2] = nz / len;
}

/** Sets the hit's source node and instance from the range that holds index `at` of the mesh's index buffer. */
function findSource(pm: PickMesh, at: number, h: MeshHit): void {
  const s = pm.sources;
  let lo = 0, hi = s.length / 4;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s[mid * 4] <= at) lo = mid + 1; else hi = mid;
  }
  const r = (lo - 1) * 4, inside = lo > 0 && at < s[r + 1];
  h.sourceNode = inside ? s[r + 2] : -1;
  h.sourceInstance = inside ? s[r + 3] : -1;
}
