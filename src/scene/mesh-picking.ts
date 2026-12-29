// Triangle picking against the meshes a scene opts into (MeshDesc.pick). When the scene is built, the picker
// copies the positions, uv0 and indices of those meshes and the static placements that use them. A pick tests a
// ray against the static placements and live, visible dynamic instances of those meshes, in the instance's local
// space. Nothing of it is on the GPU, so every backend picks alike. Scenes without the option hold none of it.
//
// Static placements, the build's and those of scene edits, are found through a hierarchy over their world boxes,
// so a pick costs what its ray passes, not what the level holds. An edit appends the placements it adds, which are
// tested one by one until there are enough of them to build the tree again, and marks the removed ones, which keep
// their place (a box too large only costs time). Dynamic instances move every frame, so they have no tree: each is
// rejected by a sphere first.
//
// An edit's copies and trees are made while it is prepared, in slices of its budget (preparePickEdit), and installed as
// it publishes; a frame without edits allocates nothing. The builds are generators for that: each pauses after about
// STEP triangles, vertices or placements and yields how many it handled, and createMeshPicker runs them in one go.
//
// Placement, as drawn (shaders/forward.wgsl.ts finishVertex, shaders/stretch.wgsl.ts, src/render/static-merge.ts):
// world = position + rotate(q, s · (r ⊙ local)). For a dynamic instance s is word 3 of its transform and r its
// stretch ratios (1 in a scene without stretch); for a static, s = 1 and r is its per-axis scale. The ray goes the
// other way: local = rotate(q⁻¹, world − position) ⊘ (s · r), and its direction likewise, not renormalised, so a
// hit's t is the parameter along the caller's ray. In local space a mirror changes nothing for the test; it is
// two-sided all the same, so a surface seen from behind is hit whatever its material culls.
//
// Positions and uv0 decode as the renderer decodes them (src/render/vertex-layout.ts decodeVertices):
// aabbMin + u16 / 65535 × (aabbMax − aabbMin). The copy keeps the u16 and decodes at each test.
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
import { createPosedSteps, poseMesh, posedBounds, posedBytes, type PosedMesh, type PosedMorphSource } from './posed-picking.ts';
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
  readonly submeshes: readonly { readonly firstIndex: number; readonly indexCount: number; readonly baseVertex?: number; readonly material?: number }[];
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
  /** Per-submesh material override. */
  readonly materials?: readonly number[];
}

/** The field of a material that picking reads. */
export interface PickMaterialSource { readonly depthBias?: number | { readonly constant?: number } }

/** The fields of scene content (SceneContent) that picking reads. */
export interface PickContentSource {
  readonly meshes: readonly PickMeshSource[];
  readonly statics?: readonly PickStaticSource[];
  /** MaterialDesc.depthBias: a biased surface is hit as much nearer (or farther) as it is drawn. */
  readonly materials?: readonly PickMaterialSource[];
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
  /**
   * Local xyz per vertex: lo + (value / 65535) × extent, as the mesh stores them. A posed mesh holds the latest
   * pose as it is, with lo 0 and extent 65535.
   */
  readonly positions: Uint16Array | Float32Array;
  readonly lo: Float64Array;
  readonly extent: Float64Array;
  /** Quantised uv0 per vertex, as stored: uvMin + u16 / 65535 × (uvMax − uvMin). Empty when every vertex has uvMin. */
  readonly uv: Uint16Array;
  readonly uvMin: Float64Array;
  readonly uvScale: Float64Array;
  /** Every submesh's triangles in order, three vertex indices each, baseVertex added. */
  readonly indices: Uint16Array | Uint32Array;
  /** Triangle where each submesh starts in `indices`, and the total at the end. */
  readonly submeshStart: Int32Array;
  /** Each submesh's firstIndex in MeshDesc.indices. */
  readonly submeshFirst: Uint32Array;
  /** Each submesh's material in the mesh. */
  readonly submeshMaterial: Int32Array;
  /** instanceSources as four words a range (first index, end, node, instance), by first index; empty without. */
  readonly sources: Int32Array;
  readonly trees: readonly PickTree[];
  /** What poses a deforming mesh of pick: 'posed' (`positions` then holds the latest pose), else null. */
  readonly posed: PosedMesh | null;
  /** Bounds of the unposed triangles (min xyz, max xyz), or null when a pose decides them. */
  readonly box: Float64Array | null;
  /** No vertex of an instance is farther than this from its position, at scale 1; Infinity for parts that move. */
  readonly radius: number;
}

/** Triangles per BVH leaf at most. */
const LEAF = 8;

/** Vertices, triangles or placements a build handles between two pauses. */
export const PICK_STEP = 4096;

/** A part of a build: it pauses by yielding how many items it handled since it last did. */
type Steps<T> = Generator<number, T, void>;

