// Rectangle selection (zorzajs/editing): the objects whose bounds or triangles a screen rectangle touches in one view.
//
// The rectangle and the view's camera make a convex volume, and the test runs in clip space, where its six faces are
// linear: x ≥ x0·w, x ≤ x1·w, y ≥ y0·w, y ≤ y1·w, and reverse-Z's z ≤ w (near) and z ≥ 0 (far; a perspective camera's
// z is its positive near distance, so it has none). Nothing is divided by w, so geometry that crosses the camera plane
// needs no special case. A triangle touches when clipping it by the six planes (Sutherland and Hodgman 1974) leaves
// something. A box touches when one of its faces does, or when the whole volume lies inside it.
//
// Poses are those of the last frame, as Scene.pick reads them. Occlusion is not considered. Everything here runs on a
// call, never per frame.

import { fail } from '../core/assert.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { ALL_VISIBILITY, DEFAULT_VISIBILITY, type ViewRect } from '../scene-contract/views.ts';
import { I_JOINT_OFFSET, INSTANCE_FLOATS } from '../render/instance-layout.ts';
import { objectAt, type Instance } from './instance.ts';
import { manyHosts } from './instance-transform.ts';
import type { Scene } from '../engine.ts';
import type { MeshPicker } from './mesh-picking.ts';
import type { Many } from './many.ts';
import type { SceneNode } from './groups.ts';
import { checkView, readView, type EditingCanvas } from './editing-view.ts';

/** What selectRect tests, and through which view. */
export interface RectQuery {
  readonly camera: Camera;
  /** The canvas the view draws into. */
  readonly canvas: EditingCanvas;
  /**
   * The selection rectangle in CSS pixels from the canvas's top left, as pointer events give them. A negative width or
   * height (a drag up or to the left) is read as the same rectangle. It is clipped to the view.
   */
  readonly rect: ViewRect;
  /** The view's rectangle in output pixels, as CameraView.rect. Without one it is the whole canvas. @default null */
  readonly view?: ViewRect | null;
  /** The camera's visibility mask, as CameraView.mask. @default every bit */
  readonly mask?: number;
  /**
   * 'geometry' tests the triangles of meshes that say `pick: true` and the boxes of the rest; 'bounds' tests every
   * mesh's box, which is faster and takes more. @default 'geometry'
   */
  readonly precision?: 'geometry' | 'bounds';
}

/** One instance of a block of addMany. */
export interface BlockMember {
  readonly block: Many;
  readonly index: number;
}

/** What a rectangle touches. Each entry appears once. */
export interface RectSelection {
  /** Objects of scene.add. A model is one object, whichever of its parts is touched. */
  readonly objects: Instance[];
  /** Instances of addMany blocks. */
  readonly members: BlockMember[];
  /**
   * Indices into SceneContent.statics. Only statics of meshes that say `pick: true` are known to the scene as objects
   * of their own, as with Scene.pick.
   */
  readonly statics: number[];
  /** Every group above a selected object, nearest first for each. */
  readonly groups: SceneNode[];
}

/** Returns an empty result, to pass to selectRect as `out` and reuse from call to call. */
export function createRectSelection(): RectSelection {
  return { objects: [], members: [], statics: [], groups: [] };
}

/** The least width and height a rectangle is tested with, in CSS pixels. */
const MIN_EXTENT = 1e-3;
const view = new Float64Array(4);
/** x0, x1, y0, y1 of the rectangle in NDC. */
const sides = new Float64Array(4);
/** The model-to-clip matrix of what is being tested, column-major. */
const toClip = new Float64Array(16);
/** The model matrix, and a joint's before it. */
const model = new Float64Array(16), jointed = new Float64Array(16);
/** Clip coordinates of the three vertices in test, and two polygon buffers (a triangle and six cuts: 9 vertices). */
const tri = new Float64Array(12);
let polyA = new Float64Array(9 * 4), polyB = new Float64Array(9 * 4);
const box = new Float64Array(6);
const corner = new Float64Array(8 * 4);
/** The 12 triangles of a box whose corner i takes max x for bit 0, max y for bit 1, max z for bit 2. */
const BOX_TRIANGLES = [0, 1, 3, 0, 3, 2, 4, 5, 7, 4, 7, 6, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 3, 7, 1, 7, 5];
/** The near point of the rectangle's centre in the world. */
const probe = new Float64Array(3);

