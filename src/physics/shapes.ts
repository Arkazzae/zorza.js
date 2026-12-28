// Collision shapes. A shape is immutable geometry in its own local frame and
// can be shared by many bodies and worlds; material, filtering and the pose on
// a body belong to the collider that uses it.
//
// Local frames: every primitive is centred on its local origin. Capsules and
// cylinders run along local +Y (ARCHITECTURE §2: +Y up). A plane is the
// half-space n·x ≤ d. Rounded shapes are a core shape inflated by `radius`:
// for boxes and cylinders the core is shrunk so the outer size stays what the
// caller asked for; a hull is inflated outward from its points.
//
// Mass properties are computed here once, at creation, per unit density.

import { fail } from '../core/assert.ts';
import { buildHull, type HullData } from './hull-builder.ts';
import type { MeshData } from './mesh.ts';
import type { HeightfieldData } from './heightfield.ts';
import type { Convex } from './convex.ts';
import type { MeshCollideContext, TriangleBuffer } from './mesh-collide.ts';
import type { World } from './world.ts';

/**
 * @internal The collision of the triangle shapes (meshes and heightfields): one constant object, put on the shape by
 * triangleMesh() and heightfield(), so that the world, the queries and continuous collision reach it through the shape
 * and a game without such shapes does not download it.
 */
export interface TriangleCollision {
  sweep(w: World, c: number, s: Shape, probe: Convex, args: Float64Array, out: Float64Array): boolean;
  closest(w: World, c: number, s: Shape, args: Float64Array, out: Float64Array): boolean;
  /** Contact manifolds between collider ca and the triangle shape s of collider cb. */
  collide(w: World, ctx: MeshCollideContext, ca: number, cb: number, s: Shape): void;
  /** Ray in the shape frame (T: origin, direction, length): writes the hit to out, true on a hit. */
  ray(s: Shape, T: Float64Array, out: Float64Array): boolean;
  /** True when the convex probe overlaps a triangle of collider c inside the world box `aabb`. */
  overlap(w: World, c: number, s: Shape, probe: Convex, aabb: Float64Array): boolean;
  /** The triangles of collider c whose boxes meet the world box: their indices to out; returns the count. */
  collect(w: World, c: number, s: Shape, worldBox: Float64Array, out: TriangleBuffer): number;
  /** The world corners of triangle t of collider c, 9 numbers to out. */
  triangle(w: World, c: number, s: Shape, t: number, out: Float64Array): void;
}

export const SHAPE_SPHERE = 0;
export const SHAPE_CAPSULE = 1;
export const SHAPE_BOX = 2;
export const SHAPE_CYLINDER = 3;
export const SHAPE_HULL = 4;
/** Internal: a single triangle of a mesh or heightfield during collision. */
export const SHAPE_TRIANGLE = 5;
export const SHAPE_PLANE = 6;
export const SHAPE_MESH = 7;
export const SHAPE_HEIGHTFIELD = 8;
export const SHAPE_COMPOUND = 9;

export type ShapeKind = 'sphere' | 'capsule' | 'box' | 'cylinder' | 'hull' | 'triangle' | 'plane' | 'mesh' | 'heightfield' | 'compound';
const KIND_NAMES: readonly ShapeKind[] = ['sphere', 'capsule', 'box', 'cylinder', 'hull', 'triangle', 'plane', 'mesh', 'heightfield', 'compound'];

/** The material and filter of a collider. createBody() gives them to the body's first colliders. */
export interface ColliderMaterial {
  /** Mass per volume, kg/m³, 0 or more; a sensor adds no mass. @default 1000 */
  density?: number;
  /** Friction coefficient, 0 or more; a pair combines the two by frictionCombine. @default 0.6 */
  friction?: number;
  /** Bounciness, 0 (none) to 1; a pair combines the two by restitutionCombine. @default 0 */
  restitution?: number;
  /** Rolling resistance as a length, m: the torque against rolling is at most this times the normal force. @default 0 */
  rollingResistance?: number;
  /** Spinning resistance as a length, m: the torque against spinning about the normal is at most this times the normal force. @default 0 */
  spinningResistance?: number;
  /** How a pair combines frictions; an explicit rule outranks the default of the other collider. @default 'geometric' */
  frictionCombine?: CombineRule;
  /** How a pair combines restitutions; an explicit rule outranks the default of the other collider. @default 'max' */
  restitutionCombine?: CombineRule;
  /** Detects (sensor enter and exit events) without pushing. @default false */
  sensor?: boolean;
  /** Bits the collider is in, an unsigned 32-bit mask. @default 1 */
  category?: number;
  /** Bits of the categories it collides with; two colliders collide when each one's category meets the other's mask. @default 0xffffffff */
  mask?: number;
  /** A shared group above 0 always collides and below 0 never does, whatever the masks; 0 leaves it to the masks. @default 0 */
  group?: number;
  /** A number of your own, kept on the collider. @default 0 */
  userData?: number;
}

