// Attachments (ARCHITECTURE §15): one flat table instead of a scene graph.
// A row binds a child instance's transform slot to a parent (another slot, or
// a joint of an animated instance drawn by a slot) with a local offset:
// position, rotation and uniform scale in the parent's space.
//
// Rows are kept parents-first: `order` is split into one segment per depth
// (a row whose parent is not attached has depth 0), so one forward pass
// resolves whole chains, and moving a row between segments costs one move per
// deeper segment (MAX_ATTACH_DEPTH of them). The resolver runs once per frame
// after the game's update (animation, physics) and before uploads. It writes
// child transforms into the scene's transform array, the one games write, and
// marks them moved; a row is recomputed only when its parent moved this frame
// (its slot was marked, it lies in the bulk-moved range, or the animated
// instance's pose changed) or its offset changed. A frame in which none of
// that happened costs a few comparisons: moves of parent slots are counted
// where they are marked (DynamicSet.parentMoves), and pose changes by each
// animation world's version counter.
//
// Each row also keeps its child's world transform in double precision, and
// rows whose parent is itself attached compose from that, so a chain rounds
// to float once, at the end, not once per level.
//
// When an instance is removed (at the flush point), each row it parents
// follows its policy: the child is removed too (default) or detached where it
// is; the instance's own row goes away with it. Removal is O(children).
//
// Per-axis scale (ARCHITECTURE §15). A child of a stretch-capable parent (an
// instance of a mesh SceneOptions.stretch lists) must be stretch-capable itself
// (attach fails, naming both): its world can be stretched.
// Such a row (kind 1) has offset factors per axis (the offset's 9th to 11th
// numbers) and keeps its child's world ratios beside `world`; a table with such
// rows resolves with resolveStretched, every other table with the loop it always
// had. The rule (stretchCompose): the child's position is exact, the offset point
// through the parent's per-axis scale; its rotation is the parent's times the
// offset's, the offset's mirrored through the parent's negative axes; each of its
// axes gets the length the parent's scale gives that axis, signed by the parent's
// sign on the axis of the same index and the offset's factor. Exact whenever the
// true product is a rotation times a per-axis scale (a uniform or mirrored parent
// of any offset, offset rotations by multiples of 90°, a turn about an axis across
// which the parent's ratios are equal); otherwise only the shear is dropped, and
// `sheared` counts those rows. Mirrors propagate: the child is mirrored when
// exactly one of its parent and its offset is.

import { fail } from '../core/assert.ts';
import { readTransformRotation, type InstanceTransform } from './instance-transform.ts';
import { despawnDynamic, liveSlot, markDirty, setSlotRatios, STRETCH_FLOATS, TRANSFORM_FLOATS, type DynamicSet } from '../render/dynamic-draws.ts';

/** Ratios of a parent without a per-axis scale. */
const ONE_RATIOS = new Float64Array([1, 1, 1, 0]);
/** Columns whose normalised dot product is above this are counted as sheared. */
const SHEAR_EPSILON = 1e-9;

/** Rows in a chain: a child at depth MAX_ATTACH_DEPTH − 1 is the deepest allowed. */
export const MAX_ATTACH_DEPTH = 8;
/** When the parent is removed: remove the child too. */
export const POLICY_REMOVE = 0;
/** When the parent is removed: detach the child where it is. */
export const POLICY_DETACH = 1;

/** What a joint parent reads from an animated instance (src/anim's AnimInstance has this shape). */
export interface JointSource {
  /** Model-space 3×4 rows per joint (12 floats), the matrices skinning uses before the inverse bind. */
  readonly model: Float64Array;
  /** Changes whenever `model` changes. */
  readonly version: number;
  /** Changes whenever any instance of the owner changed its pose. */
  readonly owner: { readonly version: number };
  readonly skeleton: { readonly jointCount: number };
}

export interface Attachments {
  capacity: number;
  /** Rows in use. */
  count: number;
  child: Int32Array;
  parent: Int32Array;
  /** Joint of the parent's animated instance, or −1 for a plain slot parent. */
  joint: Int32Array;
  source: (JointSource | null)[];
  policy: Uint8Array;
  depth: Uint8Array;
  /** Local offset per row: px py pz scale | qx qy qz qw (the transform layout). */
  offset: Float64Array;
  /** The child's world transform as last resolved, same layout. */
  world: Float64Array;
  /** Per row: 1 when the child is stretch-capable (its mesh listed in SceneOptions.stretch): resolved by the per-axis rule. */
  kind: Uint8Array;
  /** Rows of kind 1; above 0 the table resolves with resolveStretched. */
  stretchRows: number;
  /** Offset factors per axis, 4 per row (ax ay az 0; 1 1 1 unless the offset gave 11 numbers). */
  offsetAxes: Float64Array;
  /** The child's world ratios as last resolved, 4 per row (1 1 1 0 for a row of kind 0). */
  worldRatios: Float64Array;
  /** Offset changed or row new: resolve on the next frame. */
  dirty: Uint8Array;
  dirtyRows: number;
  /** Joint parents: the source version last resolved. */
  seen: Float64Array;
  /** Rows with the same parent slot: a doubly linked list from firstChild. */
  next: Int32Array;
  prev: Int32Array;
  /** Row ids parents-first; segment d is [d === 0 ? 0 : segEnd[d − 1], segEnd[d]). */
  order: Int32Array;
  pos: Int32Array;
  readonly segEnd: Int32Array;
  freeRows: Int32Array;
  freeCount: number;
  rowsUsed: number;
  // Per slot (grown with the scene's slots).
  slotCapacity: number;
  /** Row whose child is the slot, or −1. */
  rowOf: Int32Array;
  firstChild: Int32Array;
  /** Bounds of the parent slots ever used (for the bulk-moved range check; conservative). */
  parentMin: number;
  parentMax: number;
  /** Distinct animation worlds of joint parents, with the version last seen. */
  owners: { readonly version: number }[];
  ownerSeen: Float64Array;
  /** Scratch: a subtree walk, and the world transforms of a chain (detach). */
  stack: Int32Array;
  readonly chain: Float64Array;
  readonly chainRows: Int32Array;
  /** Scratch: the ratios of a chain's worlds and of its parent (refreshChainStretched), and a joint composed with an offset. */
  readonly chainRatios: Float64Array;
  readonly jointScratch: Float64Array;
  // Last frame.
  /** Rows looked at by the resolver (0 when nothing that parents a row moved). */
  visited: number;
  /** Rows recomputed. */
  resolved: number;
  /** Rows recomputed under a stretched parent whose true transform has shear, which the rule drops. */
  sheared: number;
}