/** Runs a build without pausing. */
function drain<T>(steps: Steps<T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Floats per static placement: position xyz, rotation xyzw, scale xyz. */
const STATIC_FLOATS = 10;

/** Placements per leaf of their tree. */
const PLACE_LEAF = 4;
/** The tree is built again when more placements than this, or than an eighth of it, stand outside it. */
const LOOSE_FLOOR = 64;

/** The hierarchy over the static placements [0, treed). */
interface PlaceTree {
  readonly nodes: Float32Array;
  readonly links: Uint32Array;
  /** Placements in leaf order. */
  readonly order: Uint32Array;
  /** Each placement's world box, min xyz and max xyz. */
  readonly boxes: Float32Array;
  /** Placements whose box a pose decides: tested at every pick. */
  readonly always: Int32Array;
  readonly treed: number;
}

export interface MeshPicker {
  /** Renderer handle from the latest query. Zero on a miss or a static hit. */
  handle: number;
  /** Per arena mesh index (the content index until an edit moves it): its picking copy, or null. */
  readonly meshes: (PickMesh | null)[];
  /** Static placements of the meshes that take part; a removed one keeps its place with mesh −1 until compacted. */
  staticCount: number;
  staticPlace: Float64Array;
  /** Their meshes, as `meshes` indexes them. */
  staticMesh: Int32Array;
  /** Their indices in SceneContent.statics, or as scene edits number them. */
  staticIndex: Int32Array;
  /** Whether those ascend: an edit committed again after a later one published adds lower ones behind. */
  ascending: boolean;
  /** Their visibility bits. */
  staticVisibility: Uint32Array;
  /** Their sources (StaticInstanceDesc.source), node and instance each; −1 without. */
  staticSource: Int32Array;
  /** Their morph weights (StaticInstanceDesc.morphWeights), for posed meshes. */
  staticWeights: (ArrayLike<number> | undefined)[];
  /** Their material overrides (StaticInstanceDesc.materials). */
  staticMaterials: (readonly number[] | undefined)[];
  /** How many of the placements are removed ones. */
  dead: number;
  tree: PlaceTree;
  /** Per content material the fraction of a hit's distance its depth bias takes off; null where none has one. */
  bias: Float64Array | null;
  /** Whether the copies keep uv0 (SceneOptions.pickUv). */
  readonly uv: boolean;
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
  r: ArrayLike<number>, hit: MeshHit, mask = 0xffffffff, maxDistance = Infinity,
): boolean {
  const found = pickMeshes(p, r, viewOf(p, scene, blocks, mask), hit, mask, maxDistance);
  hit.object = found && objects !== null ? objectAt(objects, p.handle) : null;
  if (hit.object !== null) noteSource(hit, objects!.objects[p.handle & scene.dyn.slotMask]);
  return found;
}

/** Scene.pickAll: pickAll over the scene as it is. */
export function pickAllInScene(
  p: MeshPicker, scene: PickedScene, objects: ObjectRoot | null, blocks: readonly Many[],
  r: ArrayLike<number>, hits: MeshHit[], mask = 0xffffffff, maxDistance = Infinity,
): number {
  return pickAll(p, r, viewOf(p, scene, blocks, mask), hits, mask, objects, maxDistance);
}

/**
 * Copies what picking needs from the content, for the meshes that say `pick` and those `options` lists. Throws
 * EngineError for an unknown mesh, a mesh that bends (skinned but not rigid parts) or has morph targets without
 * pick: 'posed', and an index out of its mesh's vertex range. `uv` false keeps no uv0 (SceneOptions.pickUv).
 */
export function createMeshPicker(content: PickContentSource, options?: PickOptions, uv: boolean = true): MeshPicker {
  const n = content.meshes.length;
  const meshes: (PickMesh | null)[] = new Array<PickMesh | null>(n).fill(null);
  if (options !== undefined && (!options || !Array.isArray(options.meshes))) fail('pick: expected { meshes: (string | number)[] }');
  if (typeof uv !== 'boolean') fail(`pickUv: ${String(uv)} is not true or false`);
  const keys: (string | number)[] = [];
  for (let i = 0; i < n; i++) {
    const pick: unknown = content.meshes[i].pick;
    if (pick === true || pick === 'posed') keys.push(i);
    else if (pick !== undefined && pick !== false) fail(`pick: mesh ${i} (${content.meshes[i].name}): pick is true, false or 'posed'`);
  }
  if (options !== undefined) for (const key of options.meshes) keys.push(key);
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
    const pm = drain(copyMesh(m, i, uv));
    meshes[i] = pm;
    bytes += sizeOf(pm);
  }
  const statics = content.statics ?? [];
  let count = 0;
  for (const s of statics) if (s.mesh >= 0 && s.mesh < n && meshes[s.mesh] !== null) count++;
  const p: MeshPicker = {
    handle: 0, meshes, staticCount: 0, staticPlace: new Float64Array(count * STATIC_FLOATS), staticMesh: new Int32Array(count),
    staticIndex: new Int32Array(count), ascending: true, staticVisibility: new Uint32Array(count), staticSource: new Int32Array(count * 2),
    staticWeights: new Array<ArrayLike<number> | undefined>(count), staticMaterials: new Array<readonly number[] | undefined>(count),
    dead: 0, tree: NO_TREE, bias: null, uv, statics, bytes,
  };
  p.bytes += staticBytes(p);
  addBias(p, 0, content.materials ?? []);
  for (let j = 0; j < statics.length; j++) {
    const s = statics[j];
    if (s.mesh >= 0 && s.mesh < n && meshes[s.mesh] !== null) addPlacement(p, s, s.mesh, j);
  }
  drain(buildPlaceTree(p));
  return p;
}

/** Bytes of the placement arrays as they are allocated, without the tree and the morph weights. */
function staticBytes(p: MeshPicker): number {
  return p.staticPlace.byteLength + p.staticMesh.byteLength + p.staticIndex.byteLength + p.staticVisibility.byteLength + p.staticSource.byteLength;
}

/** Appends the placement `s` of the mesh at `meshes[at]`, numbered `index`. The arrays have room for it. */
function addPlacement(p: MeshPicker, s: PickStaticSource, at: number, index: number): void {
  const k = p.staticCount++, place = p.staticPlace;
  const b = k * STATIC_FLOATS, o = s.position, q = s.rotation, sc = s.scale ?? 1;
  place[b] = o ? o[0] : 0; place[b + 1] = o ? o[1] : 0; place[b + 2] = o ? o[2] : 0;
  place[b + 3] = q ? q[0] : 0; place[b + 4] = q ? q[1] : 0; place[b + 5] = q ? q[2] : 0; place[b + 6] = q ? q[3] : 1;
  if (typeof sc === 'number') { place[b + 7] = sc; place[b + 8] = sc; place[b + 9] = sc; } else { place[b + 7] = sc[0]; place[b + 8] = sc[1]; place[b + 9] = sc[2]; }
  p.staticSource[k * 2] = s.source === undefined ? -1 : s.source.node;
  p.staticSource[k * 2 + 1] = s.source === undefined ? -1 : s.source.instance;
  p.staticMaterials[k] = s.materials;
  p.staticWeights[k] = undefined;
  if (s.morphWeights !== undefined && p.meshes[at]!.posed !== null) {
    p.staticWeights[k] = Float32Array.from(s.morphWeights);
    p.bytes += s.morphWeights.length * 4;
  }
  if (k > 0 && p.staticIndex[k - 1] > index) p.ascending = false;
  p.staticMesh[k] = at; p.staticIndex[k] = index; p.staticVisibility[k] = s.visibility === undefined ? 1 : s.visibility >>> 0;
}

/** Makes room for `n` placements more. */
function reserve(p: MeshPicker, n: number): void {
  const need = p.staticCount + n, had = p.staticMesh.length;
  if (need <= had) return;
  const cap = Math.max(need, had * 2);
  p.bytes -= staticBytes(p);
  const grown = <T extends Float64Array | Int32Array | Uint32Array>(from: T, to: T): T => { to.set(from); return to; };
  p.staticPlace = grown(p.staticPlace, new Float64Array(cap * STATIC_FLOATS));
  p.staticMesh = grown(p.staticMesh, new Int32Array(cap));
  p.staticIndex = grown(p.staticIndex, new Int32Array(cap));
  p.staticVisibility = grown(p.staticVisibility, new Uint32Array(cap));
  p.staticSource = grown(p.staticSource, new Int32Array(cap * 2));
  p.bytes += staticBytes(p);
}

/** Drops the removed placements; the others keep their order. */
function compact(p: MeshPicker): void {
  let n = 0;
  for (let i = 0; i < p.staticCount; i++) {
    if (p.staticMesh[i] < 0) continue;
    if (n !== i) {
      p.staticPlace.copyWithin(n * STATIC_FLOATS, i * STATIC_FLOATS, (i + 1) * STATIC_FLOATS);
      p.staticSource.copyWithin(n * 2, i * 2, i * 2 + 2);
      p.staticMesh[n] = p.staticMesh[i]; p.staticIndex[n] = p.staticIndex[i]; p.staticVisibility[n] = p.staticVisibility[i];
      p.staticWeights[n] = p.staticWeights[i]; p.staticMaterials[n] = p.staticMaterials[i];
    }
    n++;
  }
  p.staticCount = n;
  p.staticWeights.length = p.staticMaterials.length = n;
  p.dead = 0;
}

const NO_TREE: PlaceTree = {
  nodes: new Float32Array(0), links: new Uint32Array(0), order: new Uint32Array(0), boxes: new Float32Array(0), always: new Int32Array(0), treed: 0,
};

function treeBytes(t: PlaceTree): number {
  return t.nodes.byteLength + t.links.byteLength + t.order.byteLength + t.boxes.byteLength + t.always.byteLength;
}

