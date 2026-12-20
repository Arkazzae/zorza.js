// Picking without a physics engine: a world-space ray from a pointer and a
// camera, tests against shapes held in typed arrays, and hover / drag state
// machines for board and puzzle games.
//
// Rays are Float32Array(6) [origin, direction] as in core/math/ray.ts; the
// origin lies on the near plane and the direction is unit length, so hit
// distances are metres from the near plane along the view ray.

import { EngineError } from '../core/assert.ts';
import * as ray from '../core/math/ray.ts';
import type { Camera } from '../scene-contract/camera.ts';
import {
  CONTROL_PRESSED, MASK_ALL_POINTERS, MASK_MOUSE, MASK_PEN, MASK_TOUCH, OWNER_DRAG, POINTER_MOUSE, POINTER_PEN, keyOf, mouseButtonOf, pointerMaskOf,
  type KeyName, type MouseButtonName, type PointerTypeName,
} from './codes.ts';
import type { Input } from './input.ts';

export const SHAPE_SPHERE = 1;
export const SHAPE_BOX = 2;
export const SHAPE_OBB = 3;
export const SHAPE_PLANE = 4;
/** Floats per shape in a PickList: sphere cx cy cz r; box min xyz max xyz; obb centre xyz half xyz quat xyzw; plane nx ny nz d. */
export const SHAPE_STRIDE = 10;

/** The kind of shape a hit found ('' for none). */
export type PickShapeName = '' | 'sphere' | 'box' | 'obb' | 'plane';
const SHAPE_NAMES: readonly PickShapeName[] = ['', 'sphere', 'box', 'obb', 'plane'];

export interface Hit {
  /** Index in the array or list, or −1. */
  index: number;
  /** Caller id of the shape (PickList), or the index. */
  id: number;
  kind: PickShapeName;
  /** Distance along the ray (Infinity when nothing was hit). */
  t: number;
  readonly point: Float32Array;
  readonly normal: Float32Array;
}

export function createHit(): Hit {
  return { index: -1, id: -1, kind: '', t: Infinity, point: new Float32Array(3), normal: new Float32Array(3) };
}

export function resetHit(h: Hit): Hit {
  h.index = -1; h.id = -1; h.kind = ''; h.t = Infinity;
  return h;
}

// The tests below read their inputs from arrays and write results into scratch
// arrays rather than taking or returning numbers: V8 boxes a double passed to or
// returned from a function it does not inline, which would allocate per shape per frame.
const res = new Float64Array(1);          // t of the last successful test
const nrm = new Float32Array(3);          // its normal
const localRay = new Float64Array(6);     // ray in an oriented box's frame
const localBox = new Float64Array(6);     // that box, as min/max
const ZERO2 = new Float32Array(2);
const downNdcX = new Float32Array(1), downNdcY = new Float32Array(1);

function record(h: Hit, r: ArrayLike<number>, index: number, id: number, kind: number): void {
  const t = res[0];
  h.t = t; h.index = index; h.id = id; h.kind = SHAPE_NAMES[kind];
  h.point[0] = r[0] + r[3] * t; h.point[1] = r[1] + r[4] * t; h.point[2] = r[2] + r[5] * t;
  h.normal[0] = nrm[0]; h.normal[1] = nrm[1]; h.normal[2] = nrm[2];
}

/** Ray r through NDC (xs[i], ys[i]): ray.fromNdc reading its coordinates from arrays. */
function ndcRay(out: Float32Array, m: ArrayLike<number>, xs: ArrayLike<number>, ys: ArrayLike<number>, i: number): void {
  const x = xs[i], y = ys[i];
  let w = m[3] * x + m[7] * y + m[11] + m[15];
  const nx = (m[0] * x + m[4] * y + m[8] + m[12]) / w;
  const ny = (m[1] * x + m[5] * y + m[9] + m[13]) / w;
  const nz = (m[2] * x + m[6] * y + m[10] + m[14]) / w;
  w = m[3] * x + m[7] * y + m[11] * 0.5 + m[15];
  const dx = (m[0] * x + m[4] * y + m[8] * 0.5 + m[12]) / w - nx;
  const dy = (m[1] * x + m[5] * y + m[9] * 0.5 + m[13]) / w - ny;
  const dz = (m[2] * x + m[6] * y + m[10] * 0.5 + m[14]) / w - nz;
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  out[0] = nx; out[1] = ny; out[2] = nz; out[3] = dx / l; out[4] = dy / l; out[5] = dz / l;
}