/** An explicit rule overrides an implicit default. If both are explicit, later rules in this list win. */
export type CombineRule = 'average' | 'min' | 'max' | 'multiply' | 'geometric';

export interface CompoundChild extends ColliderMaterial {
  /** The child's shape; a compound child is flattened into this one. */
  shape: Shape;
  /** Place of the child in the compound's frame, m. @default [0, 0, 0] */
  position?: ArrayLike<number>;
  /** Turn of the child in the compound's frame, a unit quaternion x, y, z, w. @default [0, 0, 0, 1] */
  quaternion?: ArrayLike<number>;
}

export class Shape {
  readonly type: number;
  /** Rounding radius: sphere and capsule radius, or the inflation of other convex shapes. */
  radius = 0;
  /** Core dimensions. Box: half extents. Capsule: hy = half segment length. Cylinder: hx = core radius, hy = core half height. */
  hx = 0;
  hy = 0;
  hz = 0;
  /** Plane: unit normal and offset, n·x = d on the surface, solid where n·x < d. */
  readonly plane = new Float64Array(4);
  hull: HullData | null = null;
  mesh: MeshData | null = null;
  heightfield: HeightfieldData | null = null;
  /** @internal The collision code of a mesh or heightfield; null for every other shape. */
  triangles: TriangleCollision | null = null;
  children: CompoundChild[] | null = null;
  /** Volume (zero for static-only shapes). */
  volume = 0;
  /** Centre of volume in the shape frame. */
  readonly com = new Float64Array(3);
  /** Inertia about `com` per unit density, symmetric [xx, yy, zz, xy, xz, yz]. */
  readonly inertia = new Float64Array(6);
  /** Local bounds including the rounding radius. */
  readonly localAabb = new Float64Array(6);
  /** Largest distance from the local origin to the surface. */
  boundingRadius = 0;
  /**
   * Largest distance from the centre of volume to the surface, for a hull;
   * 0 for the other shapes, whose centre of volume is the origin.
   */
  comRadius = 0;
  /**
   * Half of the shape's thinnest dimension (distance from its centre to the
   * nearest face). Broad-phase margins and the speculative distance scale
   * with it, so thin bodies do not pair with everything nearby.
   */
  thickness = 1e6;

  constructor(type: number) {
    this.type = type;
  }

  get kind(): ShapeKind { return KIND_NAMES[this.type]; }
  get isConvex(): boolean { return this.type <= SHAPE_HULL; }
  /** Planes, meshes and heightfields only collide as part of static or kinematic bodies. */
  get isStaticOnly(): boolean { return this.type === SHAPE_PLANE || this.type === SHAPE_MESH || this.type === SHAPE_HEIGHTFIELD; }
}

function positive(x: number, what: string): number {
  if (!(x > 0) || !Number.isFinite(x)) fail(`physics: ${what} must be a positive number, got ${x}`);
  return x;
}

function nonNegative(x: number, what: string): number {
  if (!(x >= 0) || !Number.isFinite(x)) fail(`physics: ${what} must be ≥ 0, got ${x}`);
  return x;
}

function halfExtent(size: number, what: string): number {
  const half = positive(size, what) * 0.5;
  if (half === 0) fail(`physics: ${what} is too small to represent its half extent, got ${size}`);
  return half;
}

function setAabb(s: Shape, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
  const b = s.localAabb;
  b[0] = x0; b[1] = y0; b[2] = z0; b[3] = x1; b[4] = y1; b[5] = z1;
}