export function createAttachments(capacity = 64): Attachments {
  const n = Math.max(1, capacity);
  return {
    capacity: n, count: 0,
    // A packed array (Array.from, not new Array(n)), so the resolver's loads need no hole checks.
    child: new Int32Array(n), parent: new Int32Array(n), joint: new Int32Array(n), source: Array.from({ length: n }, (): JointSource | null => null),
    policy: new Uint8Array(n), depth: new Uint8Array(n), offset: new Float64Array(n * 8), world: new Float64Array(n * 8),
    kind: new Uint8Array(n), stretchRows: 0, offsetAxes: new Float64Array(n * 4), worldRatios: new Float64Array(n * 4),
    dirty: new Uint8Array(n), dirtyRows: 0, seen: new Float64Array(n), next: new Int32Array(n), prev: new Int32Array(n),
    order: new Int32Array(n), pos: new Int32Array(n), segEnd: new Int32Array(MAX_ATTACH_DEPTH),
    freeRows: new Int32Array(n), freeCount: 0, rowsUsed: 0,
    slotCapacity: 0, rowOf: new Int32Array(0), firstChild: new Int32Array(0), parentMin: 0x7fffffff, parentMax: -1,
    owners: [], ownerSeen: new Float64Array(4), stack: new Int32Array(2 * n),
    // Up to MAX_ATTACH_DEPTH worlds of a chain, then a parent world and a joint translation at 64.
    chain: new Float64Array(8 * MAX_ATTACH_DEPTH + 16), chainRows: new Int32Array(MAX_ATTACH_DEPTH),
    chainRatios: new Float64Array(4 * MAX_ATTACH_DEPTH + 4), jointScratch: new Float64Array(20),
    visited: 0, resolved: 0, sheared: 0,
  };
}

function grow<T extends Int32Array | Uint8Array | Float64Array>(a: T, n: number, fill = 0): T {
  const b = new (a.constructor as new (n: number) => T)(n);
  if (fill !== 0) b.fill(fill);
  b.set(a);
  return b;
}

function growRows(t: Attachments, n: number): void {
  t.capacity = n;
  t.child = grow(t.child, n); t.parent = grow(t.parent, n); t.joint = grow(t.joint, n);
  while (t.source.length < n) t.source.push(null);
  t.policy = grow(t.policy, n); t.depth = grow(t.depth, n);
  t.offset = grow(t.offset, n * 8); t.world = grow(t.world, n * 8);
  t.kind = grow(t.kind, n); t.offsetAxes = grow(t.offsetAxes, n * 4); t.worldRatios = grow(t.worldRatios, n * 4);
  t.dirty = grow(t.dirty, n); t.seen = grow(t.seen, n); t.next = grow(t.next, n); t.prev = grow(t.prev, n);
  t.order = grow(t.order, n); t.pos = grow(t.pos, n); t.freeRows = grow(t.freeRows, n); t.stack = grow(t.stack, 2 * n);
}

/** Sizes the per-slot tables to the scene's slots (load time, or after spawning grew them). */
export function ensureSlots(t: Attachments, slots: number): void {
  if (t.slotCapacity >= slots) return;
  t.rowOf = grow(t.rowOf, slots, -1);
  t.firstChild = grow(t.firstChild, slots, -1);
  t.rowOf.fill(-1, t.slotCapacity);
  t.firstChild.fill(-1, t.slotCapacity);
  t.slotCapacity = slots;
}

// ---- parents-first order ----------------------------------------------------

function insertOrdered(t: Attachments, row: number, d: number): void {
  const order = t.order, pos = t.pos, seg = t.segEnd;
  let hole = t.count;
  // Shift every deeper segment right by one: its first row moves to its end.
  for (let e = MAX_ATTACH_DEPTH - 1; e > d; e--) {
    const start = seg[e - 1];
    if (start < seg[e]) { const r = order[start]; order[hole] = r; pos[r] = hole; }
    hole = start;
    seg[e]++;
  }
  order[hole] = row; pos[row] = hole;
  seg[d]++;
  t.count++;
  t.depth[row] = d;
}

function removeOrdered(t: Attachments, row: number): void {
  const order = t.order, pos = t.pos, seg = t.segEnd, d = t.depth[row];
  // Fill the gap with the segment's last row, then shift every deeper segment left by one.
  let hole = seg[d] - 1;
  const last = order[hole];
  order[pos[row]] = last; pos[last] = pos[row];
  seg[d]--;
  for (let e = d + 1; e < MAX_ATTACH_DEPTH; e++) {
    const end = seg[e];
    if (end - 1 > hole) { const r = order[end - 1]; order[hole] = r; pos[r] = hole; hole = end - 1; }
    seg[e] = end - 1;
  }
  t.count--;
}

/** Levels of rows below `slot` (0: no children), counted along the child lists (stored depths may be stale here). */
function subtreeHeight(t: Attachments, slot: number): number {
  const st = t.stack;
  let n = 0, height = 0;
  // Pairs (row, level) on the stack.
  for (let r = t.firstChild[slot]; r >= 0; r = t.next[r]) { st[n++] = r; st[n++] = 1; }
  while (n > 0) {
    const level = st[--n], r = st[--n];
    if (level > height) height = level;
    if (level >= MAX_ATTACH_DEPTH) break;
    for (let c = t.firstChild[t.child[r]]; c >= 0 && n + 2 <= st.length; c = t.next[c]) { st[n++] = c; st[n++] = level + 1; }
  }
  return height;
}

/** Re-files every row below `slot` after the depth of slot's own row changed (attach, detach). */
function redepthBelow(t: Attachments, slot: number): void {
  const st = t.stack;
  let n = 0;
  for (let r = t.firstChild[slot]; r >= 0; r = t.next[r]) st[n++] = r;
  // A stack walk visits parents before their children, so each row's parent depth is final when it is read.
  while (n > 0) {
    const r = st[--n];
    const pr = t.rowOf[t.parent[r]];
    const d = pr >= 0 ? t.depth[pr] + 1 : 0;
    if (d !== t.depth[r]) { removeOrdered(t, r); insertOrdered(t, r, d); }
    for (let c = t.firstChild[t.child[r]]; c >= 0; c = t.next[c]) st[n++] = c;
  }
}

// ---- transform maths (layout: px py pz s | qx qy qz qw) --------------------

/** World transform of row's parent (its slot, or a joint of the instance the slot draws) into out[o]. */
function parentWorld(t: Attachments, dyn: DynamicSet, row: number, out: Float64Array, o: number, chainParent: Float64Array | null, cp: number): void {
  const p = t.parent[row];
  let px: number, py: number, pz: number, ps: number, qx: number, qy: number, qz: number, qw: number;
  if (chainParent !== null) {
    px = chainParent[cp]; py = chainParent[cp + 1]; pz = chainParent[cp + 2]; ps = chainParent[cp + 3];
    qx = chainParent[cp + 4]; qy = chainParent[cp + 5]; qz = chainParent[cp + 6]; qw = chainParent[cp + 7];
  } else {
    const pr = p < t.slotCapacity ? t.rowOf[p] : -1;
    const w = pr >= 0 ? t.world : dyn.transforms, b = pr >= 0 ? pr * 8 : p * TRANSFORM_FLOATS;
    px = w[b]; py = w[b + 1]; pz = w[b + 2]; ps = w[b + 3]; qx = w[b + 4]; qy = w[b + 5]; qz = w[b + 6]; qw = w[b + 7];
  }
  const src = t.source[row];
  if (src === null) {
    out[o] = px; out[o + 1] = py; out[o + 2] = pz; out[o + 3] = ps;
    out[o + 4] = qx; out[o + 5] = qy; out[o + 6] = qz; out[o + 7] = qw;
    return;
  }
  // Joint parent: world = slot TRS · model[j]. Position through the full joint matrix,
  // rotation from its columns normalised, uniform scale as their RMS length.
  const m = src.model, j = t.joint[row] * 12;
  const m00 = m[j], m01 = m[j + 1], m02 = m[j + 2], m10 = m[j + 4], m11 = m[j + 5], m12 = m[j + 6], m20 = m[j + 8], m21 = m[j + 9], m22 = m[j + 10];
  out[o + 8] = m[j + 3]; out[o + 9] = m[j + 7]; out[o + 10] = m[j + 11];
  writeJointWorld(out, o, px, py, pz, ps, qx, qy, qz, qw, m00, m01, m02, m10, m11, m12, m20, m21, m22);
}