/** Sphere (cx, cy, cz, r) at d[o]: nearest t ≥ 0 into res[0] and the normal into nrm. */
function sphereAt(r: ArrayLike<number>, d: ArrayLike<number>, o: number): boolean {
  const cx = d[o], cy = d[o + 1], cz = d[o + 2], rad = d[o + 3];
  const ox = r[0] - cx, oy = r[1] - cy, oz = r[2] - cz, dx = r[3], dy = r[4], dz = r[5];
  const a = dx * dx + dy * dy + dz * dz, b = ox * dx + oy * dy + oz * dz, c = ox * ox + oy * oy + oz * oz - rad * rad;
  const disc = b * b - a * c;
  if (disc < 0 || a === 0) return false;
  const sq = Math.sqrt(disc);
  let t = (-b - sq) / a;
  if (t < 0) t = (-b + sq) / a;
  if (t < 0) return false;
  res[0] = t;
  const inv = 1 / rad;
  nrm[0] = (r[0] + dx * t - cx) * inv; nrm[1] = (r[1] + dy * t - cy) * inv; nrm[2] = (r[2] + dz * t - cz) * inv;
  return true;
}

/** Slab test of ray rr against the box min = b[o..o+2], max = b[o+3..o+5]; entry t into res[0], entry face into nrm (t = 0 inside). */
function slabAt(rr: ArrayLike<number>, b: ArrayLike<number>, o: number): boolean {
  let tmin = 0, tmax = Infinity, axis = -1, sign = 0;
  for (let k = 0; k < 3; k++) {
    const ok = rr[k], dk = rr[3 + k], lo = b[o + k], hi = b[o + 3 + k];
    if (dk === 0) { if (ok < lo || ok > hi) return false; continue; }
    const inv = 1 / dk;
    let t0 = (lo - ok) * inv, t1 = (hi - ok) * inv, sg = -1;
    if (t0 > t1) { const t = t0; t0 = t1; t1 = t; sg = 1; }
    if (t0 > tmin) { tmin = t0; axis = k; sign = sg; }
    if (t1 < tmax) tmax = t1;
    if (tmin > tmax) return false;
  }
  res[0] = tmin;
  nrm[0] = 0; nrm[1] = 0; nrm[2] = 0;
  if (axis < 0) { // origin inside: face the ray
    const dx = rr[3], dy = rr[4], dz = rr[5];
    const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    nrm[0] = -dx / l; nrm[1] = -dy / l; nrm[2] = -dz / l;
  } else nrm[axis] = sign;
  return true;
}

