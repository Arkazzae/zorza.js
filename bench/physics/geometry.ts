// Geometry for the coverage scenes (terrain, trimesh, compound, ragdolls,
// character): quaternions, volumes, convex hull faces of small point sets,
// compound centring, and a triangle list builder for static meshes. Setup
// time only; every engine receives the same numbers.

import type { PChild, PShape } from './scenes.ts';

export type V3 = [number, number, number];
export type Q4 = [number, number, number, number];

export function qmul(a: ArrayLike<number>, b: ArrayLike<number>): Q4 {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

/** v rotated by unit quaternion q (or by its inverse). */
export function qrot(q: ArrayLike<number>, v: ArrayLike<number>, inverse = false): V3 {
  const s = inverse ? -1 : 1;
  const qx = q[0] * s, qy = q[1] * s, qz = q[2] * s, qw = q[3], x = v[0], y = v[1], z = v[2];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  return [x + qw * tx + (qy * tz - qz * ty), y + qw * ty + (qz * tx - qx * tz), z + qw * tz + (qx * ty - qy * tx)];
}

export function axisAngle(x: number, y: number, z: number, a: number): Q4 {
  const l = Math.hypot(x, y, z), s = Math.sin(a / 2) / l;
  return [x * s, y * s, z * s, Math.cos(a / 2)];
}

/** Uniformly distributed random rotation (Shoemake). */
export function randomRotation(rng: () => number): Q4 {
  const u1 = rng(), u2 = rng() * 2 * Math.PI, u3 = rng() * 2 * Math.PI;
  const a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
  return [a * Math.sin(u2), a * Math.cos(u2), b * Math.sin(u3), b * Math.cos(u3)];
}

/** A unit vector perpendicular to the unit vector (x, y, z). */
export function perpendicular(x: number, y: number, z: number): V3 {
  const p: V3 = Math.abs(x) < 0.9 ? [0, -z, y] : [-y, x, 0];
  const l = Math.hypot(p[0], p[1], p[2]);
  return [p[0] / l, p[1] / l, p[2] / l];
}

/**
 * Faces of the convex hull of a small point set in general position (no four hull points on one plane):
 * every triple whose plane has all points on one side, wound counter-clockwise seen from outside.
 */
export function hullFaces(points: readonly number[]): [number, number, number][] {
  const n = points.length / 3, P = (i: number): V3 => [points[3 * i], points[3 * i + 1], points[3 * i + 2]];
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) { cx += points[3 * i] / n; cy += points[3 * i + 1] / n; cz += points[3 * i + 2] / n; }
  const faces: [number, number, number][] = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) for (let k = j + 1; k < n; k++) {
    const a = P(i), b = P(j), c = P(k);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let nx = u[1] * v[2] - u[2] * v[1], ny = u[2] * v[0] - u[0] * v[2], nz = u[0] * v[1] - u[1] * v[0];
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-12) continue;
    nx /= l; ny /= l; nz /= l;
    const d = nx * a[0] + ny * a[1] + nz * a[2];
    let above = 0, below = 0;
    for (let m = 0; m < n; m++) {
      if (m === i || m === j || m === k) continue;
      const s = nx * points[3 * m] + ny * points[3 * m + 1] + nz * points[3 * m + 2] - d;
      if (s > 1e-9) above++; else if (s < -1e-9) below++;
    }
    if (above && below) continue;
    // Outward: away from the centroid.
    const out = nx * cx + ny * cy + nz * cz - d < 0;
    faces.push(out ? [i, j, k] : [i, k, j]);
  }
  return faces;
}

/** Volume of the convex hull of a small point set in general position. */
export function hullVolume(points: readonly number[]): number {
  const n = points.length / 3;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) { cx += points[3 * i] / n; cy += points[3 * i + 1] / n; cz += points[3 * i + 2] / n; }
  let v = 0;
  for (const [i, j, k] of hullFaces(points)) {
    const ax = points[3 * i] - cx, ay = points[3 * i + 1] - cy, az = points[3 * i + 2] - cz;
    const bx = points[3 * j] - cx, by = points[3 * j + 1] - cy, bz = points[3 * j + 2] - cz;
    const qx = points[3 * k] - cx, qy = points[3 * k + 1] - cy, qz = points[3 * k + 2] - cz;
    v += (ax * (by * qz - bz * qy) - ay * (bx * qz - bz * qx) + az * (bx * qy - by * qx)) / 6;
  }
  return v;
}