/**
 * out[o..o+8) = slot TRS · joint, given the joint's 3×3 and (out[o+8..o+11)) its translation.
 * Shepperd's method for the rotation; the result quaternion is normalised. Also model-nodes.ts's, so a node's
 * world pose and what is attached to it agree.
 */
export function writeJointWorld(
  out: Float64Array, o: number, px: number, py: number, pz: number, ps: number, qx: number, qy: number, qz: number, qw: number,
  m00: number, m01: number, m02: number, m10: number, m11: number, m12: number, m20: number, m21: number, m22: number,
): void {
  const tx = out[o + 8], ty = out[o + 9], tz = out[o + 10];
  const js = Math.sqrt((m00 * m00 + m10 * m10 + m20 * m20 + m01 * m01 + m11 * m11 + m21 * m21 + m02 * m02 + m12 * m12 + m22 * m22) / 3);
  const inv = js > 0 ? 1 / js : 0;
  const r00 = m00 * inv, r01 = m01 * inv, r02 = m02 * inv, r10 = m10 * inv, r11 = m11 * inv, r12 = m12 * inv, r20 = m20 * inv, r21 = m21 * inv, r22 = m22 * inv;
  let x: number, y: number, z: number, w: number;
  const tr = r00 + r11 + r22;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    w = 0.25 * s; x = (r21 - r12) / s; y = (r02 - r20) / s; z = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1 + r00 - r11 - r22) * 2;
    w = (r21 - r12) / s; x = 0.25 * s; y = (r01 + r10) / s; z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = Math.sqrt(1 + r11 - r00 - r22) * 2;
    w = (r02 - r20) / s; x = (r01 + r10) / s; y = 0.25 * s; z = (r12 + r21) / s;
  } else {
    const s = Math.sqrt(1 + r22 - r00 - r11) * 2;
    w = (r10 - r01) / s; x = (r02 + r20) / s; y = (r12 + r21) / s; z = 0.25 * s;
  }
  const l = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
  x *= l; y *= l; z *= l; w *= l;
  // Joint origin in world space: p + s · rotate(q, t).
  const cx = 2 * (qy * tz - qz * ty), cy = 2 * (qz * tx - qx * tz), cz = 2 * (qx * ty - qy * tx);
  out[o] = px + ps * (tx + qw * cx + (qy * cz - qz * cy));
  out[o + 1] = py + ps * (ty + qw * cy + (qz * cx - qx * cz));
  out[o + 2] = pz + ps * (tz + qw * cz + (qx * cy - qy * cx));
  out[o + 3] = ps * js;
  out[o + 4] = qw * x + qx * w + qy * z - qz * y;
  out[o + 5] = qw * y - qx * z + qy * w + qz * x;
  out[o + 6] = qw * z + qx * y - qy * x + qz * w;
  out[o + 7] = qw * w - qx * x - qy * y - qz * z;
}

/** out[o] = parent (at pw[po]) · offset of row. */
function composeOffset(t: Attachments, row: number, pw: Float64Array, po: number, out: Float64Array, o: number): void {
  const px = pw[po], py = pw[po + 1], pz = pw[po + 2], ps = pw[po + 3], qx = pw[po + 4], qy = pw[po + 5], qz = pw[po + 6], qw = pw[po + 7];
  const f = t.offset, b = row * 8;
  const ox = f[b], oy = f[b + 1], oz = f[b + 2], os = f[b + 3], rx = f[b + 4], ry = f[b + 5], rz = f[b + 6], rw = f[b + 7];
  const cx = 2 * (qy * oz - qz * oy), cy = 2 * (qz * ox - qx * oz), cz = 2 * (qx * oy - qy * ox);
  out[o] = px + ps * (ox + qw * cx + (qy * cz - qz * cy));
  out[o + 1] = py + ps * (oy + qw * cy + (qz * cx - qx * cz));
  out[o + 2] = pz + ps * (oz + qw * cz + (qx * cy - qy * cx));
  out[o + 3] = ps * os;
  out[o + 4] = qw * rx + qx * rw + qy * rz - qz * ry;
  out[o + 5] = qw * ry - qx * rz + qy * rw + qz * rx;
  out[o + 6] = qw * rz + qx * ry - qy * rx + qz * rw;
  out[o + 7] = qw * rw - qx * rx - qy * ry - qz * rz;
}

/** Copies row's double-precision world into the child's transform slot and marks it moved. */
function writeChild(t: Attachments, dyn: DynamicSet, row: number): void {
  const w = t.world, b = row * 8, c = t.child[row], tr = dyn.transforms, o = c * TRANSFORM_FLOATS;
  tr[o] = w[b]; tr[o + 1] = w[b + 1]; tr[o + 2] = w[b + 2]; tr[o + 3] = w[b + 3];
  tr[o + 4] = w[b + 4]; tr[o + 5] = w[b + 5]; tr[o + 6] = w[b + 6]; tr[o + 7] = w[b + 7];
  markDirty(dyn, c);
}

/** Read the current world pose and three axis ratios without writing to the child or its ancestors. */
export function readChainWorld(t: Attachments, dyn: DynamicSet, row: number, out: Float64Array): void {
  refreshChain(t, dyn, row, out);
}

/**
 * Recomputes row's world from the current state of its whole ancestry
 * (without touching the ancestors) into out if supplied, otherwise into t.world and the child.
 */
function refreshChain(t: Attachments, dyn: DynamicSet, row: number, out?: Float64Array): void {
  if (t.stretchRows > 0) { refreshChainStretched(t, dyn, row, out); return; }
  const rows = t.chainRows, chain = t.chain;
  let n = 0;
  for (let r = row; r >= 0; r = t.parent[r] < t.slotCapacity ? t.rowOf[t.parent[r]] : -1) rows[n++] = r;
  // From the topmost row down: each parent's world comes from the previous step.
  for (let i = n - 1; i >= 0; i--) {
    const r = rows[i], o = (n - 1 - i) * 8;
    parentWorld(t, dyn, r, chain, 64, i === n - 1 ? null : chain, o - 8);
    composeOffset(t, r, chain, 64, chain, o);
  }
  const w = t.world, b = row * 8, o = (n - 1) * 8;
  if (out) {
    for (let k = 0; k < 8; k++) out[k] = chain[o + k];
    out[8] = out[9] = out[10] = 1;
    return;
  }
  for (let k = 0; k < 8; k++) w[b + k] = chain[o + k];
  writeChild(t, dyn, row);
}

// ---- rows ---------------------------------------------------------------------