/** Oriented box (centre, half extents, unit quaternion) at d[o]. */
function obbAt(r: ArrayLike<number>, d: ArrayLike<number>, o: number): boolean {
  const cx = d[o], cy = d[o + 1], cz = d[o + 2];
  const qx = -d[o + 6], qy = -d[o + 7], qz = -d[o + 8], qw = d[o + 9];
  // Origin and direction into the box frame (rotation by the conjugate).
  let vx = r[0] - cx, vy = r[1] - cy, vz = r[2] - cz;
  let tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  localRay[0] = vx + qw * tx + (qy * tz - qz * ty);
  localRay[1] = vy + qw * ty + (qz * tx - qx * tz);
  localRay[2] = vz + qw * tz + (qx * ty - qy * tx);
  vx = r[3]; vy = r[4]; vz = r[5];
  tx = 2 * (qy * vz - qz * vy); ty = 2 * (qz * vx - qx * vz); tz = 2 * (qx * vy - qy * vx);
  localRay[3] = vx + qw * tx + (qy * tz - qz * ty);
  localRay[4] = vy + qw * ty + (qz * tx - qx * tz);
  localRay[5] = vz + qw * tz + (qx * ty - qy * tx);
  localBox[0] = -d[o + 3]; localBox[1] = -d[o + 4]; localBox[2] = -d[o + 5];
  localBox[3] = d[o + 3]; localBox[4] = d[o + 4]; localBox[5] = d[o + 5];
  if (!slabAt(localRay, localBox, 0)) return false;
  // Normal back to world space (rotation by q).
  const px = -qx, py = -qy, pz = -qz;
  vx = nrm[0]; vy = nrm[1]; vz = nrm[2];
  tx = 2 * (py * vz - pz * vy); ty = 2 * (pz * vx - px * vz); tz = 2 * (px * vy - py * vx);
  nrm[0] = vx + qw * tx + (py * tz - pz * ty);
  nrm[1] = vy + qw * ty + (pz * tx - px * tz);
  nrm[2] = vz + qw * tz + (px * ty - py * tx);
  return true;
}

/** Plane n·p + d = 0 at d[o] (both sides): t ≥ 0 into res[0], the normal facing the ray into nrm. */
function planeAt(r: ArrayLike<number>, d: ArrayLike<number>, o: number): boolean {
  const nx = d[o], ny = d[o + 1], nz = d[o + 2];
  const denom = nx * r[3] + ny * r[4] + nz * r[5];
  if (denom === 0) return false;
  const t = -(nx * r[0] + ny * r[1] + nz * r[2] + d[o + 3]) / denom;
  if (t < 0) return false;
  res[0] = t;
  const sg = denom < 0 ? 1 : -1;
  nrm[0] = nx * sg; nrm[1] = ny * sg; nrm[2] = nz * sg;
  return true;
}

// ---------------------------------------------------------------- rays

export const rayFromNdc = ray.fromNdc;

/** Ray through CSS pixel (x, y) of an element of size width × height (y down). */
export function rayFromCss(out: Float32Array, x: number, y: number, width: number, height: number, invViewProj: ArrayLike<number>): Float32Array {
  const nx = width > 0 ? (x / width) * 2 - 1 : 0;
  const ny = height > 0 ? 1 - (y / height) * 2 : 0;
  return ray.fromNdc(out, invViewProj, nx, ny);
}

const planeRay = ray.create();

/**
 * Point on the world plane nx*x + ny*y + nz*z + d = 0 under a canvas-local CSS pixel.
 * Uses the camera's current inverse view-projection. A miss leaves out unchanged.
 */
export function screenToPlane(
  camera: Camera, canvas: { readonly clientWidth: number; readonly clientHeight: number },
  x: number, y: number, plane: ArrayLike<number>, out?: Float32Array,
): Float32Array | null {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!(width > 0 && height > 0) || !Number.isFinite(width + height) || (out && out.length < 3)) return null;
  const r = rayFromCss(planeRay, x, y, width, height, camera.invViewProj);
  if (!planeAt(r, plane, 0)) return null;
  const t = res[0];
  const px = Math.fround(r[0] + t * r[3]), py = Math.fround(r[1] + t * r[4]), pz = Math.fround(r[2] + t * r[5]);
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return null;
  out ??= new Float32Array(3);
  out[0] = px; out[1] = py; out[2] = pz;
  return out;
}

/** Ray through pointer slot `slot`. Returns false (out untouched) when the slot is empty. */
export function rayFromPointer(out: Float32Array, input: Input, slot: number, invViewProj: ArrayLike<number>): boolean {
  const p = input.pointers;
  if (slot < 0 || slot >= p.capacity || !p.used[slot]) return false;
  ndcRay(out, invViewProj, p.ndcX, p.ndcY, slot);
  return true;
}

/** Same, with the camera's inverse view-projection (camera.ts keeps it current in updateCamera). */
export function rayFromCamera(out: Float32Array, input: Input, slot: number, camera: Camera): boolean {
  return rayFromPointer(out, input, slot, camera.invViewProj);
}