/** The world boxes and centres of placements [from, to), sorted into those the tree holds and those a pose decides. */
function placeBoxes(p: MeshPicker, boxes: Float32Array, cen: Float32Array, bounded: number[], always: number[], from: number, to: number): void {
  const place = p.staticPlace;
  for (let i = from; i < to; i++) {
    const at = p.staticMesh[i];
    if (at < 0) continue;
    const local = p.meshes[at]!.box, b = i * STATIC_FLOATS;
    const x = place[b + 3], y = place[b + 4], z = place[b + 5], w = place[b + 6];
    // The box follows the rotation of a unit quaternion; anything else is left to the test itself.
    if (local === null || !(Math.abs(x * x + y * y + z * z + w * w - 1) < 1e-3)) { always.push(i); continue; }
    const m00 = 1 - 2 * (y * y + z * z), m01 = 2 * (x * y - z * w), m02 = 2 * (x * z + y * w);
    const m10 = 2 * (x * y + z * w), m11 = 1 - 2 * (x * x + z * z), m12 = 2 * (y * z - x * w);
    const m20 = 2 * (x * z - y * w), m21 = 2 * (y * z + x * w), m22 = 1 - 2 * (x * x + y * y);
    const sx = place[b + 7], sy = place[b + 8], sz = place[b + 9];
    const cx = (local[0] + local[3]) * 0.5 * sx, cy = (local[1] + local[4]) * 0.5 * sy, cz = (local[2] + local[5]) * 0.5 * sz;
    const ex = Math.abs((local[3] - local[0]) * 0.5 * sx), ey = Math.abs((local[4] - local[1]) * 0.5 * sy), ez = Math.abs((local[5] - local[2]) * 0.5 * sz);
    let finite = true;
    for (let k = 0; k < 3; k++) {
      const a = k === 0 ? m00 : k === 1 ? m10 : m20, c = k === 0 ? m01 : k === 1 ? m11 : m21, d = k === 0 ? m02 : k === 1 ? m12 : m22;
      const mid = place[b + k] + a * cx + c * cy + d * cz, half = Math.abs(a) * ex + Math.abs(c) * ey + Math.abs(d) * ez;
      // Wider than the arithmetic of the test and the rounding to float can move a surface.
      const pad = 1e-5 * (1 + Math.abs(mid) + half);
      boxes[i * 6 + k] = mid - half - pad; boxes[i * 6 + 3 + k] = mid + half + pad;
      cen[i * 3 + k] = mid;
      if (!Number.isFinite(mid + half)) finite = false;
    }
    if (finite) bounded.push(i); else always.push(i);
  }
}

/** Builds the tree over every placement there is. Load and edit time: it allocates. */
function* buildPlaceTree(p: MeshPicker): Steps<void> {
  const n = p.staticCount;
  const boxes = new Float32Array(n * 6), cen = new Float32Array(n * 3);
  const bounded: number[] = [], always: number[] = [];
  for (let from = 0; from < n; from += PICK_STEP) {
    const to = Math.min(n, from + PICK_STEP);
    placeBoxes(p, boxes, cen, bounded, always, from, to);
    yield to - from;
  }
  const tree = yield* buildBoxes(boxes, cen, Uint32Array.from(bounded), PLACE_LEAF);
  p.bytes -= treeBytes(p.tree);
  p.tree = { ...tree, boxes, always: Int32Array.from(always), treed: n };
  p.bytes += treeBytes(p.tree);
}

function sizeOf(pm: PickMesh): number {
  let bytes = pm.positions.byteLength + pm.uv.byteLength + pm.indices.byteLength + pm.submeshStart.byteLength + 64
    + pm.submeshFirst.byteLength + pm.submeshMaterial.byteLength + pm.sources.byteLength;
  for (const t of pm.trees) bytes += t.nodes.byteLength + t.links.byteLength + t.order.byteLength;
  return bytes + (pm.posed === null ? 0 : posedBytes(pm.posed));
}

/** The changes of a published scene edit (EditPlan), as far as picking reads them; meshes by content index. */
export interface PickEditPlan {
  readonly addMeshes: { readonly first: number; readonly descs: readonly PickMeshSource[] };
  readonly replaceMeshes: readonly { readonly index: number; readonly desc: PickMeshSource }[];
  readonly updateMeshes: readonly { readonly index: number; readonly desc: PickMeshSource }[];
  readonly addStatics: { readonly first: number; readonly descs: readonly PickStaticSource[] };
  readonly addMaterials?: { readonly first: number; readonly descs: readonly PickMaterialSource[] };
  /** Static indices, ascending. */
  readonly removeStatics: readonly number[];
  readonly release: { readonly meshes: readonly number[] };
}

/**
 * Keeps the copies of `p` in step with the edits of `editor`: they are made while an edit is prepared and installed as
 * it publishes. A function of its own, so the follower holds the picker and the arena map only, not the scene being
 * created (a destroyed Scene object must hold none of it).
 */
export function followEdits(
  editor: { follow(follower: (plan: PickEditPlan) => Steps<() => void> | (() => void)): void }, p: MeshPicker, meshArena: ArrayLike<number>,
): void {
  editor.follow((plan) => preparePickEdit(p, plan, meshArena));
}

/** A mesh an edit makes a copy of; `was` is the arena index of the copy it replaces, -1 for an added mesh. */
interface PickMade {
  readonly content: number;
  readonly desc: PickMeshSource;
  readonly was: number;
}

/**
 * Follows a published edit at once: preparePickEdit and its install in one go. Throws, after the rest is done, for a
 * mesh that cannot be picked.
 */
export function syncPickMeshes(p: MeshPicker, plan: PickEditPlan, meshArena: ArrayLike<number>): void {
  const made = preparePickEdit(p, plan, meshArena);
  (typeof made === 'function' ? made : drain(made))();
}

/**
 * What an edit does to the copies and placements of `p`: released meshes leave, added and replaced ones with `pick` are
 * copied, updated ones that take part are copied again. Static placements keep their mesh; those of a released one are
 * no longer hit. Then the placements the edit adds of meshes that take part join, and the removed ones leave. Nothing
 * of `p` changes until the returned install runs, after the backend published the edit: it reads `meshArena` (content
 * index → arena index, as the edit left it) then, and throws, after the rest is done, for a mesh that cannot be picked.
 * With copies or a tree to build, the install comes from steps that pause between units of work; else at once.
 */
export function preparePickEdit(p: MeshPicker, plan: PickEditPlan, meshArena: ArrayLike<number>): Steps<() => void> | (() => void) {
  const placeOf = (content: number): number => p.meshes.findIndex((pm) => pm !== null && pm.content === content);
  const released = plan.release.meshes.map(placeOf).filter((at) => at >= 0);
  const make: PickMade[] = [];
  for (const u of [...plan.replaceMeshes, ...plan.updateMeshes]) {
    const was = placeOf(u.index);
    if (was >= 0) make.push({ content: u.index, desc: u.desc, was });
  }
  plan.addMeshes.descs.forEach((desc, k) => {
    if (desc.pick === true || desc.pick === 'posed') make.push({ content: plan.addMeshes.first + k, desc, was: -1 });
  });
  // Whether the placements change by more than appending and marking: then they are worked out beside `p`, with their
  // tree. An over-estimate (the edit's placements of other meshes count) costs a copy of the arrays only.
  const replace = released.length > 0 || make.some((m) => m.was >= 0)
    || p.staticCount + plan.addStatics.descs.length - p.tree.treed > Math.max(LOOSE_FLOOR, p.tree.treed >> 3)
    || p.dead + plan.removeStatics.length > Math.max(LOOSE_FLOOR, p.staticCount >> 2);
  if (make.length === 0 && !replace) {
    return () => {
      if (plan.addMaterials !== undefined) addBias(p, plan.addMaterials.first, plan.addMaterials.descs);
      changePlacements(p, plan, (content) => meshArena[content] ?? -1);
    };
  }
  return pickSteps(p, plan, meshArena, released, make, replace);
}