function unlinkRow(t: Attachments, dyn: DynamicSet, row: number): void {
  const p = t.parent[row], pr = t.prev[row], nx = t.next[row];
  if (pr >= 0) t.next[pr] = nx; else t.firstChild[p] = nx;
  if (nx >= 0) t.prev[nx] = pr;
  if (t.firstChild[p] < 0) dyn.parentMark[p] = 0;
  removeOrdered(t, row);
  t.rowOf[t.child[row]] = -1;
  t.source[row] = null;
  t.stretchRows -= t.kind[row];
  t.kind[row] = 0;
  if (t.dirty[row] !== 0) { t.dirty[row] = 0; t.dirtyRows--; }
  t.freeRows[t.freeCount++] = row;
  if (t.count === 0) { t.parentMin = 0x7fffffff; t.parentMax = -1; }
}

export interface AttachOptions {
  /** Local transform relative to the parent or joint. Defaults to identity. Also accepts the packed 8- or 11-number layout. */
  offset?: InstanceTransform | ArrayLike<number>;
  /** Compute the offset so the child stays where it is now (overrides `offset`). */
  keepWorld?: boolean;
  /** Follow this joint of the animated instance that drives the parent's skinning. */
  joint?: { source: JointSource; index: number };
  /** What happens to the child when the parent is removed (default 'remove'). */
  onParentRemoved?: 'remove' | 'detach';
}

// Consumed synchronously before another attachment call. Named offsets can be reused in frame loops.
const packedOffset = new Float64Array(11);
const offsetQuaternion = new Float64Array(4);

function packOffset(offset: InstanceTransform | ArrayLike<number>): ArrayLike<number> {
  if ('length' in offset) return offset;
  const rotation = readTransformRotation(offset, offsetQuaternion);
  const position = offset.position, scale = offset.scale;
  const out = packedOffset;
  out[0] = position?.[0] ?? 0; out[1] = position?.[1] ?? 0; out[2] = position?.[2] ?? 0;
  out[4] = rotation?.[0] ?? 0; out[5] = rotation?.[1] ?? 0; out[6] = rotation?.[2] ?? 0; out[7] = rotation?.[3] ?? 1;
  out[8] = 1; out[9] = 1; out[10] = 1;
  if (scale === undefined || typeof scale === 'number') {
    out[3] = scale ?? 1;
  } else {
    const magnitude = Math.max(Math.abs(scale[0]), Math.abs(scale[1]), Math.abs(scale[2]));
    out[3] = magnitude;
    if (magnitude > 0) {
      out[8] = scale[0] / magnitude; out[9] = scale[1] / magnitude; out[10] = scale[2] / magnitude;
    }
  }
  return out;
}

/**
 * Attaches child (a handle) to parent (a handle). Returns false, doing
 * nothing, when either handle is dead. Fails on a cycle, a chain deeper than
 * MAX_ATTACH_DEPTH or a joint out of range. Re-attaching a child replaces its
 * row. Allocates only when the table grows.
 */
export function attach(t: Attachments, dyn: DynamicSet, childHandle: number, parentHandle: number, opts: AttachOptions | undefined): boolean {
  const c = liveSlot(dyn, childHandle), p = liveSlot(dyn, parentHandle);
  if (c < 0 || p < 0) return false;
  if (c === p) fail('attach: an instance cannot be its own parent');
  ensureSlots(t, dyn.capacity);
  for (let r = t.rowOf[p]; r >= 0; r = t.rowOf[t.parent[r]]) if (t.parent[r] === c) fail('attach: the parent is attached below the child (cycle)');
  const joint = opts?.joint;
  if (joint !== undefined && !(joint.index >= 0 && joint.index < joint.source.skeleton.jointCount && Number.isInteger(joint.index))) {
    fail(`attach: joint ${joint.index} out of range`);
  }
  // A child of a stretch-capable parent can be stretched by it, so it must be able to draw a per-axis scale.
  const st = dyn.st, childStretch = st !== null && st.capable[c] !== 0 ? 1 : 0;
  if (st !== null && st.capable[p] !== 0 && childStretch === 0) {
    fail(`attach: the parent's mesh ${dyn.mesh[p]} is listed in SceneOptions.stretch, so the child's mesh ${dyn.mesh[c]} must be too`);
  }
  const axes = opts?.keepWorld === true || opts?.offset === undefined ? undefined : packOffset(opts.offset);
  if (axes !== undefined && axes.length >= 11 && childStretch === 0 && !(axes[8] === 1 && axes[9] === 1 && axes[10] === 1)) {
    fail(`attach: offset factors per axis (${axes[8]}, ${axes[9]}, ${axes[10]}) need the child's mesh ${dyn.mesh[c]} listed in SceneOptions.stretch`);
  }
  const pr = t.rowOf[p];
  const d = pr >= 0 ? t.depth[pr] + 1 : 0;
  if (d + subtreeHeight(t, c) >= MAX_ATTACH_DEPTH) fail(`attach: chains are limited to ${MAX_ATTACH_DEPTH} levels`);
  const old = t.rowOf[c];
  if (old >= 0) unlinkRow(t, dyn, old);
  if (t.freeCount === 0 && t.rowsUsed >= t.capacity) growRows(t, t.capacity * 2);
  const row = t.freeCount > 0 ? t.freeRows[--t.freeCount] : t.rowsUsed++;
  t.child[row] = c; t.parent[row] = p;
  t.kind[row] = childStretch;
  t.stretchRows += childStretch;
  const a4 = row * 4;
  t.offsetAxes[a4] = 1; t.offsetAxes[a4 + 1] = 1; t.offsetAxes[a4 + 2] = 1; t.offsetAxes[a4 + 3] = 0;
  t.worldRatios[a4] = 1; t.worldRatios[a4 + 1] = 1; t.worldRatios[a4 + 2] = 1; t.worldRatios[a4 + 3] = 0;
  t.joint[row] = joint !== undefined ? joint.index : -1;
  t.source[row] = joint !== undefined ? joint.source : null;
  t.policy[row] = opts?.onParentRemoved === 'detach' ? POLICY_DETACH : POLICY_REMOVE;
  t.seen[row] = -1;
  if (joint !== undefined) {
    const owner = joint.source.owner;
    if (!t.owners.includes(owner)) {
      t.owners.push(owner);
      if (t.ownerSeen.length < t.owners.length) t.ownerSeen = grow(t.ownerSeen, t.owners.length * 2);
      t.ownerSeen[t.owners.length - 1] = -1;
    }
  }
  // Sibling list of the parent slot.
  const head = t.firstChild[p];
  t.prev[row] = -1; t.next[row] = head;
  if (head >= 0) t.prev[head] = row;
  t.firstChild[p] = row;
  dyn.parentMark[p] = 1;
  if (p < t.parentMin) t.parentMin = p;
  if (p > t.parentMax) t.parentMax = p;
  t.rowOf[c] = row;
  insertOrdered(t, row, d);
  redepthBelow(t, c);
  const f = t.offset, b = row * 8;
  if (opts?.keepWorld === true && childStretch !== 0) {
    keepWorldStretched(t, dyn, row);
  } else if (opts?.keepWorld === true) {
    // offset = parent⁻¹ · child (uniform scale): rotate the difference by the inverse parent rotation.
    parentWorld(t, dyn, row, t.chain, 0, null, 0);
    const ch = t.chain, tr = dyn.transforms, o = c * TRANSFORM_FLOATS;
    const ps = ch[3], qx = -ch[4], qy = -ch[5], qz = -ch[6], qw = ch[7];
    const dx = tr[o] - ch[0], dy = tr[o + 1] - ch[1], dz = tr[o + 2] - ch[2];
    const cx = 2 * (qy * dz - qz * dy), cy = 2 * (qz * dx - qx * dz), cz = 2 * (qx * dy - qy * dx);
    const inv = ps !== 0 ? 1 / ps : 0;
    f[b] = (dx + qw * cx + (qy * cz - qz * cy)) * inv;
    f[b + 1] = (dy + qw * cy + (qz * cx - qx * cz)) * inv;
    f[b + 2] = (dz + qw * cz + (qx * cy - qy * cx)) * inv;
    f[b + 3] = tr[o + 3] * inv;
    const rx = tr[o + 4], ry = tr[o + 5], rz = tr[o + 6], rw = tr[o + 7];
    f[b + 4] = qw * rx + qx * rw + qy * rz - qz * ry;
    f[b + 5] = qw * ry - qx * rz + qy * rw + qz * rx;
    f[b + 6] = qw * rz + qx * ry - qy * rx + qz * rw;
    f[b + 7] = qw * rw - qx * rx - qy * ry - qz * rz;
  } else {
    const src = axes;
    for (let k = 0; k < 8; k++) f[b + k] = src !== undefined ? src[k] : k === 3 || k === 7 ? 1 : 0;
    if (src !== undefined && src.length >= 11) { t.offsetAxes[a4] = src[8]; t.offsetAxes[a4 + 1] = src[9]; t.offsetAxes[a4 + 2] = src[10]; }
  }
  t.dirty[row] = 1;
  t.dirtyRows++;
  return true;
}

