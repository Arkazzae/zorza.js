// Anchors for HTML interfaces (ARCHITECTURE §16): points in the scene that
// elements over the canvas follow. An anchor is a world position, or an
// instance (handle) plus an offset in the instance's local space (scaled and
// rotated with it). Once per frame, after the camera is final, projectAnchors
// projects all of them in one loop into `out`, ANCHOR_FIELDS floats each:
//
//   x, y      CSS pixels from the canvas's top-left corner
//   depth     distance in front of the camera along its view axis (metres)
//   visible   1 when between the near and far planes (an orthographic camera's; perspective has no far
//             plane) and inside the viewport, else 0
//
// It touches no DOM and allocates nothing. Positions are in canvas CSS
// pixels whatever the device-pixel ratio and the internal render resolution:
// the rendered image always fills the whole canvas. An anchor on an instance
// that was removed is invisible from the next projection on.
//
// Anchor handles have the shape of every handle (src/core/handle.ts).
// applyAnchorElements is the optional DOM helper.

import { nextGeneration, SMALL_SLOT_MASK, SMALL_SPLIT } from '../core/handle-slots.ts';
import { fail } from '../core/assert.ts';

export const ANCHOR_FIELDS = 4;
export const A_X = 0;
export const A_Y = 1;
export const A_DEPTH = 2;
export const A_VISIBLE = 3;

/**
 * What projection needs from the scene's instances: the transform array, the live handle per slot and the slot bits of a
 * handle, and in a scene with per-axis scale its ratios (4 per slot, DynamicStretch.ratios; null or absent otherwise).
 */
export interface AnchorInstances {
  readonly transforms: Float32Array;
  readonly handles: Int32Array;
  readonly slotMask: number;
  readonly st?: { readonly ratios: Float32Array } | null;
}

/** What projection needs from a camera (src/scene-contract/camera.ts Camera has this shape). */
export interface AnchorCamera {
  readonly viewProj: Float32Array;
  readonly view: Float32Array;
  readonly near: number;
}

/** Structural camera for 2D world anchors. Snap phases default to the physical pixel grid. */
export interface AnchorCamera2D {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly pixelSnap: boolean;
  readonly snapPhaseX?: number;
  readonly snapPhaseY?: number;
}

export interface Anchors {
  capacity: number;
  /** Slots ever used; projection loops over [0, count). */
  count: number;
  alive: number;
  /** Live handle per slot (0: free). */
  handles: Int32Array;
  gens: Uint16Array;
  /** Instance handle per slot (0: a world-space anchor). */
  instance: Int32Array;
  /** World position, or the offset in the instance's local space. */
  position: Float64Array;
  /** ANCHOR_FIELDS per slot, written by projectAnchors. */
  out: Float32Array;
  free: Int32Array;
  freeHead: number;
  freeTail: number;
  /** Anchors visible after the last projection. */
  visible: number;
}

export function createAnchors(capacity = 64): Anchors {
  // A handle holds its slot in SMALL_SLOT_MASK + 1 values; slot 0 is unused.
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > SMALL_SLOT_MASK) {
    fail(`anchors: capacity must be an integer from 0 to ${SMALL_SLOT_MASK}, got ${capacity}`);
  }
  const n = Math.max(2, capacity + 1);
  return {
    capacity: n, count: 1, alive: 0,
    handles: new Int32Array(n), gens: new Uint16Array(n), instance: new Int32Array(n),
    position: new Float64Array(n * 3), out: new Float32Array(n * ANCHOR_FIELDS),
    free: new Int32Array(n), freeHead: 0, freeTail: 0, visible: 0,
  };
}