export function sphereShape(radius: number): Shape {
  const s = new Shape(SHAPE_SPHERE);
  s.radius = positive(radius, 'sphere radius');
  const r = s.radius;
  s.volume = (4 / 3) * Math.PI * r * r * r;
  const i = 0.4 * r * r * s.volume;
  s.inertia[0] = i; s.inertia[1] = i; s.inertia[2] = i;
  setAabb(s, -r, -r, -r, r, r, r);
  s.boundingRadius = r;
  s.thickness = r;
  return s;
}

/** Box from full dimensions. `rounding` rounds edges without changing the outer size. */
export function boxShape(width: number, height: number, depth: number, rounding = 0): Shape {
  return boxFromHalfExtents(halfExtent(width, 'box width'), halfExtent(height, 'box height'), halfExtent(depth, 'box depth'), rounding);
}

/** Internal builder for inputs already in half extents. */
export function boxFromHalfExtents(hx: number, hy: number, hz: number, rounding = 0): Shape {
  positive(hx, 'box half extent x'); positive(hy, 'box half extent y'); positive(hz, 'box half extent z');
  nonNegative(rounding, 'box rounding');
  const s = new Shape(SHAPE_BOX);
  const r = Math.min(rounding, 0.9 * Math.min(hx, hy, hz));
  s.radius = r;
  s.hx = hx - r; s.hy = hy - r; s.hz = hz - r;
  s.volume = 8 * hx * hy * hz;
  const m = s.volume;
  s.inertia[0] = m * (hy * hy + hz * hz) / 3;
  s.inertia[1] = m * (hx * hx + hz * hz) / 3;
  s.inertia[2] = m * (hx * hx + hy * hy) / 3;
  setAabb(s, -hx, -hy, -hz, hx, hy, hz);
  s.boundingRadius = Math.sqrt(s.hx * s.hx + s.hy * s.hy + s.hz * s.hz) + r;
  s.thickness = Math.min(hx, hy, hz);
  return s;
}

/** Capsule along +Y: a segment of length `height` inflated by `radius`. */
export function capsuleShape(radius: number, height: number): Shape {
  return capsuleFromHalfHeight(radius, nonNegative(height, 'capsule straight height') * 0.5);
}

/** Internal builder for inputs already in half lengths. */
export function capsuleFromHalfHeight(radius: number, halfHeight: number): Shape {
  nonNegative(halfHeight, 'capsule half height');
  positive(radius, 'capsule radius');
  const s = new Shape(SHAPE_CAPSULE);
  s.radius = radius; s.hy = halfHeight;
  const r = radius, h = halfHeight;
  const vc = Math.PI * r * r * 2 * h, vs = (4 / 3) * Math.PI * r * r * r;
  s.volume = vc + vs;
  const iy = vc * r * r / 2 + vs * 0.4 * r * r;
  // Hemispheres: own axis 83/320·m·r² at their centroid, 3r/8 beyond the segment end.
  const d = h + 0.375 * r;
  const ix = vc * ((2 * h) * (2 * h) / 12 + r * r / 4) + vs * (83 / 320 * r * r + d * d);
  s.inertia[0] = ix; s.inertia[1] = iy; s.inertia[2] = ix;
  setAabb(s, -r, -h - r, -r, r, h + r, r);
  s.boundingRadius = h + r;
  s.thickness = r;
  return s;
}

/** Cylinder along +Y, with full height. `rounding` rounds the rims without changing the outer size. */
export function cylinderShape(radius: number, height: number, rounding = 0): Shape {
  positive(radius, 'cylinder radius');
  const halfHeight = halfExtent(height, 'cylinder height');
  nonNegative(rounding, 'cylinder rounding');
  const s = new Shape(SHAPE_CYLINDER);
  const r = Math.min(rounding, 0.9 * Math.min(halfHeight, radius));
  s.radius = r;
  s.hx = radius - r; s.hy = halfHeight - r;
  s.volume = Math.PI * radius * radius * 2 * halfHeight;
  const m = s.volume;
  const ix = m * (3 * radius * radius + 4 * halfHeight * halfHeight) / 12;
  s.inertia[0] = ix; s.inertia[1] = m * radius * radius / 2; s.inertia[2] = ix;
  setAabb(s, -radius, -halfHeight, -radius, radius, halfHeight, radius);
  s.boundingRadius = Math.sqrt(s.hx * s.hx + s.hy * s.hy) + r;
  s.thickness = Math.min(halfHeight, radius);
  return s;
}