/**
 * Changes a child's offset (px, py, pz, scale, qx, qy, qz, qw, and optionally three per-axis factors for a
 * stretch-capable child; 8 numbers leave the factors at 1); no-op for a dead or unattached child.
 */
export function setOffset(t: Attachments, dyn: DynamicSet, childHandle: number, value: InstanceTransform | ArrayLike<number>): boolean {
  const c = liveSlot(dyn, childHandle);
  if (c < 0 || c >= t.slotCapacity || t.rowOf[c] < 0) return false;
  const offset = packOffset(value);
  const row = t.rowOf[c], f = t.offset, b = row * 8;
  if (offset.length >= 11 && t.kind[row] === 0 && !(offset[8] === 1 && offset[9] === 1 && offset[10] === 1)) {
    fail(`setAttachmentOffset: offset factors per axis (${offset[8]}, ${offset[9]}, ${offset[10]}) need the child's mesh ${dyn.mesh[c]} listed in SceneOptions.stretch`);
  }
  for (let k = 0; k < 8; k++) f[b + k] = offset[k];
  const a = t.offsetAxes, a4 = row * 4, eleven = offset.length >= 11;
  a[a4] = eleven ? offset[8] : 1; a[a4 + 1] = eleven ? offset[9] : 1; a[a4 + 2] = eleven ? offset[10] : 1;
  if (t.dirty[row] === 0) { t.dirty[row] = 1; t.dirtyRows++; }
  return true;
}

/**
 * Detaches a child where it is: its world transform is brought up to date
 * from its current parents, then the row goes and the child keeps that
 * transform. Rows below it keep following it. No-op for a dead or
 * unattached child.
 */
export function detach(t: Attachments, dyn: DynamicSet, childHandle: number): boolean {
  const c = liveSlot(dyn, childHandle);
  if (c < 0 || c >= t.slotCapacity || t.rowOf[c] < 0) return false;
  detachRow(t, dyn, t.rowOf[c]);
  return true;
}

function detachRow(t: Attachments, dyn: DynamicSet, row: number): void {
  const c = t.child[row];
  refreshChain(t, dyn, row);
  unlinkRow(t, dyn, row);
  redepthBelow(t, c);
}

/** Parent handle of a live attached child, or 0. */
export function parentOf(t: Attachments, dyn: DynamicSet, childHandle: number): number {
  const c = liveSlot(dyn, childHandle);
  if (c < 0 || c >= t.slotCapacity || t.rowOf[c] < 0) return 0;
  return dyn.handles[t.parent[t.rowOf[c]]];
}

/**
 * Flush step for a removed slot (before releaseDynamic): every row it parents
 * follows its policy, then its own row goes. Children removed by policy are
 * queued with despawnDynamic, so the same flush processes them (chains).
 */
export function onInstanceRemoved(t: Attachments, dyn: DynamicSet, slot: number): void {
  if (t.count === 0 || slot >= t.slotCapacity) return;
  let r = t.firstChild[slot];
  while (r >= 0) {
    const next = t.next[r], c = t.child[r];
    if (t.policy[r] === POLICY_REMOVE) {
      unlinkRow(t, dyn, r);
      despawnDynamic(dyn, dyn.handles[c]);
    } else {
      detachRow(t, dyn, r);
    }
    r = next;
  }
  const own = t.rowOf[slot];
  if (own >= 0) unlinkRow(t, dyn, own);
}

/**
 * Once per frame, after the game's update and the flush, before uploads.
 * Allocation-free. Sets `visited` and `resolved`.
 */