function growAnchors(a: Anchors, n: number): void {
  if (a.capacity >= SMALL_SLOT_MASK + 1) fail(`anchors: more than ${SMALL_SLOT_MASK} anchors`);
  n = Math.min(SMALL_SLOT_MASK + 1, n);
  const grow = <T extends Int32Array | Uint16Array | Float64Array | Float32Array>(x: T, len: number): T => {
    const y = new (x.constructor as new (n: number) => T)(len);
    y.set(x);
    return y;
  };
  // The free ring is rebuilt in order at its start.
  const free = new Int32Array(n);
  let k = 0;
  for (let i = a.freeHead; i !== a.freeTail; i = (i + 1) % a.capacity) free[k++] = a.free[i];
  a.free = free; a.freeHead = 0; a.freeTail = k;
  a.handles = grow(a.handles, n); a.gens = grow(a.gens, n); a.instance = grow(a.instance, n);
  a.position = grow(a.position, n * 3); a.out = grow(a.out, n * ANCHOR_FIELDS);
  a.capacity = n;
}

function takeSlot(a: Anchors): number {
  // Oldest free slot first (generations repeat as late as possible); slot 0 is never used.
  if (a.freeHead !== a.freeTail) {
    const s = a.free[a.freeHead];
    a.freeHead = (a.freeHead + 1) % a.capacity;
    return s;
  }
  if (a.count >= a.capacity) growAnchors(a, a.capacity * 2);
  return a.count++;
}

function liveAnchor(a: Anchors, handle: number): number {
  const s = handle & SMALL_SLOT_MASK;
  return handle > 0 && s < a.capacity && a.handles[s] === handle ? s : -1;
}

function newAnchor(a: Anchors, instance: number, x: number, y: number, z: number): number {
  const s = takeSlot(a);
  const g = nextGeneration(a.gens[s], SMALL_SPLIT.genLimit);
  a.gens[s] = g;
  const h = (g << SMALL_SPLIT.slotBits) | s;
  a.handles[s] = h;
  a.instance[s] = instance;
  a.position[s * 3] = x; a.position[s * 3 + 1] = y; a.position[s * 3 + 2] = z;
  const o = s * ANCHOR_FIELDS;
  a.out[o] = 0; a.out[o + 1] = 0; a.out[o + 2] = 0; a.out[o + 3] = 0;
  a.alive++;
  return h;
}

/** An anchor at a fixed world position. Returns its handle. Allocates only when the table grows. */
export function addWorldAnchor(a: Anchors, x: number, y: number, z: number): number {
  return newAnchor(a, 0, x, y, z);
}

/** An anchor that follows an instance, at (x, y, z) in the instance's local space. */
export function addInstanceAnchor(a: Anchors, instance: number, x: number, y: number, z: number): number {
  if (!(instance > 0)) fail('anchors: an instance anchor needs a live instance handle');
  return newAnchor(a, instance, x, y, z);
}

/** Moves a world anchor, or changes an instance anchor's local offset. No-op for a dead handle. */
export function setAnchorPosition(a: Anchors, anchor: number, x: number, y: number, z: number): void {
  const s = liveAnchor(a, anchor);
  if (s < 0) return;
  a.position[s * 3] = x; a.position[s * 3 + 1] = y; a.position[s * 3 + 2] = z;
}

/** Removes an anchor; its slot (and offset into `out`) may be reused by a later anchor. No-op for a dead handle. */
export function removeAnchor(a: Anchors, anchor: number): void {
  const s = liveAnchor(a, anchor);
  if (s < 0) return;
  a.handles[s] = 0;
  a.instance[s] = 0;
  a.out[s * ANCHOR_FIELDS + A_VISIBLE] = 0;
  a.free[a.freeTail] = s;
  a.freeTail = (a.freeTail + 1) % a.capacity;
  a.alive--;
}

export function isAnchorAlive(a: Anchors, anchor: number): boolean {
  return liveAnchor(a, anchor) >= 0;
}

/** Index of an anchor's first field in `out`, or −1 for a dead handle. */
export function anchorOffset(a: Anchors, anchor: number): number {
  const s = liveAnchor(a, anchor);
  return s < 0 ? -1 : s * ANCHOR_FIELDS;
}

/**
 * Projects every anchor (one loop, no allocation, no DOM). `cssWidth` and
 * `cssHeight` are the canvas's CSS size. Returns the number visible.
 */