/** Convex hull of a point cloud (x, y, z triples), optionally inflated by `rounding`. */
export function convexHull(points: ArrayLike<number>, rounding = 0): Shape {
  nonNegative(rounding, 'hull rounding');
  const hull = buildHull(points);
  return hullFromData(hull, rounding);
}

export function hullFromData(hull: HullData, rounding = 0): Shape {
  const s = new Shape(SHAPE_HULL);
  s.hull = hull;
  s.radius = rounding;
  hullMass(s, hull);
  const v = hull.vertices;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, rmax = 0;
  for (let i = 0; i < hull.vertexCount; i++) {
    const x = v[3 * i], y = v[3 * i + 1], z = v[3 * i + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
    const d = Math.sqrt(x * x + y * y + z * z);
    if (d > rmax) rmax = d;
  }
  const r = rounding;
  setAabb(s, x0 - r, y0 - r, z0 - r, x1 + r, y1 + r, z1 + r);
  s.boundingRadius = rmax + r;
  let cmax = 0;
  for (let i = 0; i < hull.vertexCount; i++) {
    const x = v[3 * i] - s.com[0], y = v[3 * i + 1] - s.com[1], z = v[3 * i + 2] - s.com[2];
    const d = Math.sqrt(x * x + y * y + z * z);
    if (d > cmax) cmax = d;
  }
  s.comRadius = cmax + r;
  // Smallest distance from the centroid to a face plane.
  let inner = Infinity;
  const pl = hull.planes;
  for (let f = 0; f < hull.faceCount; f++) {
    const d = pl[4 * f + 3] - (pl[4 * f] * s.com[0] + pl[4 * f + 1] * s.com[1] + pl[4 * f + 2] * s.com[2]);
    if (d < inner) inner = d;
  }
  s.thickness = (inner > 0 ? inner : 0) + r;
  return s;
}

/** Volume, centroid and inertia of a closed convex polyhedron (rounding ignored). */
function hullMass(s: Shape, h: HullData): void {
  const v = h.vertices;
  // Reference point inside the hull: vertex average.
  let rx = 0, ry = 0, rz = 0;
  for (let i = 0; i < h.vertexCount; i++) { rx += v[3 * i]; ry += v[3 * i + 1]; rz += v[3 * i + 2]; }
  rx /= h.vertexCount; ry /= h.vertexCount; rz /= h.vertexCount;
  let vol = 0, cx = 0, cy = 0, cz = 0;
  let cxx = 0, cyy = 0, czz = 0, cxy = 0, cxz = 0, cyz = 0;
  for (let f = 0; f < h.faceCount; f++) {
    const s0 = h.faceStart[f], s1 = h.faceStart[f + 1];
    const i0 = h.faceVerts[s0];
    const ax = v[3 * i0] - rx, ay = v[3 * i0 + 1] - ry, az = v[3 * i0 + 2] - rz;
    for (let k = s0 + 1; k + 1 < s1; k++) {
      const i1 = h.faceVerts[k], i2 = h.faceVerts[k + 1];
      const bx = v[3 * i1] - rx, by = v[3 * i1 + 1] - ry, bz = v[3 * i1 + 2] - rz;
      const qx = v[3 * i2] - rx, qy = v[3 * i2 + 1] - ry, qz = v[3 * i2 + 2] - rz;
      // Tetrahedron (ref, a, b, c): det = a · (b × c), volume det/6.
      const det = ax * (by * qz - bz * qy) + ay * (bz * qx - bx * qz) + az * (bx * qy - by * qx);
      vol += det;
      const sx = ax + bx + qx, sy = ay + by + qy, sz = az + bz + qz;
      cx += det * sx; cy += det * sy; cz += det * sz;
      // ∫ x xᵀ over the tetrahedron = det/120 · (Σ vᵢvᵢᵀ + (Σ vᵢ)(Σ vᵢ)ᵀ)
      cxx += det * (ax * ax + bx * bx + qx * qx + sx * sx);
      cyy += det * (ay * ay + by * by + qy * qy + sy * sy);
      czz += det * (az * az + bz * bz + qz * qz + sz * sz);
      cxy += det * (ax * ay + bx * by + qx * qy + sx * sy);
      cxz += det * (ax * az + bx * bz + qx * qz + sx * sz);
      cyz += det * (ay * az + by * bz + qy * qz + sy * sz);
    }
  }
  const volume = vol / 6;
  if (!(volume > 0)) fail('physics: convex hull has no volume');
  // Centroid relative to ref: Σ det·(a+b+c)/4 / Σ det
  const gx = cx / (4 * vol), gy = cy / (4 * vol), gz = cz / (4 * vol);
  const k = 1 / 120;
  let Cxx = cxx * k, Cyy = cyy * k, Czz = czz * k, Cxy = cxy * k, Cxz = cxz * k, Cyz = cyz * k;
  // Shift covariance from ref to the centroid.
  Cxx -= volume * gx * gx; Cyy -= volume * gy * gy; Czz -= volume * gz * gz;
  Cxy -= volume * gx * gy; Cxz -= volume * gx * gz; Cyz -= volume * gy * gz;
  s.volume = volume;
  s.com[0] = rx + gx; s.com[1] = ry + gy; s.com[2] = rz + gz;
  s.inertia[0] = Cyy + Czz;
  s.inertia[1] = Cxx + Czz;
  s.inertia[2] = Cxx + Cyy;
  s.inertia[3] = -Cxy;
  s.inertia[4] = -Cxz;
  s.inertia[5] = -Cyz;
}

/** Static half-space n·x ≤ offset. The normal is normalised. */
export function halfSpace(nx: number, ny: number, nz: number, offset = 0): Shape {
  const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (!(l > 0)) fail('physics: half-space normal must be non-zero');
  const s = new Shape(SHAPE_PLANE);
  s.plane[0] = nx / l; s.plane[1] = ny / l; s.plane[2] = nz / l; s.plane[3] = offset;
  const BIG = 1e6;
  setAabb(s, -BIG, -BIG, -BIG, BIG, BIG, BIG);
  // Axis-aligned planes get a finite side so bodies far above them do not pair with them.
  for (let a = 0; a < 3; a++) {
    const n = s.plane[a];
    if (n === 1) s.localAabb[3 + a] = offset;
    else if (n === -1) s.localAabb[a] = -offset;
  }
  s.boundingRadius = BIG;
  return s;
}

/** Several shapes on one body. Each child becomes its own collider with its own material. */
export function compound(children: CompoundChild[]): Shape {
  if (children.length === 0) fail('physics: compound needs at least one child');
  const s = new Shape(SHAPE_COMPOUND);
  const flat: CompoundChild[] = [];
  for (const c of children) {
    // development only {
    if ((c as { rotation?: unknown }).rotation !== undefined) fail('physics: a compound child takes quaternion: [x, y, z, w], not rotation');
    // } development only
    if (c.shape.type === SHAPE_COMPOUND) {
      // Flatten nested compounds into this one's frame.
      const p = c.position ?? [0, 0, 0], q = c.quaternion ?? [0, 0, 0, 1];
      for (const g of c.shape.children!) {
        const gp = g.position ?? [0, 0, 0], gq = g.quaternion ?? [0, 0, 0, 1];
        const pos = rotate(q, gp);
        pos[0] += p[0]; pos[1] += p[1]; pos[2] += p[2];
        flat.push({ ...c, ...g, shape: g.shape, position: pos, quaternion: mulQuat(q, gq) });
      }
    } else {
      if (c.shape.isStaticOnly && c.shape.type !== SHAPE_MESH) {
        // Meshes may be compound children on static bodies; planes and heightfields stay standalone.
      }
      flat.push(c);
    }
  }
  s.children = flat;
  // Bounds and volume for information only; the body sums its colliders' mass.
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, br = 0;
  for (const c of flat) {
    const p = c.position ?? [0, 0, 0];
    const r = c.shape.boundingRadius;
    x0 = Math.min(x0, p[0] - r); y0 = Math.min(y0, p[1] - r); z0 = Math.min(z0, p[2] - r);
    x1 = Math.max(x1, p[0] + r); y1 = Math.max(y1, p[1] + r); z1 = Math.max(z1, p[2] + r);
    br = Math.max(br, Math.sqrt(p[0] * p[0] + p[1] * p[1] + p[2] * p[2]) + r);
    s.volume += c.shape.volume;
  }
  setAabb(s, x0, y0, z0, x1, y1, z1);
  s.boundingRadius = br;
  for (const c of flat) if (c.shape.thickness < s.thickness) s.thickness = c.shape.thickness;
  return s;
}

function rotate(q: ArrayLike<number>, v: ArrayLike<number>): number[] {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3], x = v[0], y = v[1], z = v[2];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  return [x + qw * tx + (qy * tz - qz * ty), y + qw * ty + (qz * tx - qx * tz), z + qw * tz + (qx * ty - qy * tx)];
}