export function resolveAttachments(t: Attachments, dyn: DynamicSet): void {
  if (t.stretchRows > 0) { resolveStretched(t, dyn); return; }
  t.visited = 0; t.resolved = 0;
  let any = t.dirtyRows > 0 || dyn.parentMoves > 0;
  dyn.parentMoves = 0;
  if (t.count === 0) return;
  const rf = dyn.rangeFirst, re = dyn.rangeEnd;
  if (!any && re > rf && rf <= t.parentMax && re > t.parentMin) any = true;
  const owners = t.owners, seen = t.ownerSeen;
  for (let i = 0; i < owners.length; i++) {
    const v = owners[i].version;
    if (v !== seen[i]) { seen[i] = v; any = true; }
  }
  if (!any) return;
  ensureSlots(t, dyn.capacity);
  const order = t.order, parent = t.parent, child = t.child, rowDirty = t.dirty, dirty = dyn.dirty, src = t.source, rowSeen = t.seen;
  const rowOf = t.rowOf, world = t.world, off = t.offset, tr = dyn.transforms, n = t.count;
  const dirtyList = dyn.dirtyList, parentMark = dyn.parentMark;
  let resolved = 0, dirtyCount = dyn.dirtyCount, parentMoves = 0;
  for (let k = 0; k < n; k++) {
    const row = order[k], p = parent[row], s = src[row];
    if (rowDirty[row] === 0 && dirty[p] === 0 && !(p >= rf && p < re) && (s === null || s.version === rowSeen[row])) continue;
    rowDirty[row] = 0;
    const pr = rowOf[p], b = row * 8;
    if (s !== null) {
      // Joint parent: the general path.
      rowSeen[row] = s.version;
      parentWorld(t, dyn, row, t.chain, 64, pr >= 0 ? world : null, pr * 8);
      composeOffset(t, row, t.chain, 64, world, b);
    } else {
      // Slot parent, composed inline: the parent's double-precision world when it is attached itself, else its slot.
      let px: number, py: number, pz: number, ps: number, qx: number, qy: number, qz: number, qw: number;
      if (pr >= 0) {
        const a = pr * 8;
        px = world[a]; py = world[a + 1]; pz = world[a + 2]; ps = world[a + 3]; qx = world[a + 4]; qy = world[a + 5]; qz = world[a + 6]; qw = world[a + 7];
      } else {
        const a = p * TRANSFORM_FLOATS;
        px = tr[a]; py = tr[a + 1]; pz = tr[a + 2]; ps = tr[a + 3]; qx = tr[a + 4]; qy = tr[a + 5]; qz = tr[a + 6]; qw = tr[a + 7];
      }
      const ox = off[b], oy = off[b + 1], oz = off[b + 2], os = off[b + 3], rx = off[b + 4], ry = off[b + 5], rz = off[b + 6], rw = off[b + 7];
      const cx = 2 * (qy * oz - qz * oy), cy = 2 * (qz * ox - qx * oz), cz = 2 * (qx * oy - qy * ox);
      world[b] = px + ps * (ox + qw * cx + (qy * cz - qz * cy));
      world[b + 1] = py + ps * (oy + qw * cy + (qz * cx - qx * cz));
      world[b + 2] = pz + ps * (oz + qw * cz + (qx * cy - qy * cx));
      world[b + 3] = ps * os;
      world[b + 4] = qw * rx + qx * rw + qy * rz - qz * ry;
      world[b + 5] = qw * ry - qx * rz + qy * rw + qz * rx;
      world[b + 6] = qw * rz + qx * ry - qy * rx + qz * rw;
      world[b + 7] = qw * rw - qx * rx - qy * ry - qz * rz;
    }
    // The child's slot gets the rounded copy and is marked moved (markDirty, inline).
    const c = child[row], o = c * TRANSFORM_FLOATS;
    tr[o] = world[b]; tr[o + 1] = world[b + 1]; tr[o + 2] = world[b + 2]; tr[o + 3] = world[b + 3];
    tr[o + 4] = world[b + 4]; tr[o + 5] = world[b + 5]; tr[o + 6] = world[b + 6]; tr[o + 7] = world[b + 7];
    if (dirty[c] === 0) { dirty[c] = 1; dirtyList[dirtyCount++] = c; parentMoves += parentMark[c]; }
    resolved++;
  }
  dyn.dirtyCount = dirtyCount;
  void parentMoves; // moves of rows' own children were just resolved in this pass
  t.dirtyRows = 0;
  dyn.parentMoves = 0;
  t.visited = n;
  t.resolved = resolved;
}

// ---- per-axis scale --------------------------------------------------------------

/**
 * The child's world (out[o..o+8): position, word 3, rotation) and ratios (outR[ro..ro+4)) of a row whose offset (ow at
 * oo: px py pz s qx qy qz qw, with t.offsetAxes of `row`) hangs below a parent frame with a per-axis scale: world pw at
 * po and ratios pr at pro. The rule of this file's head comment; returns true when the true transform has shear.
 */
function stretchCompose(
  t: Attachments, row: number, pw: ArrayLike<number>, po: number, pr: ArrayLike<number>, pro: number,
  ow: ArrayLike<number>, oo: number, out: Float64Array, o: number, outR: Float64Array, ro: number,
): boolean {
  const px = pw[po], py = pw[po + 1], pz = pw[po + 2], u = pw[po + 3], qx = pw[po + 4], qy = pw[po + 5], qz = pw[po + 6], qw = pw[po + 7];
  const rx = pr[pro], ry = pr[pro + 1], rz = pr[pro + 2];
  const ox = ow[oo], oy = ow[oo + 1], oz = ow[oo + 2], os = ow[oo + 3], ax = ow[oo + 4], ay = ow[oo + 5], az = ow[oo + 6], aw = ow[oo + 7];
  const fa = t.offsetAxes, f4 = row * 4, fx = fa[f4], fy = fa[f4 + 1], fz = fa[f4 + 2];
  // Position: the offset point through the parent's per-axis scale, rotation and translation (exact).
  const ex = rx * ox, ey = ry * oy, ez = rz * oz;
  const cx = 2 * (qy * ez - qz * ey), cy = 2 * (qz * ex - qx * ez), cz = 2 * (qx * ey - qy * ex);
  out[o] = px + u * (ex + qw * cx + (qy * cz - qz * cy));
  out[o + 1] = py + u * (ey + qw * cy + (qz * cx - qx * cz));
  out[o + 2] = pz + u * (ez + qw * cz + (qx * cy - qy * cx));
  // Rotation: the offset's mirrored through the parent's negative axes (D R D, D = the signs: its quaternion is the
  // offset's with x, y, z times the cofactor of D), then the parent's.
  const sx = rx < 0 ? -1 : 1, sy = ry < 0 ? -1 : 1, sz = rz < 0 ? -1 : 1;
  const mx = sy * sz * ax, my = sx * sz * ay, mz = sx * sy * az;
  out[o + 4] = qw * mx + qx * aw + qy * mz - qz * my;
  out[o + 5] = qw * my - qx * mz + qy * aw + qz * mx;
  out[o + 6] = qw * mz + qx * my - qy * mx + qz * aw;
  out[o + 7] = qw * aw - qx * mx - qy * my - qz * mz;
  // Columns of the offset's rotation, through the parent's ratios: their lengths are the child's axis lengths.
  const c00 = (1 - 2 * (ay * ay + az * az)) * rx, c01 = 2 * (ax * ay + aw * az) * ry, c02 = 2 * (ax * az - aw * ay) * rz;
  const c10 = 2 * (ax * ay - aw * az) * rx, c11 = (1 - 2 * (ax * ax + az * az)) * ry, c12 = 2 * (ay * az + aw * ax) * rz;
  const c20 = 2 * (ax * az + aw * ay) * rx, c21 = 2 * (ay * az - aw * ax) * ry, c22 = (1 - 2 * (ax * ax + ay * ay)) * rz;
  const n0 = Math.sqrt(c00 * c00 + c01 * c01 + c02 * c02), n1 = Math.sqrt(c10 * c10 + c11 * c11 + c12 * c12), n2 = Math.sqrt(c20 * c20 + c21 * c21 + c22 * c22);
  const k = u * (os < 0 ? -os : os);
  const l0 = k * (fx < 0 ? -fx : fx) * n0, l1 = k * (fy < 0 ? -fy : fy) * n1, l2 = k * (fz < 0 ? -fz : fz) * n2;
  const most = l0 >= l1 ? (l0 >= l2 ? l0 : l2) : l1 >= l2 ? l1 : l2, inv = most > 0 ? 1 / most : 0;
  // Signs: the parent's on the axis of the same index, the offset's factor's and its uniform scale's.
  const g = os < 0 ? -1 : 1;
  out[o + 3] = most;
  outR[ro] = (most > 0 ? l0 * inv : 1) * sx * (fx < 0 ? -1 : 1) * g;
  outR[ro + 1] = (most > 0 ? l1 * inv : 1) * sy * (fy < 0 ? -1 : 1) * g;
  outR[ro + 2] = (most > 0 ? l2 * inv : 1) * sz * (fz < 0 ? -1 : 1) * g;
  outR[ro + 3] = 0;
  // Shear: the parent's scale makes two of the offset's axes no longer perpendicular.
  const d01 = c00 * c10 + c01 * c11 + c02 * c12, d02 = c00 * c20 + c01 * c21 + c02 * c22, d12 = c10 * c20 + c11 * c21 + c12 * c22;
  return (d01 < 0 ? -d01 : d01) > SHEAR_EPSILON * n0 * n1 || (d02 < 0 ? -d02 : d02) > SHEAR_EPSILON * n0 * n2
    || (d12 < 0 ? -d12 : d12) > SHEAR_EPSILON * n1 * n2;
}