// ---------------------------------------------------------------- shape arrays

/** Spheres (cx, cy, cz, r) at `stride` floats each. Updates `hit` when a sphere is nearer; returns its index or −1. */
export function raycastSpheres(r: ArrayLike<number>, data: ArrayLike<number>, count: number, hit: Hit, stride = 4): number {
  let best = -1;
  for (let i = 0; i < count; i++) {
    if (!sphereAt(r, data, i * stride) || res[0] >= hit.t) continue;
    record(hit, r, i, i, SHAPE_SPHERE);
    best = i;
  }
  return best;
}

/** Axis-aligned boxes (min xyz, max xyz) at `stride` floats each. */
export function raycastBoxes(r: ArrayLike<number>, data: ArrayLike<number>, count: number, hit: Hit, stride = 6): number {
  let best = -1;
  for (let i = 0; i < count; i++) {
    if (!slabAt(r, data, i * stride) || res[0] >= hit.t) continue;
    record(hit, r, i, i, SHAPE_BOX);
    best = i;
  }
  return best;
}

/** Oriented boxes (centre xyz, half extents xyz, unit quaternion xyzw) at `stride` floats each. */
export function raycastObbs(r: ArrayLike<number>, data: ArrayLike<number>, count: number, hit: Hit, stride = 10): number {
  let best = -1;
  for (let i = 0; i < count; i++) {
    if (!obbAt(r, data, i * stride) || res[0] >= hit.t) continue;
    record(hit, r, i, i, SHAPE_OBB);
    best = i;
  }
  return best;
}

/** Planes n·p + d = 0 (unit n) at `stride` floats each; both sides hit, the normal faces the ray. */
export function raycastPlanes(r: ArrayLike<number>, data: ArrayLike<number>, count: number, hit: Hit, stride = 4): number {
  let best = -1;
  for (let i = 0; i < count; i++) {
    if (!planeAt(r, data, i * stride) || res[0] >= hit.t) continue;
    record(hit, r, i, i, SHAPE_PLANE);
    best = i;
  }
  return best;
}

// ---------------------------------------------------------------- pick lists

export interface PickList {
  readonly capacity: number;
  count: number;
  readonly kind: Uint8Array;
  readonly data: Float32Array;
  readonly id: Int32Array;
  /** Layer bits tested against the mask passed to pick(). */
  readonly mask: Uint32Array;
  /** 0 = skipped by pick(). */
  readonly enabled: Uint8Array;
}

export function createPickList(capacity: number): PickList {
  return {
    capacity, count: 0, kind: new Uint8Array(capacity), data: new Float32Array(capacity * SHAPE_STRIDE),
    id: new Int32Array(capacity), mask: new Uint32Array(capacity), enabled: new Uint8Array(capacity),
  };
}

function addShape(l: PickList, kind: number, id: number, mask: number): number {
  if (l.count >= l.capacity) throw new EngineError('pick list is full');
  const i = l.count++;
  l.kind[i] = kind; l.id[i] = id; l.mask[i] = mask >>> 0; l.enabled[i] = 1;
  return i;
}