function* pickSteps(
  p: MeshPicker, plan: PickEditPlan, meshArena: ArrayLike<number>, released: readonly number[], make: readonly PickMade[],
  replace: boolean,
): Steps<() => void> {
  const copies: (PickMesh | null)[] = [], errors: unknown[] = [];
  for (const m of make) {
    try {
      copies.push(yield* copyMesh(m.desc, m.content, p.uv));
    } catch (e) {
      errors[copies.length] = e;
      copies.push(null);
    }
  }
  // Beside `p` the copies stand behind its meshes; the install gives them their arena indices.
  const base = p.meshes.length;
  const next = replace ? yield* nextPlacements(p, plan, meshArena, released, make, copies) : null;
  return () => {
    for (const at of [...released, ...make.map((m) => m.was)]) {
      if (at < 0) continue;
      p.bytes -= sizeOf(p.meshes[at]!);
      p.meshes[at] = null;
    }
    let error: unknown = null;
    const places = make.map((m, k) => {
      // An index an edit skipped or gave back has no mesh in the arena.
      const at = meshArena[m.content] ?? -1, pm = copies[k];
      if (at < 0) return -1;
      if (pm === null) { error ??= errors[k]; return -1; }
      while (p.meshes.length <= at) p.meshes.push(null);
      p.meshes[at] = pm;
      p.bytes += sizeOf(pm);
      return at;
    });
    if (plan.addMaterials !== undefined) addBias(p, plan.addMaterials.first, plan.addMaterials.descs);
    if (next === null) changePlacements(p, plan, (content) => meshArena[content] ?? -1);
    else {
      const mesh = next.staticMesh;
      if (make.length > 0) for (let i = 0; i < next.staticCount; i++) if (mesh[i] >= base) mesh[i] = places[mesh[i] - base];
      p.staticCount = next.staticCount; p.staticPlace = next.staticPlace; p.staticMesh = mesh; p.staticIndex = next.staticIndex;
      p.ascending = next.ascending; p.staticVisibility = next.staticVisibility; p.staticSource = next.staticSource;
      p.staticWeights = next.staticWeights; p.staticMaterials = next.staticMaterials; p.dead = next.dead; p.tree = next.tree;
      p.bytes += next.bytes;
    }
    if (error !== null) throw error;
  };
}

/**
 * The placements of `p` as the edit leaves them, in arrays of their own with the tree built over them where it is due.
 * `bytes` is the change against `p`. A made mesh stands at p.meshes.length + its place in `make`.
 */
function* nextPlacements(
  p: MeshPicker, plan: PickEditPlan, meshArena: ArrayLike<number>, released: readonly number[], make: readonly PickMade[],
  copies: readonly (PickMesh | null)[],
): Steps<MeshPicker> {
  const base = p.meshes.length, meshes = [...p.meshes, ...copies];
  const moved = new Map<number, number>(), slots = new Map<number, number>();
  for (const at of released) moved.set(at, -1);
  make.forEach((m, k) => {
    slots.set(m.content, base + k);
    if (m.was >= 0) moved.set(m.was, copies[k] === null ? -1 : base + k);
  });
  for (const at of moved.keys()) meshes[at] = null;
  const next: MeshPicker = { ...p, meshes, bytes: 0 };
  next.staticPlace = p.staticPlace.slice();
  yield p.staticCount;
  next.staticMesh = p.staticMesh.slice(); next.staticIndex = p.staticIndex.slice();
  next.staticVisibility = p.staticVisibility.slice(); next.staticSource = p.staticSource.slice();
  next.staticWeights = p.staticWeights.slice(); next.staticMaterials = p.staticMaterials.slice();
  yield p.staticCount;
  // Boxes in the tree are those of the meshes that were there.
  let stale = false;
  if (moved.size > 0) {
    for (let i = 0; i < next.staticCount; i++) {
      if (i % PICK_STEP === PICK_STEP - 1) yield PICK_STEP;
      const to = moved.get(next.staticMesh[i]);
      if (to === undefined) continue;
      if (to < 0) removePlacement(next, i);
      else { next.staticMesh[i] = to; stale = true; }
    }
    yield next.staticCount % PICK_STEP;
  }
  const slotOf = (content: number): number => slots.get(content) ?? meshArena[content] ?? -1;
  const { first, descs } = plan.addStatics;
  reserve(next, descs.length);
  for (let from = 0; from < descs.length; from += PICK_STEP) {
    const to = Math.min(descs.length, from + PICK_STEP);
    for (let j = from; j < to; j++) appendPlacement(next, descs[j], slotOf(descs[j].mesh), first + j);
    yield to - from;
  }
  for (let from = 0; from < plan.removeStatics.length; from += PICK_STEP) {
    const to = Math.min(plan.removeStatics.length, from + PICK_STEP);
    for (let k = from; k < to; k++) dropPlacement(next, plan.removeStatics[k]);
    yield to - from;
  }
  const compacting = next.dead > Math.max(LOOSE_FLOOR, next.staticCount >> 2);
  if (compacting) { compact(next); yield next.staticCount; }
  if (compacting || stale || next.staticCount - next.tree.treed > Math.max(LOOSE_FLOOR, next.tree.treed >> 3)) yield* buildPlaceTree(next);
  return next;
}

/** Appends the edit's placements and marks the removed ones, in `p` itself: the tree stays as it is. */
function changePlacements(p: MeshPicker, plan: PickEditPlan, slotOf: (content: number) => number): void {
  const { first, descs } = plan.addStatics;
  if (descs.length > 0) reserve(p, descs.length);
  for (let j = 0; j < descs.length; j++) appendPlacement(p, descs[j], slotOf(descs[j].mesh), first + j);
  for (const index of plan.removeStatics) dropPlacement(p, index);
}

/** The placement of an edit, when its mesh takes part. The arrays have room for it. */
function appendPlacement(p: MeshPicker, s: PickStaticSource, at: number, index: number): void {
  if (at >= 0 && p.meshes[at]) addPlacement(p, s, at, index);
}

/** Takes out the placement numbered `index`, if it takes part. */
function dropPlacement(p: MeshPicker, index: number): void {
  const i = placementOf(p, index);
  if (i >= 0 && p.staticMesh[i] >= 0) removePlacement(p, i);
}

/** Takes in the depth bias of the materials numbered from `first`. */
function addBias(p: MeshPicker, first: number, materials: readonly PickMaterialSource[]): void {
  for (let k = 0; k < materials.length; k++) {
    const bias = materials[k].depthBias;
    // One step of a float depth buffer is 2^-23 of the depth, and reversed depth goes as 1 / distance.
    const step = (typeof bias === 'number' ? bias : bias?.constant ?? 0) * 2 ** -23;
    if (step === 0) continue;
    if (p.bias === null || p.bias.length < first + materials.length) {
      const next = new Float64Array(first + materials.length);
      if (p.bias !== null) next.set(p.bias);
      p.bias = next;
    }
    p.bias[first + k] = step;
  }
}

/** Where the placement numbered `index` is, or −1. */
function placementOf(p: MeshPicker, index: number): number {
  if (!p.ascending) {
    const i = p.staticIndex.indexOf(index);
    return i < p.staticCount ? i : -1;
  }
  let lo = 0, hi = p.staticCount;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (p.staticIndex[mid] < index) lo = mid + 1; else hi = mid;
  }
  return lo < p.staticCount && p.staticIndex[lo] === index ? lo : -1;
}