/** The signed distance of clip vertex i of `v` to face `p` of the volume: inside at 0 and above. */
function face(v: Float64Array, i: number, p: number): number {
  const o = i * 4, x = v[o], y = v[o + 1], z = v[o + 2], w = v[o + 3];
  return p === 0 ? x - sides[0] * w : p === 1 ? sides[1] * w - x : p === 2 ? y - sides[2] * w
    : p === 3 ? sides[3] * w - y : p === 4 ? w - z : z;
}

/** Whether the triangle in `tri` has a point inside the volume. */
function triangleTouches(): boolean {
  let all = 63;
  for (let i = 0; i < 3; i++) {
    let out = 0;
    for (let p = 0; p < 6; p++) if (face(tri, i, p) < 0) out |= 1 << p;
    if (out === 0) return true;
    all &= out;
  }
  if (all !== 0) return false;
  let n = 3;
  for (let k = 0; k < 12; k++) polyA[k] = tri[k];
  for (let p = 0; p < 6 && n > 0; p++) {
    let m = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, a = face(polyA, i, p), b = face(polyA, j, p);
      if (a >= 0) {
        for (let k = 0; k < 4; k++) polyB[m * 4 + k] = polyA[i * 4 + k];
        m++;
      }
      if ((a >= 0) !== (b >= 0)) {
        const t = a / (a - b);
        for (let k = 0; k < 4; k++) polyB[m * 4 + k] = polyA[i * 4 + k] + t * (polyA[j * 4 + k] - polyA[i * 4 + k]);
        m++;
      }
    }
    n = m;
    const swap = polyA; polyA = polyB; polyB = swap;
  }
  return n > 0;
}

function clipVertex(out: Float64Array, o: number, x: number, y: number, z: number): void {
  const m = toClip;
  for (let k = 0; k < 4; k++) out[o + k] = m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k];
}

/** out = a × b, column-major. */
function multiply(out: Float64Array, a: ArrayLike<number>, b: ArrayLike<number>): void {
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
}

/** The model matrix of position p, unit quaternion q and per-axis scale s. */
function compose(p: ArrayLike<number>, po: number, q: ArrayLike<number>, qo: number, sx: number, sy: number, sz: number): void {
  const x = q[qo], y = q[qo + 1], z = q[qo + 2], w = q[qo + 3], m = model;
  m[0] = (1 - 2 * (y * y + z * z)) * sx; m[1] = 2 * (x * y + w * z) * sx; m[2] = 2 * (x * z - w * y) * sx; m[3] = 0;
  m[4] = 2 * (x * y - w * z) * sy; m[5] = (1 - 2 * (x * x + z * z)) * sy; m[6] = 2 * (y * z + w * x) * sy; m[7] = 0;
  m[8] = 2 * (x * z + w * y) * sz; m[9] = 2 * (y * z - w * x) * sz; m[10] = (1 - 2 * (x * x + y * y)) * sz; m[11] = 0;
  m[12] = p[po]; m[13] = p[po + 1]; m[14] = p[po + 2]; m[15] = 1;
}

/** Whether the local box in `box` under `model` touches the volume of `camera`. */
function boxTouches(camera: Camera): boolean {
  multiply(toClip, camera.viewProj, model);
  for (let i = 0; i < 8; i++) clipVertex(corner, i * 4, box[i & 1 ? 3 : 0], box[i & 2 ? 4 : 1], box[i & 4 ? 5 : 2]);
  for (let t = 0; t < BOX_TRIANGLES.length; t += 3) {
    for (let v = 0; v < 3; v++) for (let k = 0; k < 4; k++) tri[v * 4 + k] = corner[BOX_TRIANGLES[t + v] * 4 + k];
    if (triangleTouches()) return true;
  }
  // No face crosses the volume: it is outside, or all of it is inside the box, so any point of it tells.
  const m = model, x = probe[0] - m[12], y = probe[1] - m[13], z = probe[2] - m[14];
  for (let a = 0; a < 3; a++) {
    const cx = m[a * 4], cy = m[a * 4 + 1], cz = m[a * 4 + 2], len = cx * cx + cy * cy + cz * cz;
    if (len === 0) return false;
    const local = (x * cx + y * cy + z * cz) / len;
    if (local < box[a] || local > box[3 + a]) return false;
  }
  return true;
}

type PickMesh = NonNullable<MeshPicker['meshes'][number]>;