export function addSphere(l: PickList, id: number, cx: number, cy: number, cz: number, radius: number, mask = 1): number {
  const i = addShape(l, SHAPE_SPHERE, id, mask);
  setSphere(l, i, cx, cy, cz, radius);
  return i;
}
export function setSphere(l: PickList, i: number, cx: number, cy: number, cz: number, radius: number): void {
  const o = i * SHAPE_STRIDE, d = l.data;
  d[o] = cx; d[o + 1] = cy; d[o + 2] = cz; d[o + 3] = radius;
}
export function addBox(l: PickList, id: number, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, mask = 1): number {
  const i = addShape(l, SHAPE_BOX, id, mask);
  setBox(l, i, minX, minY, minZ, maxX, maxY, maxZ);
  return i;
}
export function setBox(l: PickList, i: number, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): void {
  const o = i * SHAPE_STRIDE, d = l.data;
  d[o] = minX; d[o + 1] = minY; d[o + 2] = minZ; d[o + 3] = maxX; d[o + 4] = maxY; d[o + 5] = maxZ;
}
export function addObb(l: PickList, id: number, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number,
  qx = 0, qy = 0, qz = 0, qw = 1, mask = 1): number {
  const i = addShape(l, SHAPE_OBB, id, mask);
  setObb(l, i, cx, cy, cz, hx, hy, hz, qx, qy, qz, qw);
  return i;
}
export function setObb(l: PickList, i: number, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number,
  qx: number, qy: number, qz: number, qw: number): void {
  const o = i * SHAPE_STRIDE, d = l.data;
  d[o] = cx; d[o + 1] = cy; d[o + 2] = cz; d[o + 3] = hx; d[o + 4] = hy; d[o + 5] = hz;
  d[o + 6] = qx; d[o + 7] = qy; d[o + 8] = qz; d[o + 9] = qw;
}
export function addPlane(l: PickList, id: number, nx: number, ny: number, nz: number, d: number, mask = 1): number {
  const i = addShape(l, SHAPE_PLANE, id, mask);
  const o = i * SHAPE_STRIDE;
  l.data[o] = nx; l.data[o + 1] = ny; l.data[o + 2] = nz; l.data[o + 3] = d;
  return i;
}

/** Nearest enabled shape whose mask intersects `mask`. Resets and fills `hit`; returns the shape index or −1. */
export function pick(l: PickList, r: ArrayLike<number>, hit: Hit, mask = 0xffffffff): number {
  resetHit(hit);
  const d = l.data;
  for (let i = 0; i < l.count; i++) {
    if (!l.enabled[i] || (l.mask[i] & mask) === 0) continue;
    const o = i * SHAPE_STRIDE, kind = l.kind[i];
    const ok = kind === SHAPE_SPHERE ? sphereAt(r, d, o) : kind === SHAPE_BOX ? slabAt(r, d, o) : kind === SHAPE_OBB ? obbAt(r, d, o) : kind === SHAPE_PLANE ? planeAt(r, d, o) : false;
    if (ok && res[0] < hit.t) record(hit, r, i, l.id[i], kind);
  }
  return hit.index;
}

// ---------------------------------------------------------------- hover

export interface Hover {
  /** Id under the pointer (−1 = none), and last frame's. */
  id: number;
  prevId: number;
  index: number;
  /** The hovered id changed this frame; entered / left are the ids involved (−1 = none). */
  changed: boolean;
  entered: number;
  left: number;
  readonly hit: Hit;
  readonly ray: Float32Array;
  /** Tests the pointer against the list. Call once per frame after input.beginFrame(). */
  update(invViewProj: ArrayLike<number>, mask?: number): void;
}

/** Hover follows the mouse; without one, a touch or pen in contact. */
export function createHover(input: Input, list: PickList): Hover {
  const p = input.pointers;
  const h: Hover = {
    id: -1, prevId: -1, index: -1, changed: false, entered: -1, left: -1, hit: createHit(), ray: ray.create(),
    update(ivp, mask = 0xffffffff) {
      let s = -1;
      if (p.mouse >= 0 && p.inside[p.mouse] && !input.pointerBlocked) s = p.mouse;
      else if (!input.pointerBlocked) for (let k = 0; k < p.capacity; k++) if (p.used[k] && p.contact[k] && !p.ended[k]) { s = k; break; }
      h.prevId = h.id;
      if (s >= 0) {
        ndcRay(h.ray, ivp, p.ndcX, p.ndcY, s);
        h.index = pick(list, h.ray, h.hit, mask);
        h.id = h.index >= 0 ? h.hit.id : -1;
      } else { h.index = -1; h.id = -1; resetHit(h.hit); }
      h.changed = h.id !== h.prevId;
      h.entered = h.changed ? h.id : -1;
      h.left = h.changed ? h.prevId : -1;
    },
  };
  return h;
}