function mulQuat(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

const massR = new Float64Array(9), massRI = new Float64Array(9), massW = new Float64Array(9);

/**
 * Adds this shape's mass properties (density ρ, pose in the body frame: position P[po..po+3), quaternion Q[qo..qo+4))
 * to acc = [m, mx, my, mz, Ixx…Iyz about origin]. Writes into module scratch, so it allocates nothing.
 */
export function accumulateMass(acc: Float64Array, s: Shape, density: number, P: ArrayLike<number>, po: number, Q: ArrayLike<number>, qo: number): void {
  if (s.volume === 0 || density === 0 || s.type > SHAPE_HULL) return;
  const m = s.volume * density;
  // Rotate inertia into the body frame: R · I · Rᵀ.
  const x = Q[qo], y = Q[qo + 1], z = Q[qo + 2], w = Q[qo + 3];
  const R = massR;
  R[0] = 1 - 2 * (y * y + z * z); R[1] = 2 * (x * y - w * z); R[2] = 2 * (x * z + w * y);
  R[3] = 2 * (x * y + w * z); R[4] = 1 - 2 * (x * x + z * z); R[5] = 2 * (y * z - w * x);
  R[6] = 2 * (x * z - w * y); R[7] = 2 * (y * z + w * x); R[8] = 1 - 2 * (x * x + y * y);
  const I = s.inertia;
  // The symmetric inertia S = [[I0, I3, I4], [I3, I1, I5], [I4, I5, I2]], read by column.
  const RI = massRI;
  for (let r = 0; r < 3; r++) {
    const r0 = R[3 * r], r1 = R[3 * r + 1], r2 = R[3 * r + 2];
    RI[3 * r] = r0 * I[0] + r1 * I[3] + r2 * I[4];
    RI[3 * r + 1] = r0 * I[3] + r1 * I[1] + r2 * I[5];
    RI[3 * r + 2] = r0 * I[4] + r1 * I[5] + r2 * I[2];
  }
  const W = massW;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) W[3 * r + c] = (RI[3 * r] * R[3 * c] + RI[3 * r + 1] * R[3 * c + 1] + RI[3 * r + 2] * R[3 * c + 2]) * density;
  // Centroid in the body frame: rotate(q, com), then the shape's position.
  const v = s.com, vx = v[0], vy = v[1], vz = v[2];
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
  const cx = (vx + w * tx + (y * tz - z * ty)) + P[po], cy = (vy + w * ty + (z * tx - x * tz)) + P[po + 1], cz = (vz + w * tz + (x * ty - y * tx)) + P[po + 2];
  acc[0] += m;
  acc[1] += m * cx; acc[2] += m * cy; acc[3] += m * cz;
  // Parallel axis to the body origin.
  acc[4] += W[0] + m * (cy * cy + cz * cz);
  acc[5] += W[4] + m * (cx * cx + cz * cz);
  acc[6] += W[8] + m * (cx * cx + cy * cy);
  acc[7] += W[1] - m * cx * cy;
  acc[8] += W[2] - m * cx * cz;
  acc[9] += W[5] - m * cy * cz;
}