/** Whether a triangle of the mesh under `model` (rigid parts posed by their joints) touches the volume. */
function meshTouches(camera: Camera, mesh: PickMesh, joints: Float32Array | null, jointOffset: number): boolean {
  const pos = mesh.positions, idx = mesh.indices, lo = mesh.lo, extent = mesh.extent;
  for (let t = 0; t < mesh.trees.length; t++) {
    const tree = mesh.trees[t];
    if (tree.joint < 0 || joints === null) multiply(toClip, camera.viewProj, model);
    else {
      const o = (jointOffset + tree.joint) * 12, j = jointed;
      // The palette's 3×4 row-major matrix, column-major.
      for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 3; r++) j[c * 4 + r] = joints[o + r * 4 + c];
        j[c * 4 + 3] = c === 3 ? 1 : 0;
      }
      multiply(toClip, model, j);
      for (let k = 0; k < 16; k++) j[k] = toClip[k];
      multiply(toClip, camera.viewProj, j);
    }
    for (let k = 0; k < tree.order.length; k++) {
      const f = tree.order[k] * 3;
      for (let v = 0; v < 3; v++) {
        const p = idx[f + v] * 3;
        // As the picker decodes its copy (mesh-picking.ts).
        clipVertex(tri, v * 4, lo[0] + (pos[p] / 65535) * extent[0], lo[1] + (pos[p + 1] / 65535) * extent[1], lo[2] + (pos[p + 2] / 65535) * extent[2]);
      }
      if (triangleTouches()) return true;
    }
  }
  return false;
}

function meshBox(internal: Scene['internal'], mesh: number): void {
  const boxes = internal.arena.aabbs;
  for (let k = 0; k < 6; k++) box[k] = boxes[mesh * 6 + k];
}

/** The block holding `slot` among its drawn instances, or null. */
function blockOf(blocks: readonly Many[], slot: number): Many | null {
  let lo = 0, hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid]._first <= slot) lo = mid + 1; else hi = mid;
  }
  if (lo === 0) return null;
  const block = blocks[lo - 1];
  return block.alive && slot - block._first < block.count ? block : null;
}