export function projectAnchors(a: Anchors, camera: AnchorCamera, inst: AnchorInstances, cssWidth: number, cssHeight: number): number {
  // A scene with per-axis scale: the loop that stretches an instance anchor's offset (the same loop, with the ratios).
  if (inst.st !== undefined && inst.st !== null) return projectAnchorsStretched(a, camera, inst, inst.st.ratios, cssWidth, cssHeight);
  const m = camera.viewProj, v = camera.view, near = camera.near;
  const m0 = m[0], m1 = m[1], m3 = m[3], m4 = m[4], m5 = m[5], m7 = m[7], m8 = m[8], m9 = m[9], m11 = m[11], m12 = m[12], m13 = m[13], m15 = m[15];
  const m2 = m[2], m6 = m[6], m10 = m[10], m14 = m[14];
  const v2 = v[2], v6 = v[6], v10 = v[10], v14 = v[14];
  const hw = cssWidth * 0.5, hh = cssHeight * 0.5;
  const handles = a.handles, instance = a.instance, pos = a.position, out = a.out, tr = inst.transforms, live = inst.handles, mask = inst.slotMask;
  const slots = live.length;
  let visible = 0;
  for (let s = 1; s < a.count; s++) {
    const o = s * ANCHOR_FIELDS;
    if (handles[s] === 0) { out[o + 3] = 0; continue; }
    let x = pos[s * 3], y = pos[s * 3 + 1], z = pos[s * 3 + 2];
    const ih = instance[s];
    if (ih !== 0) {
      const slot = ih & mask;
      if (slot >= slots || live[slot] !== ih) { out[o + 3] = 0; continue; }
      // p + scale · rotate(q, offset)
      const b = slot * 8;
      const sc = tr[b + 3], qx = tr[b + 4], qy = tr[b + 5], qz = tr[b + 6], qw = tr[b + 7];
      const cx = 2 * (qy * z - qz * y), cy = 2 * (qz * x - qx * z), cz = 2 * (qx * y - qy * x);
      const rx = x + qw * cx + (qy * cz - qz * cy), ry = y + qw * cy + (qz * cx - qx * cz), rz = z + qw * cz + (qx * cy - qy * cx);
      x = tr[b] + sc * rx; y = tr[b + 1] + sc * ry; z = tr[b + 2] + sc * rz;
    }
    // View depth: −z in view space (the camera looks along −Z).
    const depth = -(v2 * x + v6 * y + v10 * z + v14);
    const cw = m3 * x + m7 * y + m11 * z + m15;
    // Clip z below 0 is beyond the far plane. Under perspective (infinite far plane) clip z is the near distance.
    const cz = m2 * x + m6 * y + m10 * z + m14;
    out[o + 2] = depth;
    if (!(depth > near) || !(cw > 0) || !(cz >= 0)) { out[o + 3] = 0; continue; }
    const iw = 1 / cw;
    const nx = (m0 * x + m4 * y + m8 * z + m12) * iw, ny = (m1 * x + m5 * y + m9 * z + m13) * iw;
    const px = (nx + 1) * hw, py = (1 - ny) * hh;
    out[o] = px; out[o + 1] = py;
    if (px >= 0 && px <= cssWidth && py >= 0 && py <= cssHeight) { out[o + 3] = 1; visible++; } else out[o + 3] = 0;
  }
  a.visible = visible;
  return visible;
}

/**
 * Projects 2D world anchors into canvas CSS pixels without allocating or reading the DOM.
 * Depth is zero. Instance anchors are hidden. The visibility margin is in CSS pixels.
 */