function removePlacement(p: MeshPicker, i: number): void {
  p.staticVisibility[i] = 0; p.staticMesh[i] = -1; p.staticWeights[i] = p.staticMaterials[i] = undefined;
  p.dead++;
}

const RIGID = 'picking supports static meshes and rigid parts stored as joints (one joint at full weight for every vertex of a triangle)';

/**
 * Per vertex of a skinned mesh, the joint it follows alone; null when a vertex blends joints or a triangle spans two,
 * with `why` saying which.
 */
function* rigidJoints(vertices: Uint8Array, count: number, idx: Uint16Array | Uint32Array, why: string[]): Steps<Uint8Array | null> {
  const out = new Uint8Array(count);
  for (let v = 0; v < count; v++) {
    if (v % PICK_STEP === PICK_STEP - 1) yield PICK_STEP;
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
    if (t % PICK_STEP === 0) yield t === 0 ? count % PICK_STEP : PICK_STEP;
    const j = out[idx[t * 3]];
    if (out[idx[t * 3 + 1]] !== j || out[idx[t * 3 + 2]] !== j) { why.push(`triangle ${t} spans joints`); return null; }
  }
  return out;
}

function* copyMesh(m: PickMeshSource, content: number, keepUv: boolean): Steps<PickMesh> {
  const where = `pick: mesh ${content} (${m.name})`;
  if (m.layout !== 'static' && m.layout !== 'skinned') fail(`${where} uses the ${m.layout} vertex layout; ${RIGID}`);
  const posable = m.pick === 'posed';
  if (m.morph !== undefined && !posable) fail(`${where} has morph targets; say pick: 'posed' to pick it as they shape it`);
  const vc = m.vertexCount;
  const stride = m.layout === 'skinned' ? 32 : 24, half = stride / 2;
  if (m.vertices.byteLength !== vc * stride) fail(`${where}: ${m.vertices.byteLength} vertex bytes, expected ${vc} × ${stride}`);
  const vb = m.vertices.byteOffset % 2 === 0 ? m.vertices : m.vertices.slice();
  const u16 = new Uint16Array(vb.buffer, vb.byteOffset, vc * half);
  // A mesh whose uv0 range is a point has that uv everywhere, and needs none per vertex.
  const hasUv = keepUv && (m.uvMax[0] !== m.uvMin[0] || m.uvMax[1] !== m.uvMin[1]);
  const positions = new Float32Array(vc * 3), stored = new Uint16Array(vc * 3), uv = new Uint16Array(hasUv ? vc * 2 : 0);
  const lo = Float64Array.of(m.aabbMin[0], m.aabbMin[1], m.aabbMin[2]);
  const extent = Float64Array.of(m.aabbMax[0] - lo[0], m.aabbMax[1] - lo[1], m.aabbMax[2] - lo[2]);
  for (let from = 0; from < vc; from += PICK_STEP) {
    const to = Math.min(vc, from + PICK_STEP);
    decodeRange(u16, half, lo, extent, stored, positions, hasUv ? uv : null, from, to);
    yield to - from;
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
  const submeshMaterial = Int32Array.from(subs, (s) => s.material ?? 0);
  const indices = vc <= 65536 ? new Uint16Array(tris * 3) : new Uint32Array(tris * 3);
  for (let s = 0; s < subs.length; s++) {
    const sm = subs[s], base = sm.baseVertex ?? 0, first = sm.firstIndex, o = submeshStart[s] * 3, len = (submeshStart[s + 1] - submeshStart[s]) * 3;
    if (!(first >= 0 && first + len <= total)) fail(`${where} submesh ${s}: index range out of bounds`);
    for (let from = 0; from < len; from += PICK_STEP * 3) {
      const to = Math.min(len, from + PICK_STEP * 3);
      const bad = indexRange(src, indices, first, o, base, vc, from, to);
      if (bad >= 0) fail(`${where} submesh ${s}: index ${src[first + bad]} + ${base} ≥ vertexCount ${vc}`);
      yield (to - from) / 3;
    }
  }
  const uvMin = new Float64Array(keepUv ? [m.uvMin[0], m.uvMin[1]] : [0, 0]);
  const uvScale = new Float64Array(hasUv ? [(m.uvMax[0] - m.uvMin[0]) / 65535, (m.uvMax[1] - m.uvMin[1]) / 65535] : [0, 0]);
  const ranges = [...(m.instanceSources ?? [])].sort((a, b) => a.firstIndex - b.firstIndex);
  const sources = new Int32Array(ranges.length * 4);
  ranges.forEach((r, i) => sources.set([r.firstIndex, r.firstIndex + r.indexCount, r.node, r.instance], i * 4));
  const why: string[] = [];
  const rigid = m.layout === 'skinned' ? yield* rigidJoints(vb, vc, indices, why) : null;
  const bends = m.layout === 'skinned' && rigid === null;
  if (bends && !posable) fail(`${where} deforms (${why[0]}); ${RIGID}, or with pick: 'posed' as it is posed`);
  if (bends || m.morph !== undefined) {
    // One leaf over every triangle, its box the bounds of the latest pose.
    const posed = yield* createPosedSteps(positions, m.layout === 'skinned' ? vb : null, m.morph as PosedMorphSource | undefined, where, PICK_STEP);
    const order = new Uint32Array(tris);
    for (let t = 0; t < tris; t++) order[t] = t;
    yield tris;
    const tree: PickTree = { joint: -1, nodes: posed.box, links: Uint32Array.of(0, tris), order };
    return {
      content, positions, lo: new Float64Array(3), extent: Float64Array.of(65535, 65535, 65535), uv, uvMin, uvScale, indices,
      submeshStart, submeshFirst, submeshMaterial, sources, trees: [tree], posed, box: null, radius: Infinity,
    };
  }
  const trees = yield* buildTrees(positions, indices, tris, rigid);
  // The union of the roots: what a static placement covers, and an instance too when no joint moves it.
  const box = Float64Array.of(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity);
  for (const t of trees) {
    if (t.nodes.length === 0) continue;
    for (let k = 0; k < 3; k++) { box[k] = Math.min(box[k], t.nodes[k]); box[k + 3] = Math.max(box[k + 3], t.nodes[k + 3]); }
  }
  if (tris === 0) box.fill(0);
  let radius = Infinity;
  if (rigid === null) {
    let sum = 0;
    for (let k = 0; k < 3; k++) sum += Math.max(box[k] * box[k], box[k + 3] * box[k + 3]);
    radius = Math.sqrt(sum);
  }
  return { content, positions: stored, lo, extent, uv, uvMin, uvScale, indices, submeshStart, submeshFirst, submeshMaterial, sources, trees, posed: null, box, radius };
}

/** Positions, as stored and decoded, and uv0 of vertices [from, to). */
function decodeRange(
  u16: Uint16Array, half: number, lo: Float64Array, extent: Float64Array, stored: Uint16Array, positions: Float32Array,
  uv: Uint16Array | null, from: number, to: number,
): void {
  for (let v = from; v < to; v++) {
    const h = v * half;
    for (let k = 0; k < 3; k++) {
      stored[v * 3 + k] = u16[h + k];
      positions[v * 3 + k] = lo[k] + (u16[h + k] / 65535) * extent[k];
    }
    if (uv !== null) { uv[v * 2] = u16[h + 8]; uv[v * 2 + 1] = u16[h + 9]; }
  }
}

/** Writes a submesh's indices [from, to) with baseVertex added; the first that is out of range, or -1. */
function indexRange(
  src: Uint16Array | Uint32Array, out: Uint16Array | Uint32Array, first: number, at: number, base: number, vertices: number,
  from: number, to: number,
): number {
  for (let k = from; k < to; k++) {
    const x = src[first + k] + base;
    if (!(x < vertices)) return k;
    out[at + k] = x;
  }
  return -1;
}

/** One tree over all triangles, or one per joint of a rigid mesh. */
function* buildTrees(pos: Float32Array, idx: Uint16Array | Uint32Array, tris: number, joints: Uint8Array | null): Steps<PickTree[]> {
  // Triangle boxes and centroids, shared by the trees.
  const tb = new Float32Array(tris * 6), cen = new Float32Array(tris * 3);
  for (let from = 0; from < tris; from += PICK_STEP) {
    const to = Math.min(tris, from + PICK_STEP);
    triangleBoxes(pos, idx, tb, cen, from, to);
    yield to - from;
  }
  const all = new Uint32Array(tris);
  for (let t = 0; t < tris; t++) all[t] = t;
  if (joints === null) return [{ joint: -1, ...(yield* buildBoxes(tb, cen, all, LEAF)) }];
  const byJoint = new Map<number, number[]>();
  for (let t = 0; t < tris; t++) {
    if (t % PICK_STEP === PICK_STEP - 1) yield PICK_STEP;
    const j = joints[idx[t * 3]];
    let list = byJoint.get(j);
    if (list === undefined) byJoint.set(j, list = []);
    list.push(t);
  }
  const trees: PickTree[] = [];
  for (const [joint, list] of byJoint) trees.push({ joint, ...(yield* buildBoxes(tb, cen, Uint32Array.from(list), LEAF)) });
  return trees;
}

/** The boxes and centroids of triangles [from, to). */
function triangleBoxes(pos: Float32Array, idx: Uint16Array | Uint32Array, tb: Float32Array, cen: Float32Array, from: number, to: number): void {
  for (let t = from; t < to; t++) {
    for (let k = 0; k < 3; k++) {
      const a = pos[idx[t * 3] * 3 + k], b = pos[idx[t * 3 + 1] * 3 + k], c = pos[idx[t * 3 + 2] * 3 + k];
      const mn = Math.min(a, b, c), mx = Math.max(a, b, c);
      tb[t * 6 + k] = mn; tb[t * 6 + 3 + k] = mx; cen[t * 3 + k] = (mn + mx) * 0.5;
    }
  }
}

/** Widens `box` (boxes' min and max, then centroids') by the items order[from, to). */
function widen(box: Float64Array, tb: Float32Array, cen: Float32Array, order: Uint32Array, from: number, to: number): void {
  let x0 = box[0], y0 = box[1], z0 = box[2], x1 = box[3], y1 = box[4], z1 = box[5];
  let cx0 = box[6], cy0 = box[7], cz0 = box[8], cx1 = box[9], cy1 = box[10], cz1 = box[11];
  for (let k = from; k < to; k++) {
    const t = order[k], b = t * 6, c = t * 3;
    x0 = Math.min(x0, tb[b]); y0 = Math.min(y0, tb[b + 1]); z0 = Math.min(z0, tb[b + 2]);
    x1 = Math.max(x1, tb[b + 3]); y1 = Math.max(y1, tb[b + 4]); z1 = Math.max(z1, tb[b + 5]);
    cx0 = Math.min(cx0, cen[c]); cy0 = Math.min(cy0, cen[c + 1]); cz0 = Math.min(cz0, cen[c + 2]);
    cx1 = Math.max(cx1, cen[c]); cy1 = Math.max(cy1, cen[c + 1]); cz1 = Math.max(cz1, cen[c + 2]);
  }
  box[0] = x0; box[1] = y0; box[2] = z0; box[3] = x1; box[4] = y1; box[5] = z1;
  box[6] = cx0; box[7] = cy0; box[8] = cz0; box[9] = cx1; box[10] = cy1; box[11] = cz1;
}

/** An empty box of items and one of their centroids, as widen starts them. */
const EMPTY_BOXES = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity, Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];

