// Scene queries: ray cast, shape cast, overlap and closest point.
//
// The broad-phase trees are walked with an explicit stack, candidates are
// tested exactly (analytic ray routines for every primitive, GJK for shape
// casts, overlaps and distances), and results go into caller-owned hit
// records, so queries can run every frame without allocating. Hit records,
// overlap lists and the filter name colliders and bodies by handle
// (src/core/handle.ts); the filter's bodies are decoded to slots once per
// query, and a hit's handles are read only when it becomes the best one.

import { fail } from '../core/assert.ts';
import type { AabbTree } from './broadphase.ts';
import { Convex, support } from './convex.ts';
import { gjk, GjkResult } from './gjk.ts';
import { SHAPE_BOX, SHAPE_CAPSULE, SHAPE_CYLINDER, SHAPE_HEIGHTFIELD, SHAPE_HULL, SHAPE_MESH, SHAPE_PLANE, SHAPE_SPHERE, type Shape } from './shapes.ts';
import { CF_SENSOR } from './store.ts';
import type { Body, World } from './world.ts';

/** Which colliders a query sees. Reuse one in frame code: an object literal is a new object each call. */
export class QueryFilter {
  // Kept as a signed 32-bit integer, which V8 holds unboxed: 0xffffffff in a field is a boxed number, copied on reads.
  #mask = -1;
  /**
   * Colliders whose category shares a bit with this mask are tested. A 32-bit mask, 0 to 0xffffffff; reads give it
   * back unsigned. It is an accessor, so a copy made with spread (`{ ...filter }`) leaves it out: set it again there.
   * @default 0xffffffff
   */
  get mask(): number { return this.#mask >>> 0; }
  set mask(v: number) { this.#mask = v | 0; }
  /**
   * A body whose colliders the query skips; null skips none, and a removed body skips nothing.
   * @default null
   */
  excludeBody: Body | null = null;
  /**
   * A second body to skip, as excludeBody.
   * @default null
   */
  excludeBody2: Body | null = null;
  /**
   * Whether sensor colliders are tested.
   * @default false
   */
  includeSensors = false;
  /**
   * Skip colliders of static bodies.
   * @default false
   */
  excludeStatic = false;
  /**
   * Skip colliders of dynamic bodies.
   * @default false
   */
  excludeDynamic = false;
  /** @internal The mask as useFilter reads it, a signed integer. */
  static _bits(f: QueryFilter): number { return f.#mask; }
}

/** Specify only the filter fields that differ from their defaults. */
export type QueryFilterOptions = Partial<QueryFilter>;

interface SegmentQuery {
  /** Start of the segment, world x, y, z in metres. */
  from: ArrayLike<number>;
  /** End of the segment, world x, y, z in metres. */
  to: ArrayLike<number>;
  /** Which colliders the query sees. @default every collider but sensors */
  filter?: QueryFilterOptions;
}

export interface RayCastOptions extends SegmentQuery {
  /** A hit record to fill and return instead of a new one. @default a new RayHit */
  out?: RayHit;
}

export interface ShapeCastOptions extends SegmentQuery {
  /** The convex shape swept from `from` to `to`. */
  shape: Shape;
  /** Turn of the shape, a unit quaternion x, y, z, w. @default [0, 0, 0, 1] */
  quaternion?: ArrayLike<number>;
  /** A hit record to fill and return instead of a new one. @default a new ShapeHit */
  out?: ShapeHit;
}

export interface OverlapShapeOptions {
  shape: Shape;
  position: ArrayLike<number>;
  /** Turn of the shape, a unit quaternion x, y, z, w. @default [0, 0, 0, 1] */
  quaternion?: ArrayLike<number>;
  filter?: QueryFilterOptions;
  /** Replaced in place with the bodies touched, each once. */
  out?: Body[];
}

export interface OverlapAabbOptions {
  min: ArrayLike<number>;
  max: ArrayLike<number>;
  filter?: QueryFilterOptions;
  /** Replaced in place with the bodies touched, each once. */
  out?: Body[];
}

export interface ClosestPointOptions {
  /** The point to search from, world x, y, z in metres. */
  point: ArrayLike<number>;
  /** How far to search, m, 0 or more. */
  maxDistance: number;
  /** Which colliders the query sees. @default every collider but sensors */
  filter?: QueryFilterOptions;
  /** A hit record to fill and return instead of a new one. @default a new PointHit */
  out?: PointHit;
}

export class RayHit {
  hit = false;
  /** Collider id of the hit (0 on a miss). */
  collider = 0;
  /** The body hit (null on a miss). */
  body: Body | null = null;
  /** Distance along the (unit) ray direction. */
  distance = 0;
  readonly point = new Float64Array(3);
  readonly normal = new Float64Array(3);
  /** Triangle index for meshes and heightfields, else −1. */
  triangle = -1;
}

export class ShapeHit {
  hit = false;
  /** Collider id of the hit (0 on a miss). */
  collider = 0;
  /** The body hit (null on a miss). */
  body: Body | null = null;
  /** Distance travelled along the unit direction before contact. */
  distance = 0;
  /** Contact point and normal (pointing from the hit collider towards the cast shape). */
  readonly point = new Float64Array(3);
  readonly normal = new Float64Array(3);
  /** True when the shape already overlapped at the start (distance 0). */
  startsOverlapping = false;
}

export class PointHit {
  hit = false;
  /** Collider id of the hit (0 on a miss). */
  collider = 0;
  /** The body hit (null on a miss). */
  body: Body | null = null;
  /** Distance from the query point to the surface (0 when inside). */
  distance = 0;
  readonly point = new Float64Array(3);
  /** Direction from the surface point to the query point. */
  readonly normal = new Float64Array(3);
  inside = false;
}

const DEFAULT_FILTER = new QueryFilter();
const stack = new Int32Array(256);
const proxy = new Convex();
const probe = new Convex();
const gr = new GjkResult();
const T = new Float64Array(16);
const rayDimensions = new Float64Array(4); // half X, half Y, half Z, radial rounding
const rayOut = new Float64Array(8); // t, nx, ny, nz, triangle
const seed = new Float64Array(3);

// The running query's filter, read once by useFilter: slots of the excluded bodies (−1: none), the mask, and the
// SKIP_* bits. passes() reads only these, as small integers and an Int32Array (all bits: −1): a filter's own fields,
// read per collider, came boxed (0xffffffff is no small integer for V8) once filters of several shapes had gone
// through.
// Queries do not nest (a filter has no callback and listeners run after the step), so one set serves.
let excludeA = -1, excludeB = -1, skip = 0;
const filterMask = new Int32Array(1);
const SKIP_SENSORS = 1, SKIP_STATIC = 2, SKIP_DYNAMIC = 4;

// A QueryFilter keeps its mask as a signed integer (−1 for all bits): its 0xffffffff in a plain field was boxed, and
// each query's read of it allocated (queries-alloc-probe.ts).
function useFilter(w: World, f: QueryFilterOptions): void {
  if (f instanceof QueryFilter) {
    excludeA = excludedSlot(w, f.excludeBody);
    excludeB = excludedSlot(w, f.excludeBody2);
    filterMask[0] = QueryFilter._bits(f);
    skip = skipBits(f.includeSensors, f.excludeStatic, f.excludeDynamic);
  } else {
    excludeA = excludedSlot(w, f.excludeBody);
    excludeB = excludedSlot(w, f.excludeBody2);
    filterMask[0] = f.mask ?? 0xffffffff;
    skip = skipBits(f.includeSensors, f.excludeStatic, f.excludeDynamic);
  }
}

function skipBits(sensors: boolean | undefined, noStatic: boolean | undefined, noDynamic: boolean | undefined): number {
  return (sensors ? 0 : SKIP_SENSORS) | (noStatic ? SKIP_STATIC : 0) | (noDynamic ? SKIP_DYNAMIC : 0);
}

function excludedSlot(w: World, b: Body | null | undefined): number {
  if (b == null) return -1;
  if (typeof b !== 'object') fail(`physics: a query filter's excludeBody takes the Body from createBody, not ${typeof b} ${String(b)}`);
  return b.world === w && b.alive ? b.slot : -1;
}

function passes(w: World, c: number): boolean {
  const C = w.colliders;
  if (!C.live[c]) return false;
  if ((C.category[c] & filterMask[0]) === 0) return false;
  if ((skip & SKIP_SENSORS) !== 0 && (C.flags[c] & CF_SENSOR)) return false;
  const b = C.body[c];
  if (b === excludeA || b === excludeB) return false;
  const t = w.bodies.type[b];
  if ((skip & SKIP_STATIC) !== 0 && t === 0) return false;
  if ((skip & SKIP_DYNAMIC) !== 0 && t === 2) return false;
  return true;
}

// ---- ray casts -------------------------------------------------------------------

/** First distance along a local unit ray through the solid used for displacement. */
export function rayDisplacedShape(s: Shape, ray: Float64Array, distance: Float64Array): boolean {
  T.set(ray);
  T[6] = Infinity;
  const hit = rayCore(s, s.type === SHAPE_BOX || s.type === SHAPE_CYLINDER);
  if (hit) distance[0] = rayOut[0];
  return hit;
}

/** Dimensions travel in scratch storage where the query runs in the solver. */
function rayCore(s: Shape, useOuter: boolean): boolean {
  const r = useOuter ? s.radius : 0;
  rayDimensions[0] = s.hx + r; rayDimensions[1] = s.hy + r; rayDimensions[2] = s.hz + r; rayDimensions[3] = s.radius;
  switch (s.type) {
    case SHAPE_SPHERE: return raySphere();
    case SHAPE_CAPSULE: return rayCapsule();
    case SHAPE_BOX: return rayBox();
    case SHAPE_CYLINDER: return rayCylinder();
    case SHAPE_HULL: return rayHull(s);
    default: return false;
  }
}

/**
 * Exact ray against one collider in world space (origin o, unit direction d, up to the distance the caller wrote to
 * T[6]: a double passed to a call is boxed). Writes t, normal and triangle into rayOut; returns true on hit.
 */
function rayCollider(w: World, c: number, o: Float64Array, d: Float64Array): boolean {
  const C = w.colliders, s = w.shapes[C.shape[c]];
  const m = C.worldMat, mo = 9 * c, P = C.worldPos, po = 3 * c;
  // Local ray: Rᵀ(o − p), Rᵀd.
  const rx = o[0] - P[po], ry = o[1] - P[po + 1], rz = o[2] - P[po + 2];
  const ox = m[mo] * rx + m[mo + 3] * ry + m[mo + 6] * rz, oy = m[mo + 1] * rx + m[mo + 4] * ry + m[mo + 7] * rz, oz = m[mo + 2] * rx + m[mo + 5] * ry + m[mo + 8] * rz;
  const dx = m[mo] * d[0] + m[mo + 3] * d[1] + m[mo + 6] * d[2], dy = m[mo + 1] * d[0] + m[mo + 4] * d[1] + m[mo + 7] * d[2], dz = m[mo + 2] * d[0] + m[mo + 5] * d[1] + m[mo + 8] * d[2];
  T[0] = ox; T[1] = oy; T[2] = oz; T[3] = dx; T[4] = dy; T[5] = dz;
  let ok = false;
  rayOut[4] = -1;
  switch (s.type) {
    case SHAPE_BOX:
    case SHAPE_CYLINDER:
    case SHAPE_HULL: ok = s.radius === 0 ? rayCore(s, false) : rayRounded(w, c, o, d); break;
    case SHAPE_PLANE: ok = rayPlane(s); break;
    case SHAPE_MESH: case SHAPE_HEIGHTFIELD: ok = s.triangles!.ray(s, T, rayOut); break;
    default: ok = rayCore(s, false); break;
  }
  if (!ok) return false;
  if (s.type !== SHAPE_BOX && s.type !== SHAPE_CYLINDER && s.type !== SHAPE_HULL || s.radius === 0) {
    // Local normal back to world (rounded shapes already wrote world normals).
    const nx = rayOut[1], ny = rayOut[2], nz = rayOut[3];
    rayOut[1] = m[mo] * nx + m[mo + 1] * ny + m[mo + 2] * nz;
    rayOut[2] = m[mo + 3] * nx + m[mo + 4] * ny + m[mo + 5] * nz;
    rayOut[3] = m[mo + 6] * nx + m[mo + 7] * ny + m[mo + 8] * nz;
  }
  return true;
}

/**
 * Whether the hit a shape wrote to rayOut (t, normal) lies within [0, T[6]]. The shapes write it there themselves:
 * the doubles passed to a helper that is not inlined would each be boxed.
 */
function hitWithin(): boolean {
  const t = rayOut[0];
  return t >= 0 && t <= T[6];
}

function raySphere(): boolean {
  const r = rayDimensions[3];
  const ox = T[0], oy = T[1], oz = T[2], dx = T[3], dy = T[4], dz = T[5];
  const b = ox * dx + oy * dy + oz * dz, c = ox * ox + oy * oy + oz * oz - r * r;
  if (c <= 0) { const l = Math.sqrt(ox * ox + oy * oy + oz * oz) || 1; rayOut[0] = 0; rayOut[1] = -dx; rayOut[2] = -dy; rayOut[3] = -dz; return hitWithin() && (l > 0); }
  const disc = b * b - c;
  if (disc < 0 || b > 0) return false;
  const t = -b - Math.sqrt(disc);
  rayOut[0] = t; rayOut[1] = (ox + dx * t) / r; rayOut[2] = (oy + dy * t) / r; rayOut[3] = (oz + dz * t) / r;
  return hitWithin();
}

function rayBox(): boolean {
  const hx = rayDimensions[0], hy = rayDimensions[1], hz = rayDimensions[2];
  const o0 = T[0], o1 = T[1], o2 = T[2], d0 = T[3], d1 = T[4], d2 = T[5];
  if (o0 >= -hx && o0 <= hx && o1 >= -hy && o1 <= hy && o2 >= -hz && o2 <= hz) { rayOut[0] = 0; rayOut[1] = -d0; rayOut[2] = -d1; rayOut[3] = -d2; return hitWithin(); }
  let tmin = 0, tmax = T[6], axis = -1, sign = 0;
  for (let i = 0; i < 3; i++) {
    const o = i === 0 ? o0 : i === 1 ? o1 : o2, dd = i === 0 ? d0 : i === 1 ? d1 : d2, h = i === 0 ? hx : i === 1 ? hy : hz;
    if (dd === 0) { if (o < -h || o > h) return false; continue; }
    const inv = 1 / dd;
    let t0 = (-h - o) * inv, t1 = (h - o) * inv, s = -1;
    if (t0 > t1) { const t = t0; t0 = t1; t1 = t; s = 1; }
    if (t0 > tmin) { tmin = t0; axis = i; sign = s; }
    if (t1 < tmax) tmax = t1;
    if (tmin > tmax) return false;
  }
  if (axis < 0) return false;
  rayOut[0] = tmin; rayOut[1] = axis === 0 ? sign : 0; rayOut[2] = axis === 1 ? sign : 0; rayOut[3] = axis === 2 ? sign : 0;
  return hitWithin();
}

/** Writes the entry distance to T[7], or −1 for a miss against the infinite cylinder. */
function rayInfiniteCylinder(radiusIndex: number): void {
  const r = rayDimensions[radiusIndex];
  const ox = T[0], oz = T[2], dx = T[3], dz = T[5];
  const a = dx * dx + dz * dz;
  if (a < 1e-20) { T[7] = -1; return; }
  const b = ox * dx + oz * dz, c = ox * ox + oz * oz - r * r;
  const disc = b * b - a * c;
  T[7] = disc < 0 ? -1 : (-b - Math.sqrt(disc)) / a;
}

function rayCylinder(): boolean {
  const r = rayDimensions[0], h = rayDimensions[1];
  const ox = T[0], oy = T[1], oz = T[2], dx = T[3], dy = T[4], dz = T[5];
  if (oy >= -h && oy <= h && ox * ox + oz * oz <= r * r) { rayOut[0] = 0; rayOut[1] = -dx; rayOut[2] = -dy; rayOut[3] = -dz; return hitWithin(); }
  let best = Infinity, nx = 0, ny = 0, nz = 0;
  rayInfiniteCylinder(0);
  const ts = T[7];
  if (ts >= 0) {
    const y = oy + dy * ts;
    if (y >= -h && y <= h) { best = ts; nx = (ox + dx * ts) / r; ny = 0; nz = (oz + dz * ts) / r; }
  }
  if (dy !== 0) {
    for (let k = 0; k < 2; k++) {
      const yc = k === 0 ? h : -h;
      const t = (yc - oy) / dy;
      if (t < 0 || t >= best) continue;
      if ((k === 0 && dy > 0) || (k === 1 && dy < 0)) continue;
      const x = ox + dx * t, z = oz + dz * t;
      if (x * x + z * z <= r * r) { best = t; nx = 0; ny = k === 0 ? 1 : -1; nz = 0; }
    }
  }
  if (best === Infinity) return false;
  rayOut[0] = best; rayOut[1] = nx; rayOut[2] = ny; rayOut[3] = nz;
  return hitWithin();
}

function rayCapsule(): boolean {
  const h = rayDimensions[1], r = rayDimensions[3];
  const ox = T[0], oy = T[1], oz = T[2], dx = T[3], dy = T[4], dz = T[5];
  // Inside?
  const cy = oy > h ? h : oy < -h ? -h : oy;
  if (ox * ox + (oy - cy) * (oy - cy) + oz * oz <= r * r) { rayOut[0] = 0; rayOut[1] = -dx; rayOut[2] = -dy; rayOut[3] = -dz; return hitWithin(); }
  let best = Infinity, nx = 0, ny = 0, nz = 0;
  rayInfiniteCylinder(3);
  const ts = T[7];
  if (ts >= 0) {
    const y = oy + dy * ts;
    if (y >= -h && y <= h) { best = ts; nx = (ox + dx * ts) / r; ny = 0; nz = (oz + dz * ts) / r; }
  }
  for (let k = 0; k < 2; k++) {
    const sy = k === 0 ? h : -h;
    const px = ox, py = oy - sy, pz = oz;
    const b = px * dx + py * dy + pz * dz, c = px * px + py * py + pz * pz - r * r;
    const disc = b * b - c;
    if (disc < 0 || b > 0) continue;
    const t = -b - Math.sqrt(disc);
    if (t >= 0 && t < best) {
      const hy = py + dy * t;
      // Only the outer hemisphere counts.
      if ((k === 0 && hy >= 0) || (k === 1 && hy <= 0)) { best = t; nx = (px + dx * t) / r; ny = hy / r; nz = (pz + dz * t) / r; }
    }
  }
  if (best === Infinity) return false;
  rayOut[0] = best; rayOut[1] = nx; rayOut[2] = ny; rayOut[3] = nz;
  return hitWithin();
}

function rayHull(s: Shape): boolean {
  const h = s.hull!, P = h.planes;
  const ox = T[0], oy = T[1], oz = T[2], dx = T[3], dy = T[4], dz = T[5];
  let tmin = 0, tmax = T[6], face = -1;
  for (let f = 0; f < h.faceCount; f++) {
    const nx = P[4 * f], ny = P[4 * f + 1], nz = P[4 * f + 2], dd = P[4 * f + 3];
    const num = dd - (nx * ox + ny * oy + nz * oz);
    const den = nx * dx + ny * dy + nz * dz;
    if (den === 0) { if (num < 0) return false; continue; }
    const t = num / den;
    if (den < 0) { if (t > tmin) { tmin = t; face = f; } }
    else if (t < tmax) tmax = t;
    if (tmin > tmax) return false;
  }
  if (face < 0) { rayOut[0] = 0; rayOut[1] = -dx; rayOut[2] = -dy; rayOut[3] = -dz; return hitWithin(); }
  rayOut[0] = tmin; rayOut[1] = P[4 * face]; rayOut[2] = P[4 * face + 1]; rayOut[3] = P[4 * face + 2];
  return hitWithin();
}

function rayPlane(s: Shape): boolean {
  const n = s.plane;
  const ox = T[0], oy = T[1], oz = T[2], dx = T[3], dy = T[4], dz = T[5];
  const dist = n[0] * ox + n[1] * oy + n[2] * oz - n[3];
  if (dist <= 0) { rayOut[0] = 0; rayOut[1] = n[0]; rayOut[2] = n[1]; rayOut[3] = n[2]; return hitWithin(); }
  const den = n[0] * dx + n[1] * dy + n[2] * dz;
  if (den >= 0) return false;
  rayOut[0] = -dist / den; rayOut[1] = n[0]; rayOut[2] = n[1]; rayOut[3] = n[2];
  return hitWithin();
}

/** Rounded shapes: conservative advancement of a point against the shape (GJK distance). */
function rayRounded(w: World, c: number, o: Float64Array, d: Float64Array): boolean {
  const maxT = T[6];
  w.setProxy(proxy, c);
  probe.type = SHAPE_SPHERE; probe.radius = 0; probe.hull = null;
  probe.m[0] = 1; probe.m[1] = 0; probe.m[2] = 0; probe.m[3] = 0; probe.m[4] = 1; probe.m[5] = 0; probe.m[6] = 0; probe.m[7] = 0; probe.m[8] = 1;
  let t = 0;
  const tol = 1e-7 + 1e-6 * proxy.radius;
  for (let it = 0; it < 64; it++) {
    probe.p[0] = o[0] + d[0] * t; probe.p[1] = o[1] + d[1] * t; probe.p[2] = o[2] + d[2] * t;
    seed[0] = probe.p[0] - proxy.p[0]; seed[1] = probe.p[1] - proxy.p[1]; seed[2] = probe.p[2] - proxy.p[2];
    gjk(proxy, probe, seed, 0, gr);
    const dist = gr.distance - proxy.radius;
    if (dist <= tol) {
      // Normal: from the core towards the point.
      let nx = gr.n[0], ny = gr.n[1], nz = gr.n[2];
      if (gr.distance === 0) { nx = -d[0]; ny = -d[1]; nz = -d[2]; }
      if (t > maxT) return false;
      rayOut[0] = t; rayOut[1] = nx; rayOut[2] = ny; rayOut[3] = nz;
      return true;
    }
    // Advance to the separating plane, using the ray speed along its normal.
    // The inflated shape is wholly beyond that plane, so this cannot step over a hit.
    const closing = -(gr.n[0] * d[0] + gr.n[1] * d[1] + gr.n[2] * d[2]);
    if (!(closing > 0)) return false;
    t += dist / closing;
    if (t > maxT) return false;
  }
  return false;
}

const dirU = new Float64Array(3);
const orig = new Float64Array(3);
/** The nearest ray hit so far: kept here, not passed or returned, since a double crossing a call is boxed. */
const rayBest = new Float64Array(1);

/**
 * The numbers of the next query, for per-frame callers inside the engine: a double passed to a call that is not
 * inlined is boxed, so a probe that computes its queries writes them here. rayCastArgs reads origin xyz, direction xyz
 * (any length) and the distance to search; closestPointArgs a point and the distance; overlapAabbArgs a box's
 * minimum and maximum. Metres.
 */
export const rayArgs = new Float64Array(7);

/**
 * Closest hit of the ray o + t·dir (dir need not be unit; distance is in
 * metres) up to maxDistance. Returns hit.hit.
 */
export function rayCast(w: World, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDistance: number | undefined, hit: RayHit, filter: QueryFilterOptions | null = null): boolean {
  rayArgs[0] = ox; rayArgs[1] = oy; rayArgs[2] = oz; rayArgs[3] = dx; rayArgs[4] = dy; rayArgs[5] = dz;
  rayArgs[6] = maxDistance ?? Math.sqrt(dx * dx + dy * dy + dz * dz);
  return rayCastArgs(w, hit, filter);
}

/** rayCast of the ray in rayArgs. */
export function rayCastArgs(w: World, hit: RayHit, filter: QueryFilterOptions | null = null): boolean {
  const f = filter ?? DEFAULT_FILTER;
  useFilter(w, f);
  hit.hit = false; hit.body = null; hit.collider = 0; hit.triangle = -1;
  const dx = rayArgs[3], dy = rayArgs[4], dz = rayArgs[5];
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(l > 0)) return false;
  dirU[0] = dx / l; dirU[1] = dy / l; dirU[2] = dz / l;
  orig[0] = rayArgs[0]; orig[1] = rayArgs[1]; orig[2] = rayArgs[2];
  rayBest[0] = rayArgs[6];
  rayTree(w, w.staticTree, hit);
  rayTree(w, w.movingTree, hit);
  return hit.hit;
}

function rayTree(w: World, tree: AabbTree, hit: RayHit): void {
  const root = tree.root;
  if (root < 0) return;
  let best = rayBest[0];
  const bx = tree.box, c1 = tree.child1, c2 = tree.child2;
  const ox = orig[0], oy = orig[1], oz = orig[2], dx = dirU[0], dy = dirU[1], dz = dirU[2];
  // 1 / 0 is ±Infinity, and an axis the ray does not move along takes its own branch below. (A conditional with an
  // Infinity constant here would box each reciprocal.)
  const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
  let sp = 0;
  stack[sp++] = root;
  while (sp > 0) {
    const n = stack[--sp], o = 6 * n;
    // Slab test against the node box up to the best distance so far.
    let t0 = 0, t1 = best;
    let a = (bx[o] - ox) * ix, b = (bx[o + 3] - ox) * ix;
    if (dx === 0) { if (ox < bx[o] || ox > bx[o + 3]) continue; } else { if (a > b) { const t = a; a = b; b = t; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
    a = (bx[o + 1] - oy) * iy; b = (bx[o + 4] - oy) * iy;
    if (dy === 0) { if (oy < bx[o + 1] || oy > bx[o + 4]) continue; } else { if (a > b) { const t = a; a = b; b = t; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
    a = (bx[o + 2] - oz) * iz; b = (bx[o + 5] - oz) * iz;
    if (dz === 0) { if (oz < bx[o + 2] || oz > bx[o + 5]) continue; } else { if (a > b) { const t = a; a = b; b = t; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
    if (t0 > t1) continue;
    if (c1[n] < 0) {
      const c = tree.data[n];
      if (!passes(w, c)) continue;
      T[6] = best;
      if (rayCollider(w, c, orig, dirU)) {
        const t = rayOut[0];
        if (t <= best) {
          best = t;
          hit.hit = true; hit.collider = w.colliders.handle[c]; hit.body = w._objs[w.colliders.body[c]]; hit.distance = t; hit.triangle = rayOut[4];
          hit.point[0] = ox + dx * t; hit.point[1] = oy + dy * t; hit.point[2] = oz + dz * t;
          const nl = Math.sqrt(rayOut[1] * rayOut[1] + rayOut[2] * rayOut[2] + rayOut[3] * rayOut[3]) || 1;
          hit.normal[0] = rayOut[1] / nl; hit.normal[1] = rayOut[2] / nl; hit.normal[2] = rayOut[3] / nl;
        }
      }
    } else if (sp + 2 <= stack.length) {
      stack[sp++] = c1[n]; stack[sp++] = c2[n];
    }
  }
  rayBest[0] = best;
}

/** Tests one collider (handle) against a ray without the broad phase; false for a dead handle. */
export function rayCastCollider(w: World, collider: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDistance: number, hit: RayHit): boolean {
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
  hit.hit = false; hit.body = null; hit.collider = 0; hit.triangle = -1;
  const c = w.colliderSlotOf(collider);
  if (!(l > 0) || c < 0) return false;
  dirU[0] = dx / l; dirU[1] = dy / l; dirU[2] = dz / l;
  orig[0] = ox; orig[1] = oy; orig[2] = oz;
  T[6] = maxDistance;
  if (!rayCollider(w, c, orig, dirU)) return false;
  const t = rayOut[0];
  hit.hit = true; hit.collider = collider; hit.body = w._objs[w.colliders.body[c]]; hit.distance = t; hit.triangle = rayOut[4];
  hit.point[0] = ox + dirU[0] * t; hit.point[1] = oy + dirU[1] * t; hit.point[2] = oz + dirU[2] * t;
  const nl = Math.sqrt(rayOut[1] * rayOut[1] + rayOut[2] * rayOut[2] + rayOut[3] * rayOut[3]) || 1;
  hit.normal[0] = rayOut[1] / nl; hit.normal[1] = rayOut[2] / nl; hit.normal[2] = rayOut[3] / nl;
  return true;
}

// ---- shape queries ------------------------------------------------------------------

const shapeMat = new Float64Array(9);
// Keep the nearest distance unboxed across triangle queries, as for rayBest.
const queryBest = new Float64Array(1);
const triangleArgs = new Float64Array(14);
const triangleResult = new Float64Array(9);
const shapeAabb = new Float64Array(6);
/** The box a query hands the trees. */
const queryBox = new Float64Array(6);

/** Loads a free-standing shape at (position, rotation) into the probe proxy and its world box. */
function setProbe(s: Shape, p: ArrayLike<number>, q: ArrayLike<number>): void {
  probe.setShape(s);
  const x = q[0], y = q[1], z = q[2], ww = q[3];
  shapeMat[0] = 1 - 2 * (y * y + z * z); shapeMat[1] = 2 * (x * y - ww * z); shapeMat[2] = 2 * (x * z + ww * y);
  shapeMat[3] = 2 * (x * y + ww * z); shapeMat[4] = 1 - 2 * (x * x + z * z); shapeMat[5] = 2 * (y * z - ww * x);
  shapeMat[6] = 2 * (x * z - ww * y); shapeMat[7] = 2 * (y * z + ww * x); shapeMat[8] = 1 - 2 * (x * x + y * y);
  probe.setTransform(p, 0, shapeMat, 0);
  const lb = s.localAabb;
  const lcx = (lb[0] + lb[3]) * 0.5, lcy = (lb[1] + lb[4]) * 0.5, lcz = (lb[2] + lb[5]) * 0.5;
  const lex = (lb[3] - lb[0]) * 0.5, ley = (lb[4] - lb[1]) * 0.5, lez = (lb[5] - lb[2]) * 0.5;
  const m = shapeMat;
  for (let r = 0; r < 3; r++) {
    const c = p[r] + m[3 * r] * lcx + m[3 * r + 1] * lcy + m[3 * r + 2] * lcz;
    const e = Math.abs(m[3 * r]) * lex + Math.abs(m[3 * r + 1]) * ley + Math.abs(m[3 * r + 2]) * lez;
    shapeAabb[r] = c - e; shapeAabb[3 + r] = c + e;
  }
}

/** Signed distance between the probe and collider c (via GJK on cores). Writes gr. */
function probeDistance(w: World, c: number): number {
  w.setProxy(proxy, c);
  seed[0] = proxy.p[0] - probe.p[0]; seed[1] = proxy.p[1] - probe.p[1]; seed[2] = proxy.p[2] - probe.p[2];
  gjk(probe, proxy, seed, 0, gr);
  return gr.distance - probe.radius - proxy.radius;
}

/**
 * Colliders overlapping a convex shape at the given pose (touching counts).
 * Writes collider handles to out and returns the count (at most out.length).
 * Meshes and heightfields are tested triangle by triangle.
 */
export function overlapShape(w: World, cand: Int32Array, s: Shape, position: ArrayLike<number>, rotation: ArrayLike<number>, out: Int32Array | number[], filter: QueryFilterOptions | null = null): number {
  if (!s.isConvex) fail('physics: overlapShape needs a convex shape');
  const f = filter ?? DEFAULT_FILTER;
  useFilter(w, f);
  setProbe(s, position, rotation);
  const a = shapeAabb;
  const limit = Array.isArray(out) ? Infinity : out.length;
  let n = 0;
  for (let ti = 0; ti < 2; ti++) {
    const tree = ti === 0 ? w.staticTree : w.movingTree;
    const end = tree.query(a, 0, cand, 0);
    for (let i = 0; i < end && n < limit; i++) {
      const c = tree.data[cand[i]];
      if (!passes(w, c)) continue;
      const cs = w.shapes[w.colliders.shape[c]];
      let hitIt = false;
      if (cs.type === SHAPE_PLANE) {
        w.setProxy(proxy, c);
        const nx = proxy.triN[0], ny = proxy.triN[1], nz = proxy.triN[2];
        seed[0] = -nx; seed[1] = -ny; seed[2] = -nz;
        support(probe, seed, 0, T, 0);
        hitIt = nx * T[0] + ny * T[1] + nz * T[2] - probe.radius <= proxy.hx;
      } else if (cs.type === SHAPE_MESH || cs.type === SHAPE_HEIGHTFIELD) {
        hitIt = cs.triangles!.overlap(w, c, cs, probe, shapeAabb);
      } else hitIt = probeDistance(w, c) <= 0;
      if (hitIt) out[n++] = w.colliders.handle[c];
    }
  }
  if (Array.isArray(out)) out.length = n;
  return n;
}

/** Colliders whose (tight) boxes overlap the box: their handles to out; returns the count. */
export function overlapAabb(w: World, cand: Int32Array, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, out: Int32Array | number[], filter: QueryFilterOptions | null = null): number {
  rayArgs[0] = minX; rayArgs[1] = minY; rayArgs[2] = minZ; rayArgs[3] = maxX; rayArgs[4] = maxY; rayArgs[5] = maxZ;
  return overlapAabbArgs(w, cand, out, filter);
}

/** overlapAabb of the box in rayArgs. */
export function overlapAabbArgs(w: World, cand: Int32Array, out: Int32Array | number[], filter: QueryFilterOptions | null = null): number {
  const f = filter ?? DEFAULT_FILTER, A = w.colliders.aabb;
  useFilter(w, f);
  for (let k = 0; k < 6; k++) queryBox[k] = rayArgs[k];
  const minX = queryBox[0], minY = queryBox[1], minZ = queryBox[2], maxX = queryBox[3], maxY = queryBox[4], maxZ = queryBox[5];
  const limit = Array.isArray(out) ? Infinity : out.length;
  let n = 0;
  for (let ti = 0; ti < 2; ti++) {
    const tree = ti === 0 ? w.staticTree : w.movingTree;
    const end = tree.query(queryBox, 0, cand, 0);
    for (let i = 0; i < end && n < limit; i++) {
      const c = tree.data[cand[i]];
      if (!passes(w, c)) continue;
      const o = 6 * c;
      if (A[o] <= maxX && A[o + 3] >= minX && A[o + 1] <= maxY && A[o + 4] >= minY && A[o + 2] <= maxZ && A[o + 5] >= minZ) out[n++] = w.colliders.handle[c];
    }
  }
  if (Array.isArray(out)) out.length = n;
  return n;
}

/**
 * Sweeps a convex shape from `position` along `direction` up to maxDistance
 * (conservative advancement on GJK distances; rotation stays fixed). Meshes,
 * heightfields and planes are swept against triangle by triangle / exactly.
 */
export function shapeCast(w: World, cand: Int32Array, s: Shape, position: ArrayLike<number>, rotation: ArrayLike<number>, dx: number, dy: number, dz: number, maxDistance: number | undefined, hit: ShapeHit, filter: QueryFilterOptions | null = null): boolean {
  if (!s.isConvex) fail('physics: shapeCast needs a convex shape');
  const f = filter ?? DEFAULT_FILTER;
  useFilter(w, f);
  hit.hit = false; hit.body = null; hit.collider = 0; hit.startsOverlapping = false;
  const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(l > 0)) return false;
  maxDistance ??= l;
  const ux = dx / l, uy = dy / l, uz = dz / l;
  setProbe(s, position, rotation);
  const sx = probe.p[0], sy = probe.p[1], sz = probe.p[2];
  // Swept box.
  const a0 = shapeAabb[0] + Math.min(0, ux * maxDistance), a1 = shapeAabb[1] + Math.min(0, uy * maxDistance), a2 = shapeAabb[2] + Math.min(0, uz * maxDistance);
  const a3 = shapeAabb[3] + Math.max(0, ux * maxDistance), a4 = shapeAabb[4] + Math.max(0, uy * maxDistance), a5 = shapeAabb[5] + Math.max(0, uz * maxDistance);
  queryBox[0] = a0; queryBox[1] = a1; queryBox[2] = a2; queryBox[3] = a3; queryBox[4] = a4; queryBox[5] = a5;
  queryBest[0] = maxDistance;
  const tol = 1e-6 + 1e-4 * s.boundingRadius;
  for (let ti = 0; ti < 2; ti++) {
    const tree = ti === 0 ? w.staticTree : w.movingTree;
    const end = tree.query(queryBox, 0, cand, 0);
    for (let i = 0; i < end; i++) {
      const c = tree.data[cand[i]];
      if (!passes(w, c)) continue;
      const cs = w.shapes[w.colliders.shape[c]];
      let t = 0, nx = 0, ny = 0, nz = 0, found = false, startIn = false;
      if (cs.type === SHAPE_PLANE) {
        w.setProxy(proxy, c);
        const pnx = proxy.triN[0], pny = proxy.triN[1], pnz = proxy.triN[2];
        seed[0] = -pnx; seed[1] = -pny; seed[2] = -pnz;
        probe.p[0] = sx; probe.p[1] = sy; probe.p[2] = sz;
        support(probe, seed, 0, T, 0);
        const gap = pnx * T[0] + pny * T[1] + pnz * T[2] - probe.radius - proxy.hx;
        const den = pnx * ux + pny * uy + pnz * uz;
        if (gap <= 0) { t = 0; found = true; startIn = true; }
        else if (den < 0) { t = -gap / den; found = t <= queryBest[0]; }
        nx = pnx; ny = pny; nz = pnz;
        if (found) {
          // Project the translated core support onto the plane, including for a cast that starts inside.
          const height = gap + probe.radius + den * t;
          hit.point[0] = T[0] + ux * t - nx * height;
          hit.point[1] = T[1] + uy * t - ny * height;
          hit.point[2] = T[2] + uz * t - nz * height;
        }
      } else if (cs.type === SHAPE_MESH || cs.type === SHAPE_HEIGHTFIELD) {
        const a = triangleArgs, r = triangleResult;
        a[0] = sx; a[1] = sy; a[2] = sz;
        a[3] = ux; a[4] = uy; a[5] = uz; a[6] = queryBest[0]; a[7] = tol;
        a.set(shapeAabb, 8);
        if (!cs.triangles!.sweep(w, c, cs, probe, a, r)) continue;
        found = true; t = r[0]; nx = r[1]; ny = r[2]; nz = r[3]; startIn = r[7] !== 0;
        hit.point[0] = r[4]; hit.point[1] = r[5]; hit.point[2] = r[6];
      } else {
        t = 0;
        for (let it = 0; it < 64; it++) {
          probe.p[0] = sx + ux * t; probe.p[1] = sy + uy * t; probe.p[2] = sz + uz * t;
          const dist = probeDistance(w, c);
          if (dist <= tol) {
            found = true; startIn = it === 0 && dist <= 0;
            // Normal from the collider towards the probe: −(A→B with A = probe).
            nx = -gr.n[0]; ny = -gr.n[1]; nz = -gr.n[2];
            if (gr.distance === 0) { nx = -ux; ny = -uy; nz = -uz; }
            hit.point[0] = gr.pb[0] + nx * proxy.radius; hit.point[1] = gr.pb[1] + ny * proxy.radius; hit.point[2] = gr.pb[2] + nz * proxy.radius;
            break;
          }
          const closing = gr.n[0] * ux + gr.n[1] * uy + gr.n[2] * uz;
          if (closing <= 1e-9) break;
          t += dist / closing;
          if (t > queryBest[0]) break;
        }
      }
      if (found && t <= queryBest[0]) {
        queryBest[0] = t;
        hit.hit = true; hit.collider = w.colliders.handle[c]; hit.body = w._objs[w.colliders.body[c]]; hit.distance = t; hit.startsOverlapping = startIn;
        const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        hit.normal[0] = nx / nl; hit.normal[1] = ny / nl; hit.normal[2] = nz / nl;
      }
    }
  }
  return hit.hit;
}

/**
 * Closest collider surface point to (x, y, z) within maxDistance. Points
 * inside a convex collider report distance 0 and inside = true.
 */
export function closestPoint(w: World, cand: Int32Array, x: number, y: number, z: number, maxDistance: number, hit: PointHit, filter: QueryFilterOptions | null = null): boolean {
  rayArgs[0] = x; rayArgs[1] = y; rayArgs[2] = z; rayArgs[3] = maxDistance;
  return closestPointArgs(w, cand, hit, filter);
}

/** closestPoint of the point and distance in rayArgs. */
export function closestPointArgs(w: World, cand: Int32Array, hit: PointHit, filter: QueryFilterOptions | null = null): boolean {
  const x = rayArgs[0], y = rayArgs[1], z = rayArgs[2], maxDistance = rayArgs[3];
  const f = filter ?? DEFAULT_FILTER;
  useFilter(w, f);
  hit.hit = false; hit.body = null; hit.collider = 0; hit.inside = false;
  probe.type = SHAPE_SPHERE; probe.radius = 0; probe.hull = null;
  probe.m[0] = 1; probe.m[1] = 0; probe.m[2] = 0; probe.m[3] = 0; probe.m[4] = 1; probe.m[5] = 0; probe.m[6] = 0; probe.m[7] = 0; probe.m[8] = 1;
  queryBox[0] = x - maxDistance; queryBox[1] = y - maxDistance; queryBox[2] = z - maxDistance;
  queryBox[3] = x + maxDistance; queryBox[4] = y + maxDistance; queryBox[5] = z + maxDistance;
  queryBest[0] = maxDistance;
  for (let ti = 0; ti < 2; ti++) {
    const tree = ti === 0 ? w.staticTree : w.movingTree;
    const end = tree.query(queryBox, 0, cand, 0);
    for (let i = 0; i < end; i++) {
      const c = tree.data[cand[i]];
      if (!passes(w, c)) continue;
      const cs = w.shapes[w.colliders.shape[c]];
      if (cs.type === SHAPE_MESH || cs.type === SHAPE_HEIGHTFIELD) {
        const a = triangleArgs, r = triangleResult;
        a[0] = x; a[1] = y; a[2] = z; a[3] = queryBest[0];
        if (!cs.triangles!.closest(w, c, cs, a, r)) continue;
        queryBest[0] = r[0];
        hit.hit = true; hit.collider = w.colliders.handle[c]; hit.body = w._objs[w.colliders.body[c]];
        hit.distance = queryBest[0]; hit.inside = false;
        hit.point[0] = r[1]; hit.point[1] = r[2]; hit.point[2] = r[3];
        hit.normal[0] = r[4]; hit.normal[1] = r[5]; hit.normal[2] = r[6];
        continue;
      }
      probe.p[0] = x; probe.p[1] = y; probe.p[2] = z;
      if (cs.type === SHAPE_PLANE) {
        w.setProxy(proxy, c);
        const nx = proxy.triN[0], ny = proxy.triN[1], nz = proxy.triN[2];
        const d = nx * x + ny * y + nz * z - proxy.hx;
        const dd = d > 0 ? d : 0;
        if (dd <= queryBest[0]) {
          queryBest[0] = dd;
          hit.hit = true; hit.collider = w.colliders.handle[c]; hit.body = w._objs[w.colliders.body[c]]; hit.distance = dd; hit.inside = d < 0;
          hit.point[0] = x - nx * d; hit.point[1] = y - ny * d; hit.point[2] = z - nz * d;
          hit.normal[0] = nx; hit.normal[1] = ny; hit.normal[2] = nz;
        }
        continue;
      }
      const d = probeDistance(w, c);
      const dd = d > 0 ? d : 0;
      if (dd <= queryBest[0]) {
        queryBest[0] = dd;
        hit.hit = true; hit.collider = w.colliders.handle[c]; hit.body = w._objs[w.colliders.body[c]]; hit.distance = dd; hit.inside = d <= 0;
        if (gr.distance > 0) {
          // gr.n points from the probe (A) to the collider core (B).
          hit.normal[0] = -gr.n[0]; hit.normal[1] = -gr.n[1]; hit.normal[2] = -gr.n[2];
          hit.point[0] = gr.pb[0] + hit.normal[0] * proxy.radius; hit.point[1] = gr.pb[1] + hit.normal[1] * proxy.radius; hit.point[2] = gr.pb[2] + hit.normal[2] * proxy.radius;
        } else {
          hit.normal[0] = 0; hit.normal[1] = 0; hit.normal[2] = 0;
          hit.point[0] = x; hit.point[1] = y; hit.point[2] = z;
        }
      }
    }
  }
  return hit.hit;
}