export function projectAnchors2D(
  a: Anchors, camera: AnchorCamera2D, cssWidth: number, cssHeight: number, pixelWidth: number, pixelHeight: number, margin = 0,
): number {
  const zoom = camera.zoom;
  // Keep the offsets local. Returning fractional coordinates from a call that V8 did not inline boxes each result.
  let x = cssWidth * 0.5 - camera.x * zoom;
  let y = cssHeight * 0.5 - camera.y * zoom;
  if (camera.pixelSnap) {
    if (pixelWidth !== 0 && cssWidth !== 0) {
      const ratio = pixelWidth / cssWidth, phase = camera.snapPhaseX ?? 0;
      x = (Math.round(x * ratio - phase) + phase) / ratio;
    }
    if (pixelHeight !== 0 && cssHeight !== 0) {
      const ratio = pixelHeight / cssHeight, phase = camera.snapPhaseY ?? 0;
      y = (Math.round(y * ratio - phase) + phase) / ratio;
    }
  }
  const right = cssWidth + margin, bottom = cssHeight + margin;
  const handles = a.handles, instance = a.instance, pos = a.position, out = a.out, count = a.count;
  let visible = 0;
  for (let s = 1; s < count; s++) {
    const o = s * ANCHOR_FIELDS;
    if (handles[s] === 0 || instance[s] !== 0) { out[o + A_VISIBLE] = 0; continue; }
    const px = pos[s * 3] * zoom + x;
    const py = pos[s * 3 + 1] * zoom + y;
    out[o + A_X] = px;
    out[o + A_Y] = py;
    out[o + A_DEPTH] = 0;
    const inside = px >= -margin && px <= right && py >= -margin && py <= bottom ? 1 : 0;
    out[o + A_VISIBLE] = inside;
    visible += inside;
  }
  a.visible = visible;
  return visible;
}

/**
 * projectAnchors in a scene with per-axis scale: an instance anchor's offset is multiplied by the slot's ratios before
 * the rotation and word 3 (ratios 1 for a slot without a per-axis scale, which leaves its result as projectAnchors gives
 * it), so it stays on the stretched or mirrored surface it was placed on.
 */
function projectAnchorsStretched(
  a: Anchors, camera: AnchorCamera, inst: AnchorInstances, ratios: Float32Array, cssWidth: number, cssHeight: number,
): number {
  const m = camera.viewProj, v = camera.view, near = camera.near;
  const m0 = m[0], m1 = m[1], m3 = m[3], m4 = m[4], m5 = m[5], m7 = m[7], m8 = m[8], m9 = m[9], m11 = m[11], m12 = m[12], m13 = m[13], m15 = m[15];
  const m2 = m[2], m6 = m[6], m10 = m[10], m14 = m[14];
  const v2 = v[2], v6 = v[6], v10 = v[10], v14 = v[14];
  const hw = cssWidth * 0.5, hh = cssHeight * 0.5;
  const handles = a.handles, instance = a.instance, pos = a.position, out = a.out, tr = inst.transforms, live = inst.handles, mask = inst.slotMask;
  const slots = live.length;
  let visible = 0;
  for (let s = 1; s < a.count; s++) {
    const o = s * ANCHOR_FIELDS;
    if (handles[s] === 0) { out[o + 3] = 0; continue; }
    let x = pos[s * 3], y = pos[s * 3 + 1], z = pos[s * 3 + 2];
    const ih = instance[s];
    if (ih !== 0) {
      const slot = ih & mask;
      if (slot >= slots || live[slot] !== ih) { out[o + 3] = 0; continue; }
      // p + scale · rotate(q, ratios ⊙ offset)
      const b = slot * 8, r = slot * 4;
      x *= ratios[r]; y *= ratios[r + 1]; z *= ratios[r + 2];
      const sc = tr[b + 3], qx = tr[b + 4], qy = tr[b + 5], qz = tr[b + 6], qw = tr[b + 7];
      const cx = 2 * (qy * z - qz * y), cy = 2 * (qz * x - qx * z), cz = 2 * (qx * y - qy * x);
      const rx = x + qw * cx + (qy * cz - qz * cy), ry = y + qw * cy + (qz * cx - qx * cz), rz = z + qw * cz + (qx * cy - qy * cx);
      x = tr[b] + sc * rx; y = tr[b + 1] + sc * ry; z = tr[b + 2] + sc * rz;
    }
    const depth = -(v2 * x + v6 * y + v10 * z + v14);
    const cw = m3 * x + m7 * y + m11 * z + m15;
    // Clip z below 0 is beyond the far plane. Under perspective (infinite far plane) clip z is the near distance.
    const cz = m2 * x + m6 * y + m10 * z + m14;
    out[o + 2] = depth;
    if (!(depth > near) || !(cw > 0) || !(cz >= 0)) { out[o + 3] = 0; continue; }
    const iw = 1 / cw;
    const nx = (m0 * x + m4 * y + m8 * z + m12) * iw, ny = (m1 * x + m5 * y + m9 * z + m13) * iw;
    const px = (nx + 1) * hw, py = (1 - ny) * hh;
    out[o] = px; out[o + 1] = py;
    if (px >= 0 && px <= cssWidth && py >= 0 && py <= cssHeight) { out[o + 3] = 1; visible++; } else out[o + 3] = 0;
  }
  a.visible = visible;
  return visible;
}