/** A median-split tree over the items of `order`, whose boxes are tb[6 · item ..] and centres cen[3 · item ..]. */
function* buildBoxes(tb: Float32Array, cen: Float32Array, order: Uint32Array, leaf: number): Steps<Omit<PickTree, 'joint'>> {
  const tris = order.length;
  if (tris === 0) return { nodes: new Float32Array(0), links: new Uint32Array(0), order };
  // Full leaves but the last: ceil(tris / leaf) of them, and one fewer inner nodes.
  const cap = 2 * Math.ceil(tris / leaf);
  const nodes = new Float32Array(cap * 6), links = new Uint32Array(cap * 2);
  const work: number[] = [0, 0, tris]; // node, first, end
  const box = new Float64Array(12), ends = new Int32Array(2);
  let count = 1, handled = 0;
  while (work.length > 0) {
    const end = work.pop()!, first = work.pop()!, node = work.pop()!;
    box.set(EMPTY_BOXES);
    for (let from = first; from < end; from += PICK_STEP) {
      const to = Math.min(end, from + PICK_STEP);
      widen(box, tb, cen, order, from, to);
      handled += to - from;
      if (handled >= PICK_STEP) { yield handled; handled = 0; }
    }
    const o = node * 6;
    for (let k = 0; k < 6; k++) nodes[o + k] = box[k];
    if (end - first <= leaf) { links[node * 2] = first; links[node * 2 + 1] = end - first; continue; }
    const ex = box[9] - box[6], ey = box[10] - box[7], ez = box[11] - box[8];
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    // The left half: half the leaves (rounded up), all of them full.
    const mid = first + leaf * Math.ceil(Math.ceil((end - first) / leaf) / 2);
    // A short range is counted by the bounds above; a long one is worth its pauses.
    if (end - first <= PICK_STEP) selectNth(order, cen, axis, first, end, mid, ends);
    else handled = yield* selectSliced(order, cen, axis, first, end, mid, ends, handled);
    const left = count;
    count += 2;
    links[node * 2] = left; links[node * 2 + 1] = 0;
    work.push(left + 1, mid, end, left, first, mid);
  }
  yield handled;
  return { nodes: nodes.slice(0, count * 6), links: links.slice(0, count * 2), order };
}

/**
 * Reorders order[first, end) so that entry nth has the centroid it would have sorted on `axis`, smaller ones before it.
 * `ends` is scratch for partition. selectSliced does the same, pausing, for a range too long for one unit of work.
 */
function selectNth(order: Uint32Array, cen: Float32Array, axis: number, first: number, end: number, nth: number, ends: Int32Array): void {
  let lo = first, hi = end - 1;
  while (hi > lo) {
    ends[0] = lo; ends[1] = hi;
    partition(order, cen, axis, cen[order[(lo + hi) >> 1] * 3 + axis], ends, order.length);
    if (nth <= ends[1]) hi = ends[1];
    else if (nth >= ends[0]) lo = ends[0];
    else break;
  }
}