/**
 * Resolves a row of kind 1 from its parent frame (world pw at po, ratios pr at pro) into out / outR. A joint parent's
 * joint is a TRS in the parent slot's space (writeJointWorld from an identity slot, its scale the RMS of its columns as
 * for every joint parent), composed with the offset there, and the result hangs below the slot's per-axis scale.
 */
function resolveStretchRow(
  t: Attachments, row: number, pw: ArrayLike<number>, po: number, pr: ArrayLike<number>, pro: number,
  out: Float64Array, o: number, outR: Float64Array, ro: number,
): boolean {
  const src = t.source[row];
  if (src === null) return stretchCompose(t, row, pw, po, pr, pro, t.offset, row * 8, out, o, outR, ro);
  const c = t.jointScratch, m = src.model, j = t.joint[row] * 12;
  c[8] = m[j + 3]; c[9] = m[j + 7]; c[10] = m[j + 11];
  writeJointWorld(c, 0, 0, 0, 0, 1, 0, 0, 0, 1, m[j], m[j + 1], m[j + 2], m[j + 4], m[j + 5], m[j + 6], m[j + 8], m[j + 9], m[j + 10]);
  composeOffset(t, row, c, 0, c, 12);
  return stretchCompose(t, row, pw, po, pr, pro, c, 12, out, o, outR, ro);
}

/** The ratios of an unattached parent slot p: its own when it is stretch-capable, else 1. */
function slotRatios(dyn: DynamicSet, p: number): ArrayLike<number> {
  const st = dyn.st;
  return st !== null && st.capable[p] !== 0 ? st.ratios : ONE_RATIOS;
}

/** The start of slot p's ratios in slotRatios(dyn, p). */
function slotRatioOffset(dyn: DynamicSet, p: number): number {
  const st = dyn.st;
  return st !== null && st.capable[p] !== 0 ? p * STRETCH_FLOATS : 0;
}

/**
 * resolveAttachments for a table with rows of kind 1 (stretch-capable children): the same walk, with the ratio ranges of
 * the bulk path among the parent moves; rows of kind 0 are composed as resolveAttachments composes them, rows of kind 1
 * by resolveStretchRow, which also writes their child's ratios (and moves its items when the mirror flips).
 */
function resolveStretched(t: Attachments, dyn: DynamicSet): void {
  t.visited = 0; t.resolved = 0; t.sheared = 0;
  let any = t.dirtyRows > 0 || dyn.parentMoves > 0;
  dyn.parentMoves = 0;
  if (t.count === 0) return;
  const st = dyn.st!;
  const rf = dyn.rangeFirst, re = dyn.rangeEnd, sf = st.rangeFirst, se = st.rangeEnd;
  if (!any && re > rf && rf <= t.parentMax && re > t.parentMin) any = true;
  if (!any && se > sf && sf <= t.parentMax && se > t.parentMin) any = true;
  const owners = t.owners, seen = t.ownerSeen;
  for (let i = 0; i < owners.length; i++) {
    const v = owners[i].version;
    if (v !== seen[i]) { seen[i] = v; any = true; }
  }
  if (!any) return;
  ensureSlots(t, dyn.capacity);
  const order = t.order, parent = t.parent, child = t.child, rowDirty = t.dirty, dirty = dyn.dirty, src = t.source, rowSeen = t.seen;
  const rowOf = t.rowOf, world = t.world, ratios = t.worldRatios, kind = t.kind, n = t.count;
  let resolved = 0, sheared = 0;
  for (let k = 0; k < n; k++) {
    const row = order[k], p = parent[row], s = src[row];
    if (rowDirty[row] === 0 && dirty[p] === 0 && !(p >= rf && p < re) && !(p >= sf && p < se) && (s === null || s.version === rowSeen[row])) continue;
    rowDirty[row] = 0;
    if (s !== null) rowSeen[row] = s.version;
    const pr = rowOf[p], b = row * 8;
    if (kind[row] === 0) {
      // A child that cannot be stretched has a parent that cannot either: today's composition.
      parentWorld(t, dyn, row, t.chain, 64, pr >= 0 ? world : null, pr * 8);
      composeOffset(t, row, t.chain, 64, world, b);
    } else if (pr >= 0) {
      if (resolveStretchRow(t, row, world, pr * 8, ratios, pr * 4, world, b, ratios, row * 4)) sheared++;
    } else if (resolveStretchRow(t, row, dyn.transforms, p * TRANSFORM_FLOATS, slotRatios(dyn, p), slotRatioOffset(dyn, p), world, b, ratios, row * 4)) {
      sheared++;
    }
    const c = child[row], o = c * TRANSFORM_FLOATS, tr = dyn.transforms;
    tr[o] = world[b]; tr[o + 1] = world[b + 1]; tr[o + 2] = world[b + 2]; tr[o + 3] = world[b + 3];
    tr[o + 4] = world[b + 4]; tr[o + 5] = world[b + 5]; tr[o + 6] = world[b + 6]; tr[o + 7] = world[b + 7];
    if (kind[row] !== 0) setSlotRatios(dyn, c, ratios[row * 4], ratios[row * 4 + 1], ratios[row * 4 + 2]);
    markDirty(dyn, c);
    resolved++;
  }
  t.dirtyRows = 0;
  dyn.parentMoves = 0;
  t.visited = n;
  t.resolved = resolved;
  t.sheared = sheared;
}

/** refreshChain for a table with rows of kind 1: each level composed by its kind's rule, ratios carried down the chain. */
function refreshChainStretched(t: Attachments, dyn: DynamicSet, row: number, out?: Float64Array): void {
  const rows = t.chainRows, chain = t.chain, cr = t.chainRatios;
  let n = 0;
  for (let r = row; r >= 0; r = t.parent[r] < t.slotCapacity ? t.rowOf[t.parent[r]] : -1) rows[n++] = r;
  for (let i = n - 1; i >= 0; i--) {
    const r = rows[i], o = (n - 1 - i) * 8, ro = (n - 1 - i) * 4;
    if (t.kind[r] === 0) {
      parentWorld(t, dyn, r, chain, 64, i === n - 1 ? null : chain, o - 8);
      composeOffset(t, r, chain, 64, chain, o);
      cr[ro] = 1; cr[ro + 1] = 1; cr[ro + 2] = 1; cr[ro + 3] = 0;
    } else if (i === n - 1) {
      const p = t.parent[r];
      resolveStretchRow(t, r, dyn.transforms, p * TRANSFORM_FLOATS, slotRatios(dyn, p), slotRatioOffset(dyn, p), chain, o, cr, ro);
    } else {
      resolveStretchRow(t, r, chain, o - 8, cr, ro - 4, chain, o, cr, ro);
    }
  }
  const w = t.world, b = row * 8, o = (n - 1) * 8, ro = (n - 1) * 4;
  if (out) {
    for (let k = 0; k < 8; k++) out[k] = chain[o + k];
    for (let k = 0; k < 3; k++) out[8 + k] = cr[ro + k];
    return;
  }
  for (let k = 0; k < 8; k++) w[b + k] = chain[o + k];
  for (let k = 0; k < 4; k++) t.worldRatios[row * 4 + k] = cr[ro + k];
  writeChild(t, dyn, row);
  if (t.kind[row] !== 0) setSlotRatios(dyn, t.child[row], cr[ro], cr[ro + 1], cr[ro + 2]);
}