// ---- optional DOM helper ---------------------------------------------------

/** The part of an element the helper writes (an HTMLElement has this shape). */
export interface AnchorElement {
  readonly style: { transform: string; visibility: string };
}

export interface AnchorElements {
  readonly anchors: Anchors;
  /** Bound pairs. */
  readonly anchor: number[];
  readonly element: AnchorElement[];
  /** Last written x, y (CSS px) and visibility (−1: never written) per pair. */
  readonly lastX: Float64Array;
  readonly lastY: Float64Array;
  readonly lastVisible: Int8Array;
  count: number;
  /** A position changed by at most this many CSS pixels is not written again. */
  threshold: number;
  /** Style writes since creation (transform and visibility), for tests and stats. */
  writes: number;
}

export function createAnchorElements(anchors: Anchors, capacity = 64, threshold = 0.1): AnchorElements {
  return {
    anchors, anchor: [], element: [], lastX: new Float64Array(capacity), lastY: new Float64Array(capacity),
    lastVisible: new Int8Array(capacity).fill(-1), count: 0, threshold, writes: 0,
  };
}

/**
 * Moves `element` with the anchor: its top-left corner at the projected point
 * (centre it with an inner wrapper or a CSS translate of its own). The element
 * should be absolutely positioned at the canvas's top-left corner. Load time.
 */
export function bindAnchorElement(e: AnchorElements, anchor: number, element: AnchorElement): number {
  if (e.count >= e.lastX.length) fail('anchors: the element list is full (createAnchorElements capacity)');
  const i = e.count++;
  e.anchor[i] = anchor;
  e.element[i] = element;
  e.lastVisible[i] = -1;
  return i;
}

/** Re-points a bound element at another anchor (its next apply writes it). */
export function rebindAnchorElement(e: AnchorElements, index: number, anchor: number): void {
  e.anchor[index] = anchor;
  e.lastVisible[index] = -1;
}

/**
 * Writes the elements whose anchor moved by more than `threshold` CSS pixels
 * or changed visibility; nothing else touches the DOM. A dead anchor hides
 * its element. Returns the number of style writes. Each transform written is
 * a new string, so this allocates only when something moved.
 */
export function applyAnchorElements(e: AnchorElements): number {
  const a = e.anchors, out = a.out, thr = e.threshold;
  let writes = 0;
  for (let i = 0; i < e.count; i++) {
    const s = liveAnchor(a, e.anchor[i]);
    const o = s * ANCHOR_FIELDS;
    const vis = s >= 0 && out[o + 3] !== 0 ? 1 : 0;
    const el = e.element[i];
    if (vis !== e.lastVisible[i]) {
      el.style.visibility = vis ? 'visible' : 'hidden';
      e.lastVisible[i] = vis;
      writes++;
      if (vis) e.lastX[i] = NaN; // force the position write below
    }
    if (!vis) continue;
    const x = out[o], y = out[o + 1];
    if (Math.abs(x - e.lastX[i]) > thr || Math.abs(y - e.lastY[i]) > thr || e.lastX[i] !== e.lastX[i]) {
      el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
      e.lastX[i] = x; e.lastY[i] = y;
      writes++;
    }
  }
  e.writes += writes;
  return writes;
}