/** Adds the groups above `object` (through its parents, to the node it or an ancestor is linked by). */
function addGroups(object: Instance, seen: Set<SceneNode>, out: SceneNode[]): void {
  let o: Instance | null = object;
  while (o !== null && o._linked === null) o = o.parent;
  for (let n: SceneNode | null = o?._linked ?? null; n !== null; n = n.parent) {
    if (n.object !== null || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
}

/**
 * Fills `out` (cleared first) with what the rectangle touches: live, visible instances and statics whose visibility bits
 * the mask admits. Returns it.
 *
 * @param scene A scene of engine.createScene.
 * @param query The view and the rectangle.
 * @param out The result to fill; a new one without it.
 * @returns `out`.
 * @throws EngineError for a destroyed scene or a bad query.
 * @example
 * const picked = selectRect(scene, { camera, canvas, rect: { x: 100, y: 80, width: 240, height: 160 } });
 * for (const object of picked.objects) gizmo.attach(object);
 */
export function selectRect(scene: object, query: RectQuery, out: RectSelection = createRectSelection()): RectSelection {
  const host = manyHosts.get(scene) ?? fail('selectRect: expected a scene of createScene');
  if ((scene as Scene).destroyed) fail('selectRect: the scene is destroyed');
  const { camera, canvas, rect } = query;
  checkView(camera, canvas, 'selectRect');
  if (!rect || !Number.isFinite(rect.x + rect.y + rect.width + rect.height)) fail('selectRect: rect needs finite x, y, width and height');
  const precision = query.precision ?? 'geometry';
  if (precision !== 'geometry' && precision !== 'bounds') fail("selectRect: precision is 'geometry' or 'bounds'");
  const mask = (query.mask ?? ALL_VISIBILITY) >>> 0;
  out.objects.length = 0; out.members.length = 0; out.statics.length = 0; out.groups.length = 0;
  if (!readView(view, camera, canvas, query.view)) return out;
  let x0 = Math.min(rect.x, rect.x + rect.width), x1 = Math.max(rect.x, rect.x + rect.width);
  let y0 = Math.min(rect.y, rect.y + rect.height), y1 = Math.max(rect.y, rect.y + rect.height);
  x0 = Math.max(x0, view[0]); x1 = Math.min(x1, view[0] + view[2]);
  y0 = Math.max(y0, view[1]); y1 = Math.min(y1, view[1] + view[3]);
  if (x0 > x1 || y0 > y1) return out;
  // A click, or a line: opposite faces of the volume would coincide, and rounding in the cuts then drops the sliver.
  if (x1 - x0 < MIN_EXTENT) { x0 -= MIN_EXTENT / 2; x1 += MIN_EXTENT / 2; }
  if (y1 - y0 < MIN_EXTENT) { y0 -= MIN_EXTENT / 2; y1 += MIN_EXTENT / 2; }
  sides[0] = ((x0 - view[0]) / view[2]) * 2 - 1;
  sides[1] = ((x1 - view[0]) / view[2]) * 2 - 1;
  sides[2] = 1 - ((y1 - view[1]) / view[3]) * 2;
  sides[3] = 1 - ((y0 - view[1]) / view[3]) * 2;
  const inv = camera.invViewProj, nx = (sides[0] + sides[1]) / 2, ny = (sides[2] + sides[3]) / 2;
  const w = inv[3] * nx + inv[7] * ny + inv[11] + inv[15];
  for (let k = 0; k < 3; k++) probe[k] = (inv[k] * nx + inv[4 + k] * ny + inv[8 + k] + inv[12 + k]) / w;

  const internal = (scene as Scene).internal;
  const [picker, blocks, objects] = host.parts();
  const geometry = precision === 'geometry';
  const groups = new Set<SceneNode>();

  if (picker !== null) {
    // Ten numbers a static (mesh-picking.ts): position, quaternion, per-axis scale.
    const p = picker.staticPlace;
    for (let i = 0; i < picker.staticCount; i++) {
      if (((picker.staticVisibility[i] & mask) >>> 0) === 0) continue;
      const b = i * 10, mesh = picker.staticMesh[i];
      compose(p, b, p, b + 3, p[b + 7], p[b + 8], p[b + 9]);
      meshBox(internal, mesh);
      if (!boxTouches(camera)) continue;
      // A posed mesh holds the pose of the last pick, of whichever instance: its box at rest stands for it.
      if (geometry && picker.meshes[mesh]!.posed === null && !meshTouches(camera, picker.meshes[mesh]!, null, 0)) continue;
      out.statics.push(picker.staticIndex[i]);
    }
  }

  const dyn = internal.dynamic, tr = dyn.transforms, st = dyn.st, bits = dyn.visibility;
  const chosen = new Set<Instance>();
  for (let slot = 1; slot < dyn.count; slot++) {
    const handle = dyn.handles[slot];
    // A static the renderer draws as a slot was tested above, as in pickMeshes.
    if (handle === 0 || dyn.visible[slot] === 0 || dyn.staticSlot[slot]) continue;
    if (((mask & (bits === null ? DEFAULT_VISIBILITY : bits[slot])) >>> 0) === 0) continue;
    const block = blockOf(blocks, slot);
    const object = block === null && objects !== null ? objectAt(objects, handle) : null;
    if (block === null && (object === null || chosen.has(object))) continue;
    const s = tr[slot * 8 + 3];
    if (st !== null && st.capable[slot] !== 0) {
      compose(tr, slot * 8, tr, slot * 8 + 4, s * st.ratios[slot * 4], s * st.ratios[slot * 4 + 1], s * st.ratios[slot * 4 + 2]);
    } else compose(tr, slot * 8, tr, slot * 8 + 4, s, s, s);
    const mesh = dyn.mesh[slot];
    let pm = geometry && picker !== null ? picker.meshes[mesh] ?? null : null;
    if (pm !== null && pm.posed !== null) pm = null;
    const offset = pm === null ? 0 : dyn.recordsU32[dyn.firstItem[slot] * INSTANCE_FLOATS + I_JOINT_OFFSET];
    // The box first. A posed rigid part may leave the mesh's box, so it goes to the triangles directly.
    const rigid = pm !== null && pm.trees.some((t) => t.joint >= 0);
    if (!rigid) {
      meshBox(internal, mesh);
      if (!boxTouches(camera)) continue;
    }
    if (pm !== null && !meshTouches(camera, pm, internal.joints, offset)) continue;
    if (block !== null) out.members.push({ block, index: slot - block._first });
    else {
      chosen.add(object!);
      out.objects.push(object!);
      addGroups(object!, groups, out.groups);
    }
  }
  return out;
}