/** selectNth that counts what it passes onto `handled`, pauses at PICK_STEP, and returns the rest. */
function* selectSliced(
  order: Uint32Array, cen: Float32Array, axis: number, first: number, end: number, nth: number, ends: Int32Array, handled: number,
): Steps<number> {
  let lo = first, hi = end - 1;
  while (hi > lo) {
    const pivot = cen[order[(lo + hi) >> 1] * 3 + axis];
    ends[0] = lo; ends[1] = hi;
    while (ends[0] <= ends[1]) {
      const before = ends[1] - ends[0];
      partition(order, cen, axis, pivot, ends, PICK_STEP / 2);
      handled += before - (ends[1] - ends[0]);
      if (handled >= PICK_STEP) { yield handled; handled = 0; }
    }
    if (nth <= ends[1]) hi = ends[1];
    else if (nth >= ends[0]) lo = ends[0];
    else break;
  }
  return handled;
}

/**
 * Partitions around `pivot` between ends[0] and ends[1], which it moves, until they cross or one has moved `limit`
 * entries: a scan over sorted centroids would otherwise run as long as the range. A scan cut short goes on in the next
 * call, which finds the ends where it left them.
 */
function partition(order: Uint32Array, cen: Float32Array, axis: number, pivot: number, ends: Int32Array, limit: number): void {
  let i = ends[0], j = ends[1];
  const stopI = i + limit, stopJ = j - limit;
  while (i <= j) {
    while (i < stopI && cen[order[i] * 3 + axis] < pivot) i++;
    while (j > stopJ && cen[order[j] * 3 + axis] > pivot) j--;
    if (i >= stopI || j <= stopJ) break;
    if (i <= j) { const t = order[i]; order[i] = order[j]; order[j] = t; i++; j--; }
  }
  ends[0] = i; ends[1] = j;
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
/** The caller's ray for the tree over the placements: origin, direction, inverse direction, nearest hit so far. */
const tray = new Float64Array(10);
/** The query's mask, here because a number above 2³¹ passed to a call V8 does not inline is boxed. */
const admitted = new Uint32Array(1);
/** Nodes of that tree still to visit. */
const placeStack = new Int32Array(64);
/** BVH nodes still to visit. A median split halves every node, so 2 · 32 levels cover any mesh. */
const stack = new Int32Array(64);
/** The three vertices writeHit reads. */
const corner = new Float64Array(9);
/** Where enterBox's ray enters the box. */
const entry = new Float64Array(1);

/** The ray of the tree in test, in mesh space: origin xyz, direction xyz, inverse direction xyz, nearest hit so far, hit in collection. */
const lray = new Float64Array(12);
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
// Depth bias of the instance walked: the picker's table (null without any), its submeshes' materials, and how much
// farther than the nearest hit a box may start and still hold a nearer one.
let atBias: Float64Array | null = null;
let atMaterials: ArrayLike<number> = [], atReach = 1;

/** Turns the distance of a hit on `triangle` (lray[10]) into the one it sorts and compares as. */
function applyBias(pm: PickMesh, triangle: number): void {
  let sub = 0;
  while (pm.submeshStart[sub + 1] <= triangle) sub++;
  lray[10] -= lray[10] * (atBias![atMaterials[sub]] ?? 0);
}
/** What the scan of a pickAll writes its nearest-hit state to, which stays unhit. */
const unhit = createMeshHit();

/**
 * 1 when the ray `r` (lray or tray) enters box `node` of `nodes` at some t in [0, r[9]], with entry[0] = that t,
 * else 0. An axis the ray runs along (d = 0) is a slab test of the origin alone. Reads the ray from an array:
 * doubles passed to a call V8 does not inline are boxed.
 */
function enterBox(r: Float64Array, nodes: Float32Array, node: number): number {
  const b = node * 6;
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
 * by the caller). Only hits with t below `maxDistance` count. Allocation-free.
 */
export function pickMeshes(
  p: MeshPicker, r: ArrayLike<number>, inst: PickInstances, hit: MeshHit, mask = 0xffffffff, maxDistance = Infinity,
): boolean {
  if (!(maxDistance >= 0)) fail(`pick: maxDistance is ${maxDistance}, not a distance of 0 or more`);
  p.handle = 0;
  resetMeshHit(hit);
  // The tests take only what is nearer than hit.t, so the limit is where it starts.
  hit.t = maxDistance;
  const hitSlot = scan(p, r, inst, hit, mask);
  if (hit.mesh < 0) hit.t = Infinity;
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
  maxDistance = Infinity,
): number {
  if (!(maxDistance >= 0)) fail(`pick: maxDistance is ${maxDistance}, not a distance of 0 or more`);
  p.handle = 0;
  for (let i = 0; i < hits.length; i++) resetMeshHit(hits[i]);
  if (slots.length < hits.length) slots = new Int32Array(hits.length * 2);
  collected = hits;
  total = 0;
  resetMeshHit(unhit);
  unhit.t = maxDistance;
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

/** Tests static placement `i`, when the mask admits it. */
function testPlacement(p: MeshPicker, i: number, hit: MeshHit): void {
  if (((p.staticVisibility[i] & admitted[0]) >>> 0) === 0) return;
  const sp = p.staticPlace;
  for (let k = 0; k < STATIC_FLOATS; k++) place[k] = sp[i * STATIC_FLOATS + k];
  const pm = p.meshes[p.staticMesh[i]]!;
  atStatic = p.staticIndex[i];
  if (pm.posed !== null) { shapeWeights = p.staticWeights[i] ?? pm.posed.defaults; shapeAt = 0; }
  atMaterials = p.staticMaterials[i] ?? pm.submeshMaterial;
  testInstance(p, pm, 0, atStatic, 0, undefined, hit);
}

/** The static placements along the ray: those outside the tree one by one, then the tree's, nearest boxes first. */
function scanStatics(p: MeshPicker, hit: MeshHit): void {
  const { nodes, links, order, boxes, always, treed } = p.tree;
  for (let i = treed; i < p.staticCount; i++) testPlacement(p, i, hit);
  for (let i = 0; i < always.length; i++) testPlacement(p, always[i], hit);
  if (nodes.length === 0) return;
  for (let k = 0; k < 6; k++) tray[k] = wray[k];
  tray[6] = 1 / tray[3]; tray[7] = 1 / tray[4]; tray[8] = 1 / tray[5];
  let sp = 0;
  placeStack[sp++] = 0;
  while (sp > 0) {
    const node = placeStack[--sp];
    tray[9] = hit.t * atReach;
    if (enterBox(tray, nodes, node) === 0) continue;
    const n = links[node * 2 + 1];
    if (n === 0) {
      const a = links[node * 2], b = a + 1;
      const hitA = enterBox(tray, nodes, a), tA = entry[0];
      const hitB = enterBox(tray, nodes, b), tB = entry[0];
      if (hitA !== 0 && hitB !== 0) {
        if (tA <= tB) { placeStack[sp++] = b; placeStack[sp++] = a; } else { placeStack[sp++] = a; placeStack[sp++] = b; }
      } else if (hitA !== 0) placeStack[sp++] = a;
      else if (hitB !== 0) placeStack[sp++] = b;
      continue;
    }
    for (let k = links[node * 2], e = k + n; k < e; k++) {
      const i = order[k];
      tray[9] = hit.t * atReach;
      if (enterBox(tray, boxes, i) !== 0) testPlacement(p, i, hit);
    }
  }
}

/** Whether the ray passes the sphere of `pm` at the instance in `place` before the nearest hit. Objects, not numbers: see admitted. */
function missesSphere(pm: PickMesh, hit: MeshHit): boolean {
  const radius = pm.radius, limit = hit.t * atReach;
  const x = place[0] - wray[0], y = place[1] - wray[1], z = place[2] - wray[2];
  const dx = wray[3], dy = wray[4], dz = wray[5];
  const dd = dx * dx + dy * dy + dz * dz;
  let t = dd > 0 ? (x * dx + y * dy + z * dz) / dd : 0;
  t = t < 0 ? 0 : t > limit ? limit : t;
  const ex = x - dx * t, ey = y - dy * t, ez = z - dz * t;
  const reach = radius * Math.max(Math.abs(place[7]), Math.abs(place[8]), Math.abs(place[9])) * 1.001 + 1e-4;
  return ex * ex + ey * ey + ez * ez > reach * reach;
}

/** Tests the placements and instances; returns the slot of the nearest dynamic hit, else 0. */
function scan(p: MeshPicker, r: ArrayLike<number>, inst: PickInstances, hit: MeshHit, mask: number): number {
  for (let k = 0; k < 6; k++) wray[k] = r[k];
  atBias = p.bias;
  atReach = 1;
  if (atBias !== null) for (const b of atBias) atReach = Math.max(atReach, 1 / (1 - b));
  let hitSlot = 0;
  admitted[0] = mask;
  atSlot = 0;
  scanStatics(p, hit);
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
    if (pm.radius !== Infinity && missesSphere(pm, hit)) continue;
    const offset = inst.records === undefined ? 0 : inst.records[inst.firstItem![slot] * inst.recordWords! + inst.jointWord!];
    if (pm.posed !== null) {
      const block = morph ? morph.blockOf[slot] : 0;
      shapeWeights = block === 0 ? pm.posed.defaults : morph!.weights;
      shapeAt = block === 0 ? 0 : ((block - 1) / morph!.blockSize) * morph!.meshes.maxTargets;
    }
    atSlot = slot;
    atMaterials = pm.submeshMaterial;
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
  const i = placementOf(p, h.staticIndex);
  if (i < 0 || p.staticSource[i * 2] < 0) return;
  h.sourceNode = p.staticSource[i * 2];
  h.sourceInstance = p.staticSource[i * 2 + 1];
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
  const lx = pm.lo[0], ly = pm.lo[1], lz = pm.lo[2], wx = pm.extent[0], wy = pm.extent[1], wz = pm.extent[2];
  const ox = r[0], oy = r[1], oz = r[2], dx = r[3], dy = r[4], dz = r[5];
  let found = -1, fu = 0, fv = 0;
  // r[11] is the nearest hit so far and r[9] how far a box may start: both in the array, as a number held in a local
  // across the call below would be allocated.
  r[11] = r[9];
  r[9] = r[11] * atReach;
  let sp = 0;
  stack[sp++] = 0;
  while (sp > 0) {
    const node = stack[--sp];
    if (enterBox(lray, nodes, node) === 0) continue;
    const n = links[node * 2 + 1];
    if (n === 0) {
      // Nearer child first: pushed last.
      const a = links[node * 2], b = a + 1;
      const hitA = enterBox(r, nodes, a), tA = entry[0];
      const hitB = enterBox(r, nodes, b), tB = entry[0];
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
      const x0 = Math.fround(lx + (pos[i0] / 65535) * wx), y0 = Math.fround(ly + (pos[i0 + 1] / 65535) * wy), z0 = Math.fround(lz + (pos[i0 + 2] / 65535) * wz);
      const e1x = Math.fround(lx + (pos[i1] / 65535) * wx) - x0, e1y = Math.fround(ly + (pos[i1 + 1] / 65535) * wy) - y0, e1z = Math.fround(lz + (pos[i1 + 2] / 65535) * wz) - z0;
      const e2x = Math.fround(lx + (pos[i2] / 65535) * wx) - x0, e2y = Math.fround(ly + (pos[i2 + 1] / 65535) * wy) - y0, e2z = Math.fround(lz + (pos[i2 + 2] / 65535) * wz) - z0;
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
      r[10] = (e2x * qx2 + e2y * qy2 + e2z * qz2) * inv;
      if (r[10] < 0) continue;
      if (atBias !== null) applyBias(pm, t);
      if (r[10] >= r[11]) continue;
      bary[0] = u; bary[1] = v;
      if (collected !== null) { collect(pm, t); continue; }
      found = t; r[11] = r[10]; r[9] = r[10] * atReach; fu = u; fv = v;
    }
  }
  if (found >= 0) { bary[0] = fu; bary[1] = fv; }
  r[9] = r[11];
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
    lray.set(iray); lray[9] = h.t * atReach;
    lray[6] = 1 / lray[3]; lray[7] = 1 / lray[4]; lray[8] = 1 / lray[5];
    posedBounds(shape, shapeWeights!, shapeAt, joints, jointOffset);
    if (enterBox(lray, shape.box, 0) === 0) return false;
    poseMesh(shape, pm.positions as Float32Array, shapeWeights!, shapeAt, joints, jointOffset);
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

/** Puts vertex `v` in local space at corner[at ..]. */
function decodeVertex(pm: PickMesh, v: number, at: number): void {
  for (let k = 0; k < 3; k++) corner[at + k] = Math.fround(pm.lo[k] + (pm.positions[v * 3 + k] / 65535) * pm.extent[k]);
}

/** Writes triangle `found` of the instance in `place`, hit at record's t and barycentrics, to h. */
function writeHit(pm: PickMesh, found: number, h: MeshHit, staticIndex: number, posed: boolean, joint: Float64Array): void {
  const ax = place[7], ay = place[8], az = place[9], qw = place[6];
  const idx = pm.indices, best = record[0], bu = record[1], bv = record[2];
  let sub = 0;
  while (pm.submeshStart[sub + 1] <= found) sub++;
  h.t = best; h.staticIndex = staticIndex; h.mesh = pm.content; h.block = null; h.blockIndex = -1; h.submesh = sub; h.triangle = found - pm.submeshStart[sub];
  findSource(pm, pm.submeshFirst[sub] + (found - pm.submeshStart[sub]) * 3, h);
  h.point[0] = wray[0] + wray[3] * best; h.point[1] = wray[1] + wray[4] * best; h.point[2] = wray[2] + wray[5] * best;
  const j0 = idx[found * 3], j1 = idx[found * 3 + 1], j2 = idx[found * 3 + 2], w0 = 1 - bu - bv;
  const uv = pm.uv, um = pm.uvMin, us = pm.uvScale;
  if (uv.length === 0) { h.uv[0] = um[0]; h.uv[1] = um[1]; } else {
    h.uv[0] = um[0] + us[0] * (w0 * uv[j0 * 2] + bu * uv[j1 * 2] + bv * uv[j2 * 2]);
    h.uv[1] = um[1] + us[1] * (w0 * uv[j0 * 2 + 1] + bu * uv[j1 * 2 + 1] + bv * uv[j2 * 2 + 1]);
  }
  // Front normal: the mesh e1 × e2 through the inverse transpose of rotate · scale · joint, rotate(q, (J⁻ᵀ n) ⊘ axes).
  decodeVertex(pm, j0, 0); decodeVertex(pm, j1, 3); decodeVertex(pm, j2, 6);
  const f1x = corner[3] - corner[0], f1y = corner[4] - corner[1], f1z = corner[5] - corner[2];
  const f2x = corner[6] - corner[0], f2y = corner[7] - corner[1], f2z = corner[8] - corner[2];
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