/** Volume of a convex shape (compound: sum of its children, which the scenes keep from overlapping). */
export function shapeVolume(s: PShape): number {
  switch (s.kind) {
    case 'box': return 8 * s.hx * s.hy * s.hz;
    case 'sphere': return (4 / 3) * Math.PI * s.r ** 3;
    case 'cylinder': return Math.PI * s.r * s.r * 2 * s.hh;
    case 'capsule': return Math.PI * s.r * s.r * 2 * s.hh + (4 / 3) * Math.PI * s.r ** 3;
    case 'hull': return hullVolume(s.points);
    case 'compound': return s.children.reduce((v, c) => v + shapeVolume(c.shape), 0);
    default: return 0;
  }
}

/**
 * A rock: `count` random points on an ellipsoid with semi-axes a, b, c, and their mirror images, so
 * the hull is centrally symmetric and its centre of mass is the origin in every engine.
 */
export function rockPoints(rng: () => number, a: number, b: number, c: number, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const z = 2 * rng() - 1, t = 2 * Math.PI * rng(), r = Math.sqrt(1 - z * z);
    const p = [a * r * Math.cos(t), b * z, c * r * Math.sin(t)];
    out.push(+p[0].toFixed(5), +p[1].toFixed(5), +p[2].toFixed(5));
  }
  for (let i = 0; i < count; i++) out.push(-out[3 * i], -out[3 * i + 1], -out[3 * i + 2]);
  return out;
}

/**
 * Compound of uniform density whose body origin is its centre of mass: the children shifted by
 * minus their volume-weighted centroid (every child here is centred on its own origin).
 */
export function centredCompound(children: PChild[]): PShape {
  let v = 0, mx = 0, my = 0, mz = 0;
  for (const c of children) { const w = shapeVolume(c.shape); v += w; mx += w * c.p[0]; my += w * c.p[1]; mz += w * c.p[2]; }
  mx /= v; my /= v; mz /= v;
  return { kind: 'compound', children: children.map(c => ({ ...c, p: [c.p[0] - mx, c.p[1] - my, c.p[2] - mz] as V3 })) };
}

/** Largest distance from the body origin to the shape's surface. */
export function boundingRadius(s: PShape): number {
  switch (s.kind) {
    case 'box': return Math.hypot(s.hx, s.hy, s.hz);
    case 'sphere': return s.r;
    case 'cylinder': return Math.hypot(s.r, s.hh);
    case 'capsule': return s.r + s.hh;
    case 'hull': { let r = 0; for (let i = 0; i < s.points.length; i += 3) r = Math.max(r, Math.hypot(s.points[i], s.points[i + 1], s.points[i + 2])); return r; }
    case 'compound': return Math.max(...s.children.map(c => Math.hypot(c.p[0], c.p[1], c.p[2]) + boundingRadius(c.shape)));
    default: return Infinity;
  }
}

/** Triangle list for a static mesh; triangles wind counter-clockwise seen from their front (solid-free) side. */
export class MeshBuilder {
  readonly vertices: number[] = [];
  readonly indices: number[] = [];
  vertex(x: number, y: number, z: number): number {
    this.vertices.push(+x.toFixed(6), +y.toFixed(6), +z.toFixed(6));
    return this.vertices.length / 3 - 1;
  }
  /**
   * A grid of nu × nv quads over the parametric surface f(u, v), u, v ∈ [0, 1].
   * Orient both triangles of each cell towards the specified front.
   */
  grid(nu: number, nv: number, f: (u: number, v: number) => V3, front: V3): void {
    const base = this.vertices.length / 3;
    for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) { const p = f(i / nu, j / nv); this.vertex(p[0], p[1], p[2]); }
    const at = (i: number, j: number): number => base + j * (nu + 1) + i;
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      this.face(at(i, j), at(i, j + 1), at(i + 1, j + 1), front);
      this.face(at(i, j), at(i + 1, j + 1), at(i + 1, j), front);
    }
  }
  private face(i: number, j: number, k: number, front: V3): void {
    const v = this.vertices;
    const edge = (n: number): V3 => [v[3 * n] - v[3 * i], v[3 * n + 1] - v[3 * i + 1], v[3 * n + 2] - v[3 * i + 2]];
    const [x, y, z] = edge(j), [u, w, t] = edge(k);
    const dot = (y * t - z * w) * front[0] + (z * u - x * t) * front[1] + (x * w - y * u) * front[2];
    if (dot === 0) throw new Error('mesh face has no projection on its front');
    if (dot < 0) this.indices.push(i, k, j);
    else this.indices.push(i, j, k);
  }
  triangle(a: V3, b: V3, c: V3, front: V3): void {
    this.face(this.vertex(...a), this.vertex(...b), this.vertex(...c), front);
  }
  get triangleCount(): number { return this.indices.length / 3; }
}