// ---------------------------------------------------------------- drag

export interface DragOptions {
  /** CSS px of movement before a press becomes a drag (default 4). */
  threshold?: number;
  /** Mouse button that drags (default left). Touch and pen use contact. */
  button?: MouseButtonName;
  pointerTypes?: readonly PointerTypeName[];
  /** Plane the object moves on: horizontal through the grab point (default), facing the camera, or the hit surface's plane. */
  plane?: 'horizontal' | 'camera' | 'surface';
  /** Key that cancels a drag (default Escape; null = none). */
  cancelKey?: KeyName | null;
}

export type DragState = 'idle' | 'pressed' | 'dragging';

export interface Drag {
  state: DragState;
  // Edges, true for one frame.
  /** Pressed and released on a shape without dragging. */
  clicked: boolean;
  started: boolean;
  moved: boolean;
  dropped: boolean;
  /** Cancelled (cancel key, pointer cancel, focus loss, cancel()); `position` is back at `grab`. */
  cancelled: boolean;
  /** Picked shape: caller id and list index, −1 when idle. */
  id: number;
  index: number;
  /** Pointer slot holding the drag, −1 when idle. */
  slot: number;
  readonly hit: Hit;
  readonly grab: Float32Array;
  readonly position: Float32Array;
  readonly delta: Float32Array;
  /** position − grab: add it to the object's position at grab time. */
  readonly offset: Float32Array;
  readonly plane: Float32Array;
  readonly ray: Float32Array;
  /** Call once per frame after input.beginFrame(), with the camera the user is looking through. */
  update(invViewProj: ArrayLike<number>, mask?: number): void;
  /** Overrides the drag plane (n·p + d = 0) while pressed or dragging. */
  setPlane(nx: number, ny: number, nz: number, d: number): void;
  cancel(): void;
}