/**
 * The offset of a new row of kind 1 that keeps its child where it is: stretchCompose inverted. The offset point is the
 * child's position brought into the parent's frame and divided by its ratios (0 across a ratio of 0), the offset
 * rotation the parent's inverse times the child's, mirrored back through the parent's negative axes, and the axis
 * factors the child's axis lengths divided by those the parent's scale gives the offset's axes (signed as the rule
 * signs them); the offset's scale takes the largest. A joint parent's joint is then taken out of it (its TRS inverted).
 * The child's next resolve gives back its transform where the rule is exact, and its axis lengths otherwise.
 */
function keepWorldStretched(t: Attachments, dyn: DynamicSet, row: number): void {
  const p = t.parent[row], c = t.child[row], pr = t.rowOf[p], st = dyn.st!;
  const pw: ArrayLike<number> = pr >= 0 ? t.world : dyn.transforms, po = pr >= 0 ? pr * 8 : p * TRANSFORM_FLOATS;
  const prs: ArrayLike<number> = pr >= 0 ? t.worldRatios : slotRatios(dyn, p), pro = pr >= 0 ? pr * 4 : slotRatioOffset(dyn, p);
  const px = pw[po], py = pw[po + 1], pz = pw[po + 2], u = pw[po + 3], qx = -pw[po + 4], qy = -pw[po + 5], qz = -pw[po + 6], qw = pw[po + 7];
  const rx = prs[pro], ry = prs[pro + 1], rz = prs[pro + 2];
  const tr = dyn.transforms, o = c * TRANSFORM_FLOATS, cr = st.ratios, co = c * STRETCH_FLOATS;
  // The offset point: R⁻¹ (child − parent) / u, divided by the ratios.
  const dx = tr[o] - px, dy = tr[o + 1] - py, dz = tr[o + 2] - pz;
  const vx = 2 * (qy * dz - qz * dy), vy = 2 * (qz * dx - qx * dz), vz = 2 * (qx * dy - qy * dx);
  const iu = u !== 0 ? 1 / u : 0;
  const lx = (dx + qw * vx + (qy * vz - qz * vy)) * iu, ly = (dy + qw * vy + (qz * vx - qx * vz)) * iu, lz = (dz + qw * vz + (qx * vy - qy * vx)) * iu;
  const f = t.offset, b = row * 8;
  f[b] = rx !== 0 ? lx / rx : 0; f[b + 1] = ry !== 0 ? ly / ry : 0; f[b + 2] = rz !== 0 ? lz / rz : 0;
  // The rotation: parent⁻¹ · child, then mirrored back through the parent's negative axes.
  const cx = tr[o + 4], cy = tr[o + 5], cz = tr[o + 6], cw = tr[o + 7];
  const hx = qw * cx + qx * cw + qy * cz - qz * cy, hy = qw * cy - qx * cz + qy * cw + qz * cx;
  const hz = qw * cz + qx * cy - qy * cx + qz * cw, hw = qw * cw - qx * cx - qy * cy - qz * cz;
  const sx = rx < 0 ? -1 : 1, sy = ry < 0 ? -1 : 1, sz = rz < 0 ? -1 : 1;
  const ax = sy * sz * hx, ay = sx * sz * hy, az = sx * sy * hz, aw = hw;
  f[b + 4] = ax; f[b + 5] = ay; f[b + 6] = az; f[b + 7] = aw;
  // The axis factors: the child's axis lengths over those the parent's scale gives the offset's axes.
  const n0 = Math.hypot((1 - 2 * (ay * ay + az * az)) * rx, 2 * (ax * ay + aw * az) * ry, 2 * (ax * az - aw * ay) * rz);
  const n1 = Math.hypot(2 * (ax * ay - aw * az) * rx, (1 - 2 * (ax * ax + az * az)) * ry, 2 * (ay * az + aw * ax) * rz);
  const n2 = Math.hypot(2 * (ax * az + aw * ay) * rx, 2 * (ay * az - aw * ax) * ry, (1 - 2 * (ax * ax + ay * ay)) * rz);
  const uc = tr[o + 3];
  const f0 = u * n0 !== 0 ? uc * cr[co] / (u * n0) * sx : 0;
  const f1 = u * n1 !== 0 ? uc * cr[co + 1] / (u * n1) * sy : 0;
  const f2 = u * n2 !== 0 ? uc * cr[co + 2] / (u * n2) * sz : 0;
  const a0 = f0 < 0 ? -f0 : f0, a1 = f1 < 0 ? -f1 : f1, a2 = f2 < 0 ? -f2 : f2;
  const most = a0 >= a1 ? (a0 >= a2 ? a0 : a2) : a1 >= a2 ? a1 : a2;
  f[b + 3] = most;
  const a = t.offsetAxes, a4 = row * 4;
  a[a4] = most > 0 ? f0 / most : 1; a[a4 + 1] = most > 0 ? f1 / most : 1; a[a4 + 2] = most > 0 ? f2 / most : 1;
  const src = t.source[row];
  if (src === null) return;
  // A joint parent: the offset above is the joint composed with the row's offset; take the joint's TRS out of it.
  const jc = t.jointScratch, m = src.model, j = t.joint[row] * 12;
  jc[8] = m[j + 3]; jc[9] = m[j + 7]; jc[10] = m[j + 11];
  writeJointWorld(jc, 0, 0, 0, 0, 1, 0, 0, 0, 1, m[j], m[j + 1], m[j + 2], m[j + 4], m[j + 5], m[j + 6], m[j + 8], m[j + 9], m[j + 10]);
  const js = jc[3], jx = -jc[4], jy = -jc[5], jz = -jc[6], jw = jc[7];
  const ex = f[b] - jc[0], ey = f[b + 1] - jc[1], ez = f[b + 2] - jc[2];
  const wx = 2 * (jy * ez - jz * ey), wy = 2 * (jz * ex - jx * ez), wz = 2 * (jx * ey - jy * ex);
  const ij = js !== 0 ? 1 / js : 0;
  f[b] = (ex + jw * wx + (jy * wz - jz * wy)) * ij;
  f[b + 1] = (ey + jw * wy + (jz * wx - jx * wz)) * ij;
  f[b + 2] = (ez + jw * wz + (jx * wy - jy * wx)) * ij;
  f[b + 3] *= ij;
  f[b + 4] = jw * ax + jx * aw + jy * az - jz * ay;
  f[b + 5] = jw * ay - jx * az + jy * aw + jz * ax;
  f[b + 6] = jw * az + jx * ay - jy * ax + jz * aw;
  f[b + 7] = jw * aw - jx * ax - jy * ay - jz * az;
}