export function createDrag(input: Input, list: PickList, o: DragOptions = {}): Drag {
  const p = input.pointers;
  const threshold = o.threshold ?? 4, button = mouseButtonOf(o.button ?? 'left'), types = o.pointerTypes ? pointerMaskOf(o.pointerTypes) : MASK_ALL_POINTERS;
  const planeMode = o.plane ?? 'horizontal';
  const cancelKey = o.cancelKey === null ? -1 : keyOf(o.cancelKey ?? 'Escape');
  let pid = 0, cancelRequested = false;
  const fwd = ray.create();
  const typeBit = (t: number): number => t === POINTER_MOUSE ? MASK_MOUSE : t === POINTER_PEN ? MASK_PEN : MASK_TOUCH;
  const pressedOn = (s: number): boolean => p.type[s] === POINTER_MOUSE ? ((p.pressed[s] >> button) & 1) === 1 : p.began[s] === 1;
  const liftedOn = (s: number): boolean => p.type[s] === POINTER_MOUSE ? ((p.buttons[s] >> button) & 1) === 0 : p.contact[s] === 0;

  function end(): void {
    if (d.slot >= 0 && p.owner[d.slot] === OWNER_DRAG && p.id[d.slot] === pid) p.owner[d.slot] = 0;
    d.state = 'idle'; d.slot = -1;
  }
  function doCancel(): void {
    if (d.state === 'dragging') {
      d.cancelled = true;
      d.delta[0] = d.grab[0] - d.position[0]; d.delta[1] = d.grab[1] - d.position[1]; d.delta[2] = d.grab[2] - d.position[2];
      d.position.set(d.grab);
      d.offset.fill(0);
    }
    end();
  }

  const d: Drag = {
    state: 'idle', clicked: false, started: false, moved: false, dropped: false, cancelled: false,
    id: -1, index: -1, slot: -1, hit: createHit(),
    grab: new Float32Array(3), position: new Float32Array(3), delta: new Float32Array(3), offset: new Float32Array(3),
    plane: new Float32Array(4), ray: ray.create(),
    setPlane(nx, ny, nz, dd) { d.plane[0] = nx; d.plane[1] = ny; d.plane[2] = nz; d.plane[3] = dd; },
    cancel() { cancelRequested = true; },
    update(ivp, mask = 0xffffffff) {
      d.clicked = false; d.started = false; d.moved = false; d.dropped = false; d.cancelled = false;
      d.delta[0] = 0; d.delta[1] = 0; d.delta[2] = 0;
      if (d.state === 'idle') {
        cancelRequested = false;
        if (input.pointerBlocked) return;
        for (let s = 0; s < p.capacity; s++) {
          if (!p.used[s] || p.owner[s] !== 0 || !(types & typeBit(p.type[s])) || !pressedOn(s)) continue;
          // Pick where the press happened: the pointer may have moved on within this frame.
          if (p.began[s] && p.areaWidth > 0 && p.areaHeight > 0) {
            downNdcX[0] = (p.downX[s] / p.areaWidth) * 2 - 1;
            downNdcY[0] = 1 - (p.downY[s] / p.areaHeight) * 2;
            ndcRay(d.ray, ivp, downNdcX, downNdcY, 0);
          } else ndcRay(d.ray, ivp, p.ndcX, p.ndcY, s);
          if (pick(list, d.ray, d.hit, mask) < 0) continue;
          d.state = 'pressed'; d.slot = s; pid = p.id[s];
          d.id = d.hit.id; d.index = d.hit.index;
          p.owner[s] = OWNER_DRAG;
          d.grab.set(d.hit.point); d.position.set(d.hit.point); d.offset.fill(0);
          const g = d.grab;
          if (planeMode === 'surface') {
            const n = d.hit.normal;
            d.setPlane(n[0], n[1], n[2], -(n[0] * g[0] + n[1] * g[1] + n[2] * g[2]));
          } else if (planeMode === 'camera') {
            ndcRay(fwd, ivp, ZERO2, ZERO2, 0);
            d.setPlane(-fwd[3], -fwd[4], -fwd[5], fwd[3] * g[0] + fwd[4] * g[1] + fwd[5] * g[2]);
          } else d.setPlane(0, 1, 0, -g[1]);
          break;
        }
        if (d.state === 'idle') return;
        // A press and release inside one frame is a click.
        if (liftedOn(d.slot)) { d.clicked = true; end(); }
        return;
      }
      const s = d.slot;
      const gone = !p.used[s] || p.id[s] !== pid || p.owner[s] !== OWNER_DRAG;
      if (gone || cancelRequested || p.cancelled[s] || input.pointerBlocked || (cancelKey >= 0 && (input.controlEdges[cancelKey] & CONTROL_PRESSED) !== 0)) {
        cancelRequested = false;
        doCancel();
        return;
      }
      if (d.state === 'pressed') {
        const dx = p.x[s] - p.downX[s], dy = p.y[s] - p.downY[s];
        if (dx * dx + dy * dy > threshold * threshold) { d.state = 'dragging'; d.started = true; }
      }
      if (d.state === 'dragging') {
        ndcRay(d.ray, ivp, p.ndcX, p.ndcY, s);
        if (planeAt(d.ray, d.plane, 0)) {
          const t = res[0];
          const nx = d.ray[0] + d.ray[3] * t, ny = d.ray[1] + d.ray[4] * t, nz = d.ray[2] + d.ray[5] * t;
          d.delta[0] = nx - d.position[0]; d.delta[1] = ny - d.position[1]; d.delta[2] = nz - d.position[2];
          d.position[0] = nx; d.position[1] = ny; d.position[2] = nz;
          d.offset[0] = nx - d.grab[0]; d.offset[1] = ny - d.grab[1]; d.offset[2] = nz - d.grab[2];
          d.moved = d.delta[0] !== 0 || d.delta[1] !== 0 || d.delta[2] !== 0;
        }
      }
      if (liftedOn(s)) {
        if (d.state === 'pressed') d.clicked = true; else d.dropped = true;
        end();
      }
    },
  };
  return d;
}
