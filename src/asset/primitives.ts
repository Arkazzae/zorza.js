// Load-time mesh builders. Vertex order, material slots and UV seams are part
// of the geometry API. The comparison harness checks those layouts against
// three.js r187 with the engine's top-left texture convention.

import { fail } from '../core/assert.ts';
import { curveFrames, quadraticBezierCurve, type Curve } from './curves.ts';

/** A range of `Geometry.indices` drawn with one material slot, as three.js's BufferGeometry groups. */
export interface GeometryGroup {
  /** First index of the range; a multiple of 3. */
  readonly start: number;
  /** Number of indices; a multiple of 3. */
  readonly count: number;
  /** Which entry of a part's material array draws the range (model.add's `material`). */
  readonly materialIndex: number;
}

/**
 * A primitive's arrays: x, y, z per vertex in `positions` and `normals` (unit length), u and v per vertex in
 * `uvs`, three vertex indices per counter-clockwise triangle, and the material groups three.js gives the same
 * geometry (box: one per face, cylinder and cone: side, top, bottom; none for the others). The arrays are the
 * caller's to change.
 */
export interface Geometry {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
  readonly groups: readonly GeometryGroup[];
}

/** A 2D point as two numbers or as an object with x and y (a three.js Vector2 has that shape). */
export type Vec2Like = ArrayLike<number> | { readonly x: number; readonly y: number };

export interface BoxOptions {
  width?: number;
  height?: number;
  depth?: number;
  widthSegments?: number;
  heightSegments?: number;
  depthSegments?: number;
}

export interface PlaneOptions {
  width?: number;
  height?: number;
  widthSegments?: number;
  heightSegments?: number;
}

export interface CircleOptions {
  radius?: number;
  segments?: number;
  thetaStart?: number;
  thetaLength?: number;
}

export interface RingOptions {
  innerRadius?: number;
  outerRadius?: number;
  thetaSegments?: number;
  phiSegments?: number;
  thetaStart?: number;
  thetaLength?: number;
}

export interface SphereOptions {
  radius?: number;
  widthSegments?: number;
  heightSegments?: number;
  phiStart?: number;
  phiLength?: number;
  thetaStart?: number;
  thetaLength?: number;
}

export interface CylinderOptions {
  /** Default for radiusTop and radiusBottom. */
  radius?: number;
  radiusTop?: number;
  radiusBottom?: number;
  height?: number;
  radialSegments?: number;
  heightSegments?: number;
  openEnded?: boolean;
  thetaStart?: number;
  thetaLength?: number;
}

export interface ConeOptions {
  radius?: number;
  height?: number;
  radialSegments?: number;
  heightSegments?: number;
  openEnded?: boolean;
  thetaStart?: number;
  thetaLength?: number;
}

export interface CapsuleOptions {
  radius?: number;
  height?: number;
  capSegments?: number;
  radialSegments?: number;
  heightSegments?: number;
}

export interface TorusOptions {
  radius?: number;
  tube?: number;
  radialSegments?: number;
  tubularSegments?: number;
  arc?: number;
  thetaStart?: number;
  thetaLength?: number;
}

export interface TorusKnotOptions {
  radius?: number;
  tube?: number;
  tubularSegments?: number;
  radialSegments?: number;
  p?: number;
  q?: number;
}

export interface LatheOptions {
  segments?: number;
  phiStart?: number;
  phiLength?: number;
}

export interface TubeOptions {
  tubularSegments?: number;
  radius?: number;
  radialSegments?: number;
  closed?: boolean;
}

export interface PolyhedronOptions {
  radius?: number;
  detail?: number;
}

const TAU = Math.PI * 2;

export function finite(fn: string, name: string, v: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${fn}: ${name} is ${v}, not a finite number`);
  return v;
}

/** A segment count rounded down, at least `min`. */
export function count(fn: string, name: string, v: number, min = 1): number {
  finite(fn, name, v);
  const n = Math.floor(v);
  if (n < min) fail(`${fn}: ${name} is ${v}; it needs at least ${min}`);
  if (n > 1 << 20) fail(`${fn}: ${name} is ${v}, more than ${1 << 20}`);
  return n;
}

/** A segment count rounded down and raised to `min`, as three clamps it. */
function clamped(fn: string, name: string, v: number, min: number): number {
  finite(fn, name, v);
  if (v > 1 << 20) fail(`${fn}: ${name} is ${v}, more than ${1 << 20}`);
  return Math.max(min, Math.floor(v));
}

function nonZero(fn: string, name: string, v: number): number {
  finite(fn, name, v);
  if (v === 0) fail(`${fn}: ${name} is 0`);
  return v;
}

type Point = [number, number, number];

function unit(p: Point): Point {
  const scale = 1 / (Math.sqrt(p[0] ** 2 + p[1] ** 2 + p[2] ** 2) || 1);
  return [p[0] * scale, p[1] * scale, p[2] * scale];
}
function cross(a: Point, b: Point): Point {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function subtract(a: Point, b: Point): Point { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }

// Corner numbers of a sampled patch in scan order: upper left/right,
// lower left/right. The starting vertex matters to consumers of the index buffer.
const QUAD = [0, 2, 1, 2, 3, 1];
const LATHE_QUAD = [0, 2, 1, 3, 1, 2];
const TORUS_QUAD = [2, 0, 3, 0, 1, 3];
const CAPSULE_QUAD = [0, 1, 2, 1, 3, 2];

export class Surface {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly uvs: number[] = [];
  readonly indices: number[] = [];
  readonly groups: GeometryGroup[] = [];

  vertex(p: Point, n: Point, u: number, v: number): void {
    this.positions.push(...p);
    this.normals.push(...n);
    this.uvs.push(u, 1 - Math.fround(v));
  }

  grid(cols: number, rows: number, layout = QUAD, offset = 0): void {
    const stride = cols + 1;
    const offsets = layout.map(corner => (corner >> 1) * stride + (corner & 1));
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const first = offset + y * stride + x;
        for (const delta of offsets) this.indices.push(first + delta);
      }
    }
  }

  group(materialIndex: number, start: number): void {
    this.groups.push({ start, count: this.indices.length - start, materialIndex });
  }

  finish(): Geometry {
    return { positions: Float32Array.from(this.positions), normals: Float32Array.from(this.normals),
      uvs: Float32Array.from(this.uvs), indices: Uint32Array.from(this.indices), groups: this.groups };
  }
}

/** Rasterise one rectangular face. Axis and direction select its local UV basis. */
function rectangle(mesh: Surface, size: number[], divisions: number[], face: number, side: number, normalSign?: number): void {
  const horizontal = face === 0 ? 2 : 0, vertical = face === 1 ? 2 : 1;
  const cols = divisions[horizontal], rows = divisions[vertical];
  const normal: Point = [0, 0, 0];
  const depth = side * size[face] / 2;
  normal[face] = normalSign ?? (depth > 0 ? 1 : -1);
  const first = mesh.positions.length / 3;
  const p: Point = [0, 0, 0];
  p[face] = depth;
  for (let i = 0; i < (cols + 1) * (rows + 1); i++) {
    const x = i % (cols + 1), y = Math.floor(i / (cols + 1));
    p[horizontal] = (x * (size[horizontal] / cols) - size[horizontal] / 2) * (face === 0 ? -side : face === 2 ? side : 1);
    p[vertical] = (y * (size[vertical] / rows) - size[vertical] / 2) * (face === 1 ? side : -1);
    mesh.vertex(p, normal, x / cols, 1 - y / rows);
  }
  mesh.grid(cols, rows, QUAD, first);
}

/**
 * A box centred at the origin, `width` along x, `height` along y, `depth` along z (three.js's BoxGeometry). Six
 * groups, material index 0 to 5 for the faces +x, −x, +y, −y, +z, −z. Each face is a grid of its own vertices, so
 * the edges are sharp; its image is upright seen from outside, with the +y and −y faces upright seen from +z.
 */
export function box(options: BoxOptions): Geometry;
export function box(
  width?: number, height?: number, depth?: number, widthSegments?: number, heightSegments?: number, depthSegments?: number,
): Geometry;
export function box(width: number | BoxOptions = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1): Geometry {
  if (typeof width === 'object' && width !== null) {
    ({ width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1 } = width);
  }
  const fn = 'box';
  finite(fn, 'width', width); finite(fn, 'height', height); finite(fn, 'depth', depth);
  const ws = count(fn, 'widthSegments', widthSegments), hs = count(fn, 'heightSegments', heightSegments);
  const ds = count(fn, 'depthSegments', depthSegments);
  const mesh = new Surface();
  for (let slot = 0; slot < 6; slot++) {
    const start = mesh.indices.length;
    rectangle(mesh, [width, height, depth], [ws, hs, ds], slot >> 1, slot % 2 ? -1 : 1);
    mesh.group(slot, start);
  }
  return mesh.finish();
}

/**
 * A rectangle in the xy plane facing +z, centred at the origin (three.js's PlaneGeometry). For a floor, turn it by
 * −90° about x: `{ rotation: [-Math.PI / 2, 0, 0] }` in a model.
 */
export function plane(options: PlaneOptions): Geometry;
export function plane(width?: number, height?: number, widthSegments?: number, heightSegments?: number): Geometry;
export function plane(width: number | PlaneOptions = 1, height = 1, widthSegments = 1, heightSegments = 1): Geometry {
  if (typeof width === 'object' && width !== null) {
    ({ width = 1, height = 1, widthSegments = 1, heightSegments = 1 } = width);
  }
  const fn = 'plane';
  finite(fn, 'width', width); finite(fn, 'height', height);
  const gridX = count(fn, 'widthSegments', widthSegments), gridY = count(fn, 'heightSegments', heightSegments);
  const mesh = new Surface();
  rectangle(mesh, [width, height, 0], [gridX, gridY, 1], 2, 1, 1);
  return mesh.finish();
}

/**
 * A disc (or a sector of one, from `thetaStart` over `thetaLength`, counter-clockwise from +x) in the xy plane
 * facing +z (three.js's CircleGeometry): a centre vertex and a fan of `segments` (at least 3) triangles.
 */
export function circle(options: CircleOptions): Geometry;
export function circle(radius?: number, segments?: number, thetaStart?: number, thetaLength?: number): Geometry;
export function circle(radius: number | CircleOptions = 1, segments = 32, thetaStart = 0, thetaLength = TAU): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, segments = 32, thetaStart = 0, thetaLength = TAU } = radius);
  }
  const fn = 'circle';
  nonZero(fn, 'radius', radius); finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const n = clamped(fn, 'segments', segments, 3);
  const mesh = new Surface();
  mesh.vertex([0, 0, 0], [0, 0, 1], 0.5, 0.5);
  for (let i = 0; i <= n; i++) {
    const angle = thetaStart + thetaLength * (i / n);
    const x = radius * Math.cos(angle), y = radius * Math.sin(angle);
    mesh.vertex([x, y, 0], [0, 0, 1], 0.5 + 0.5 * (x / radius), 0.5 + 0.5 * (y / radius));
    if (i > 0) mesh.indices.push(i, i + 1, 0);
  }
  return mesh.finish();
}

/**
 * A flat ring (or a sector of one) in the xy plane facing +z, between `innerRadius` and `outerRadius`
 * (three.js's RingGeometry): `thetaSegments` (at least 3) around, `phiSegments` (at least 1) across.
 */
export function ring(options: RingOptions): Geometry;
export function ring(
  innerRadius?: number, outerRadius?: number, thetaSegments?: number, phiSegments?: number, thetaStart?: number, thetaLength?: number,
): Geometry;
export function ring(
  innerRadius: number | RingOptions = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = TAU,
): Geometry {
  if (typeof innerRadius === 'object' && innerRadius !== null) {
    ({ innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = TAU } = innerRadius);
  }
  const fn = 'ring';
  finite(fn, 'innerRadius', innerRadius); nonZero(fn, 'outerRadius', outerRadius);
  finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const ts = clamped(fn, 'thetaSegments', thetaSegments, 3), ps = clamped(fn, 'phiSegments', phiSegments, 1);
  const mesh = new Surface();
  const stride = ts + 1;
  for (let i = 0; i < stride * (ps + 1); i++) {
    const r = innerRadius + (outerRadius - innerRadius) * (Math.floor(i / stride) / ps);
    const angle = thetaStart + thetaLength * ((i % stride) / ts);
    const x = r * Math.cos(angle), y = r * Math.sin(angle);
    mesh.vertex([x, y, 0], [0, 0, 1], (1 + x / outerRadius) / 2, (1 + y / outerRadius) / 2);
  }
  mesh.grid(ts, ps);
  return mesh.finish();
}

// ---------------------------------------------------------------------------
// Round solids

/**
 * A sphere centred at the origin (three.js's SphereGeometry), `widthSegments` (at least 3) around y and
 * `heightSegments` (at least 2) from the top down. `phiStart` and `phiLength` cut it around y (phi 0 at −x, then
 * towards +z), `thetaStart` and `thetaLength` from the top (+y) down; a cut sphere is open. u runs once around,
 * v from the top (0) to the bottom (1); the pole rows are offset by half a segment in u, as three's.
 */
export function sphere(options: SphereOptions): Geometry;
export function sphere(
  radius?: number, widthSegments?: number, heightSegments?: number, phiStart?: number, phiLength?: number, thetaStart?: number, thetaLength?: number,
): Geometry;
export function sphere(
  radius: number | SphereOptions = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = TAU, thetaStart = 0, thetaLength = Math.PI,
): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = TAU, thetaStart = 0, thetaLength = Math.PI } = radius);
  }
  const fn = 'sphere';
  finite(fn, 'radius', radius); finite(fn, 'phiStart', phiStart); finite(fn, 'phiLength', phiLength);
  finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const ws = clamped(fn, 'widthSegments', widthSegments, 3), hs = clamped(fn, 'heightSegments', heightSegments, 2);
  const mesh = new Surface();
  const north = thetaStart === 0, south = thetaStart + thetaLength >= Math.PI;
  for (let row = 0; row <= hs; row++) {
    const v = row / hs, y = radius * Math.cos(thetaStart + v * thetaLength);
    const ring = Math.sqrt(Math.max(0, radius * radius - y * y));
    const pole = row === 0 && north ? 1 : row === hs && south ? -1 : 0;
    for (let col = 0; col <= ws; col++) {
      const u = col / ws, phi = phiStart + phiLength * u;
      const p: Point = [-ring * Math.cos(phi), y, ring * Math.sin(phi)];
      mesh.vertex(p, unit(p), u + pole / (2 * ws), 1 - v);
      if (row === hs || col === ws) continue;
      const i = row * (ws + 1) + col, below = i + ws + 1;
      if (row > 0 || thetaStart > 0) mesh.indices.push(i + 1, i, below + 1);
      if (row + 1 < hs || !south) mesh.indices.push(i, below, below + 1);
    }
  }
  return mesh.finish();
}

/**
 * A cylinder or truncated cone along y, centred at the origin, `radiusTop` at +height/2 and `radiusBottom` at
 * −height/2 (three.js's CylinderGeometry). Groups: 0 the side, 1 the top cap, 2 the bottom cap (a cap of radius 0,
 * or every cap when `openEnded`, is left out). theta 0 is +z, then towards +x; `thetaStart` and `thetaLength` cut
 * it around y. The side's u runs once around, v from the top (0) down; each cap has a disc of uv centred at 0.5.
 */
export function cylinder(options: CylinderOptions): Geometry;
export function cylinder(
  radiusTop?: number, radiusBottom?: number, height?: number, radialSegments?: number, heightSegments?: number, openEnded?: boolean, thetaStart?: number, thetaLength?: number,
): Geometry;
export function cylinder(
  radiusTop: number | CylinderOptions = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = TAU,
): Geometry {
  if (typeof radiusTop === 'object' && radiusTop !== null) {
    const { radius = 1 } = radiusTop;
    ({ radiusTop = radius, radiusBottom = radius, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = TAU } = radiusTop);
  }
  const fn = 'cylinder';
  finite(fn, 'radiusTop', radiusTop); finite(fn, 'radiusBottom', radiusBottom); nonZero(fn, 'height', height);
  finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const rs = count(fn, 'radialSegments', radialSegments), hs = count(fn, 'heightSegments', heightSegments);
  const mesh = new Surface();
  const stride = rs + 1, slope = (radiusBottom - radiusTop) / height;
  const directions = Array.from({ length: stride }, (_, i) => {
    const angle = thetaStart + thetaLength * (i / rs);
    return [Math.sin(angle), Math.cos(angle)];
  });
  for (let row = 0; row <= hs; row++) {
    const t = row / hs, y = height / 2 - t * height;
    const radius = radiusTop + t * (radiusBottom - radiusTop);
    directions.forEach(([x, z], col) => mesh.vertex([radius * x, y, radius * z], unit([x, slope, z]), col / rs, 1 - t));
  }
  for (let cell = 0; cell < rs * hs; cell++) {
    const row = cell % hs, a = row * stride + Math.floor(cell / hs), b = a + stride;
    if (row !== 0 || radiusTop > 0) mesh.indices.push(a, b, a + 1);
    if (row !== hs - 1 || radiusBottom > 0) mesh.indices.push(b, b + 1, a + 1);
  }
  mesh.group(0, 0);
  for (const side of [1, -1]) {
    const radius = side > 0 ? radiusTop : radiusBottom;
    if (openEnded === true || radius <= 0) continue;
    const start = mesh.indices.length, center = mesh.positions.length / 3;
    const y = side * height / 2, n: Point = [0, side, 0];
    for (let i = 0; i < rs; i++) mesh.vertex([0, y, 0], n, 0.5, 0.5);
    directions.forEach(([x, z], i) => {
      mesh.vertex([radius * x, y, radius * z], n, (1 + z) / 2, (1 + side * x) / 2);
      if (i === rs) return;
      const edge = center + rs + i;
      mesh.indices.push(edge + Number(side < 0), edge + Number(side > 0), center + i);
    });
    mesh.group(side > 0 ? 1 : 2, start);
  }
  return mesh.finish();
}

/** A cone along y, its tip at +height/2 (three.js's ConeGeometry: a cylinder with radiusTop 0; groups 0 and 2). */
export function cone(options: ConeOptions): Geometry;
export function cone(
  radius?: number, height?: number, radialSegments?: number, heightSegments?: number, openEnded?: boolean, thetaStart?: number, thetaLength?: number,
): Geometry;
export function cone(
  radius: number | ConeOptions = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = TAU,
): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = TAU } = radius);
  }
  return cylinder(0, radius, height, radialSegments, heightSegments, openEnded, thetaStart, thetaLength);
}

/**
 * A capsule along y (three.js's CapsuleGeometry): a cylinder of `radius` whose straight part is `height` long
 * (so it is height + 2 · radius long in all), with hemispherical ends of `capSegments` rows, `radialSegments`
 * around and `heightSegments` along the straight part. v runs by arc length from the top (0) to the bottom (1).
 */
export function capsule(options: CapsuleOptions): Geometry;
export function capsule(radius?: number, height?: number, capSegments?: number, radialSegments?: number, heightSegments?: number): Geometry;
export function capsule(radius: number | CapsuleOptions = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1 } = radius);
  }
  const fn = 'capsule';
  finite(fn, 'radius', radius); finite(fn, 'height', height);
  height = Math.max(0, height);
  const cs = clamped(fn, 'capSegments', capSegments, 1), rs = clamped(fn, 'radialSegments', radialSegments, 3);
  const hs = clamped(fn, 'heightSegments', heightSegments, 1);
  const mesh = new Surface(), rows = cs * 2 + hs;
  const capLength = radius * Math.PI / 2;
  for (let row = 0; row <= rows; row++) {
    const top = row > cs + hs, bottom = row <= cs;
    const t = bottom ? row / cs : top ? (row - cs - hs) / cs : (row - cs) / hs;
    const a = t * Math.PI / 2;
    const radial = bottom ? radius * Math.sin(a) : top ? radius * Math.cos(a) : radius;
    const tip = bottom ? -radius * Math.cos(a) : top ? radius * Math.sin(a) : 0;
    const y = tip + (bottom ? -height / 2 : top ? height / 2 : t * height - height / 2);
    const length = bottom ? t * capLength : top ? capLength + height + t * capLength : capLength + t * height;
    const v = Math.max(0, Math.min(1, length / (height + 2 * capLength)));
    for (let col = 0; col <= rs; col++) {
      const u = col / rs, x = -radial * Math.cos(TAU * u), z = radial * Math.sin(TAU * u);
      mesh.vertex([x, y, z], unit([x, tip, z]), u + (Number(row === 0) - Number(row === rows)) / (2 * rs), v);
    }
  }
  mesh.grid(rs, rows, CAPSULE_QUAD);
  return mesh.finish();
}

/**
 * A torus around the z axis, in the xy plane (three.js's TorusGeometry): `radius` from the centre to the middle of
 * the tube, `tube` the tube's radius, `radialSegments` around the tube and `tubularSegments` around the ring;
 * `arc` cuts the ring, `thetaStart` and `thetaLength` the tube. u runs around the ring, v around the tube.
 */
export function torus(options: TorusOptions): Geometry;
export function torus(
  radius?: number, tube?: number, radialSegments?: number, tubularSegments?: number, arc?: number, thetaStart?: number, thetaLength?: number,
): Geometry;
export function torus(
  radius: number | TorusOptions = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = TAU, thetaStart = 0, thetaLength = TAU,
): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = TAU, thetaStart = 0, thetaLength = TAU } = radius);
  }
  const fn = 'torus';
  finite(fn, 'radius', radius); finite(fn, 'tube', tube); finite(fn, 'arc', arc);
  finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const rs = count(fn, 'radialSegments', radialSegments), ts = count(fn, 'tubularSegments', tubularSegments);
  const mesh = new Surface();
  for (let i = 0; i < (rs + 1) * (ts + 1); i++) {
    const u = (i % (ts + 1)) / ts, v = Math.floor(i / (ts + 1)) / rs;
    const angle = thetaStart + v * thetaLength;
    const x = Math.cos(arc * u), y = Math.sin(arc * u), ring = radius + tube * Math.cos(angle);
    const p: Point = [ring * x, ring * y, tube * Math.sin(angle)];
    mesh.vertex(p, unit(subtract(p, [radius * x, radius * y, 0])), u, v);
  }
  mesh.grid(ts, rs, TORUS_QUAD);
  return mesh.finish();
}

/**
 * A torus knot (three.js's TorusKnotGeometry): a tube of radius `tube` around a (p, q) knot of `radius`, winding p
 * times around its axis of rotational symmetry and q times around a circle in its interior.
 */
export function torusKnot(options: TorusKnotOptions): Geometry;
export function torusKnot(radius?: number, tube?: number, tubularSegments?: number, radialSegments?: number, p?: number, q?: number): Geometry;
export function torusKnot(radius: number | TorusKnotOptions = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3 } = radius);
  }
  const fn = 'torusKnot';
  const knotRadius = finite(fn, 'radius', radius);
  finite(fn, 'tube', tube); nonZero(fn, 'p', p); finite(fn, 'q', q);
  const ts = count(fn, 'tubularSegments', tubularSegments), rs = count(fn, 'radialSegments', radialSegments);
  function center(angle: number): Point {
    const phase = q / p * angle, distance = knotRadius * (2 + Math.cos(phase)) / 2;
    return [distance * Math.cos(angle), distance * Math.sin(angle), knotRadius / 2 * Math.sin(phase)];
  }
  const mesh = new Surface();
  for (let row = 0; row <= ts; row++) {
    const angle = (row / ts) * p * TAU, origin = center(angle), ahead = center(angle + 0.01);
    const tangent = subtract(ahead, origin);
    const sum: Point = [ahead[0] + origin[0], ahead[1] + origin[1], ahead[2] + origin[2]];
    const axis = cross(tangent, sum);
    const across = unit(cross(axis, tangent)), up = unit(axis);
    for (let col = 0; col <= rs; col++) {
      const phase = TAU * (col / rs), a = -tube * Math.cos(phase), b = tube * Math.sin(phase);
      const point = origin.map((x, k) => x + (a * across[k] + b * up[k])) as Point;
      mesh.vertex(point, unit(subtract(point, origin)), row / ts, col / rs);
    }
  }
  mesh.grid(rs, ts);
  return mesh.finish();
}

// ---------------------------------------------------------------------------
// Surfaces from a profile or a path

export function vec2Of(where: string, p: Vec2Like): [number, number] {
  let x: number, y: number;
  if (p !== null && typeof p === 'object' && 'x' in p && !('length' in p)) {
    x = p.x; y = p.y;
  } else if (p !== null && typeof p === 'object' && typeof (p as ArrayLike<number>).length === 'number' && (p as ArrayLike<number>).length >= 2) {
    x = (p as ArrayLike<number>)[0]; y = (p as ArrayLike<number>)[1];
  } else {
    return fail(`${where} is not a 2D point (two numbers, or an object with x and y)`);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) fail(`${where} is (${x}, ${y}), not two finite numbers`);
  return [x, y];
}

/**
 * A surface of revolution about y (three.js's LatheGeometry): the profile `points` (x the distance from the axis,
 * y the height; at least 2, no two consecutive ones equal) turned by `phiLength` from `phiStart` in `segments`
 * steps (phi 0 at +z, then towards +x). Normals face the side the profile's right-hand normal (dy, −dx) points to,
 * so a profile from the bottom up gives outward normals. u runs around, v along the profile from its last point
 * (0) to its first (1).
 */
export function lathe(points: readonly Vec2Like[] | undefined, options: LatheOptions): Geometry;
export function lathe(points?: readonly Vec2Like[], segments?: number, phiStart?: number, phiLength?: number): Geometry;
export function lathe(
  points: readonly Vec2Like[] = [[0, -0.5], [0.5, 0], [0, 0.5]], segments: number | LatheOptions = 12, phiStart = 0, phiLength = TAU,
): Geometry {
  if (typeof segments === 'object' && segments !== null) {
    ({ segments = 12, phiStart = 0, phiLength = TAU } = segments);
  }
  const fn = 'lathe';
  if (!Array.isArray(points) || points.length < 2) fail(`${fn}: points needs at least 2 points, got ${Array.isArray(points) ? points.length : typeof points}`);
  const pts = points.map((p, i) => vec2Of(`${fn}: points[${i}]`, p));
  for (let j = 1; j < pts.length; j++) {
    if (pts[j][0] === pts[j - 1][0] && pts[j][1] === pts[j - 1][1]) fail(`${fn}: points[${j}] equals points[${j - 1}], which leaves no direction for a normal`);
  }
  const n = count(fn, 'segments', segments);
  finite(fn, 'phiStart', phiStart); finite(fn, 'phiLength', phiLength);
  phiLength = Math.max(0, Math.min(TAU, phiLength));
  const mesh = new Surface(), last = pts.length - 1;
  const profile = pts.map((_, j) => {
    const low = pts[Math.max(0, j - 1)], high = pts[Math.min(j + 1, last)];
    const normal = unit([high[1] - low[1], low[0] - high[0], 0]);
    if (normal[0] === 0 && normal[1] === 0) fail(`${fn}: the profile turns back on itself at points[${j}]`);
    return normal;
  });
  for (let i = 0; i <= n; i++) {
    const angle = phiStart + i * (1 / n) * phiLength, x = Math.sin(angle), z = Math.cos(angle);
    pts.forEach(([r, y], j) => {
      const [radial, vertical] = profile[j];
      mesh.vertex([r * x, y, r * z], [radial * x, vertical, radial * z], i / n, j / last);
    });
  }
  mesh.grid(last, n, LATHE_QUAD);
  return mesh.finish();
}

/**
 * A tube of `radius` along `path` (three.js's TubeGeometry), `tubularSegments` steps of equal arc length along it
 * and `radialSegments` around; `closed` joins its end to its start (for a closed curve). The frames are three's
 * (parallel transport, see curves.ts), so the same path gives the same vertices. Without a path, three's default:
 * a quadratic Bézier curve from (−1, −1, 0) through (−1, 1, 0) to (1, 1, 0). u runs along the path, v around.
 */
export function tube(path: Curve | undefined, options: TubeOptions): Geometry;
export function tube(path?: Curve, tubularSegments?: number, radius?: number, radialSegments?: number, closed?: boolean): Geometry;
export function tube(
  path: Curve = quadraticBezierCurve([-1, -1, 0], [-1, 1, 0], [1, 1, 0]), tubularSegments: number | TubeOptions = 64, radius = 1, radialSegments = 8, closed = false,
): Geometry {
  if (typeof tubularSegments === 'object' && tubularSegments !== null) {
    ({ tubularSegments = 64, radius = 1, radialSegments = 8, closed = false } = tubularSegments);
  }
  const fn = 'tube';
  if (!path || typeof path.getPoint !== 'function') fail(`${fn}: path is not a curve (an object with getPoint(t))`);
  finite(fn, 'radius', radius);
  const ts = count(fn, 'tubularSegments', tubularSegments), rs = count(fn, 'radialSegments', radialSegments);
  const frames = curveFrames(path, ts, closed === true);
  const mesh = new Surface();
  for (let row = 0; row <= ts; row++) {
    const section = closed === true && row === ts ? 0 : row;
    const center = frames.points[section], across = frames.normals[section], up = frames.binormals[section];
    for (let col = 0; col <= rs; col++) {
      const angle = TAU * (col / rs), a = -Math.cos(angle), b = Math.sin(angle);
      const normal = unit(across.map((x, k) => a * x + b * up[k]) as Point);
      mesh.vertex(center.map((x, k) => x + radius * normal[k]) as Point, normal, row / ts, col / rs);
    }
  }
  mesh.grid(rs, ts);
  return mesh.finish();
}

// ---------------------------------------------------------------------------
// Polyhedra

/**
 * A polyhedron of `radius` (three.js's PolyhedronGeometry): the triangles `indices` over the points `vertices`
 * (x, y, z each), every face split into (detail + 1)² triangles and every vertex pushed onto the sphere. Every
 * triangle has vertices of its own (three's is not indexed; `indices` here are 0, 1, 2, …). With detail 0 the normals
 * are the faces' (flat), else the sphere's (smooth). uv is the vertex's longitude and latitude, as three's, with its
 * fix at the seam (u above 1 there).
 */
export function polyhedron(vertices: ArrayLike<number>, indices: ArrayLike<number>, options: PolyhedronOptions): Geometry;
export function polyhedron(vertices: ArrayLike<number>, indices: ArrayLike<number>, radius?: number, detail?: number): Geometry;
export function polyhedron(
  vertices: ArrayLike<number>, indices: ArrayLike<number>, radius: number | PolyhedronOptions = 1, detail = 0,
): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, detail = 0 } = radius);
  }
  const fn = 'polyhedron';
  if (!vertices || vertices.length < 9 || vertices.length % 3 !== 0) fail(`${fn}: vertices has ${vertices?.length} numbers, expected 3 per point and at least 3 points`);
  for (let i = 0; i < vertices.length; i++) finite(fn, `vertices[${i}]`, vertices[i]);
  const points = vertices.length / 3;
  if (!indices || indices.length === 0 || indices.length % 3 !== 0) fail(`${fn}: indices has ${indices?.length} entries, expected 3 per triangle`);
  for (let i = 0; i < indices.length; i++) {
    const k = indices[i];
    if (!(Number.isInteger(k) && k >= 0 && k < points)) fail(`${fn}: indices[${i}] is ${k}, not a point (an integer from 0 to ${points - 1})`);
  }
  const outerRadius = finite(fn, 'radius', radius);
  const d = count(fn, 'detail', detail, 0);
  if (d > 256) fail(`${fn}: detail is ${detail}, more than 256`);
  const mesh = new Surface(), layers = d + 1;
  const longitude = (x: number, z: number) => 0.5 + Math.atan2(z, -x) / TAU;
  function triangle(a: Point, b: Point, c: Point): void {
    const corners = [a, b, c];
    const centerU = longitude(a[0] + b[0] + c[0], a[2] + b[2] + c[2]);
    const us = corners.map(([x, , z]) => {
      if (x === 0 && z === 0) return centerU;
      const u = longitude(x, z);
      return u === 1 && centerU < 0.5 ? 0 : u;
    });
    const wraps = Math.max(...us) > 0.9 && Math.min(...us) < 0.1;
    const stored = corners.map(p => p.map(Math.fround) as Point);
    const face = d === 0 ? unit(cross(subtract(stored[2], stored[1]), subtract(stored[0], stored[1])).map(Math.fround) as Point) : null;
    for (let k = 0; k < 3; k++) {
      const [x, y, z] = corners[k];
      const v = 1 - (0.5 + Math.atan2(-y, Math.sqrt(x * x + z * z)) / Math.PI);
      mesh.indices.push(mesh.indices.length);
      mesh.vertex(corners[k], face ?? unit(stored[k]), us[k] + Number(wraps && us[k] < 0.2), v);
    }
  }

  for (let f = 0; f < indices.length; f += 3) {
    const a = 3 * indices[f], b = 3 * indices[f + 1], c = 3 * indices[f + 2];
    function row(level: number): Point[] {
      const width = layers - level, t = level / layers;
      return Array.from({ length: width + 1 }, (_, step) => {
        const p: Point = [0, 0, 0];
        for (let k = 0; k < 3; k++) {
          const left = vertices[a + k] + t * (vertices[c + k] - vertices[a + k]);
          const right = vertices[b + k] + t * (vertices[c + k] - vertices[b + k]);
          p[k] = width === 0 ? left : left + (step / width) * (right - left);
        }
        return unit(p).map(v => v * outerRadius) as Point;
      });
    }
    let lower = row(0);
    for (let i = 1; i <= layers; i++) {
      const upper = row(i);
      for (let j = 0; j < upper.length; j++) {
        triangle(lower[j + 1], upper[j], lower[j]);
        if (j + 1 < upper.length) triangle(lower[j + 1], upper[j + 1], upper[j]);
      }
      lower = upper;
    }
  }
  return mesh.finish();
}

/** A tetrahedron inscribed in the four alternating corners of a cube. */
export function tetrahedron(options: PolyhedronOptions): Geometry;
export function tetrahedron(radius?: number, detail?: number): Geometry;
export function tetrahedron(radius: number | PolyhedronOptions = 1, detail = 0): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, detail = 0 } = radius);
  }
  const points = [1, -1].flatMap(z => [1, -1].flatMap(y => [y * z, y, z]));
  // Equator viewed from the last corner, then the three sides incident on it.
  const belt = [2, 1, 0];
  const faces = [...belt];
  for (const i of [2, 1, 0]) faces.push(belt[i], 3, belt[(i + 1) % 3]);
  return polyhedron(points, faces, radius, detail);
}

export function octahedron(options: PolyhedronOptions): Geometry;
export function octahedron(radius?: number, detail?: number): Geometry;
export function octahedron(radius: number | PolyhedronOptions = 1, detail = 0): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, detail = 0 } = radius);
  }
  const points = [1, 0, 0, -1, 0, 0];
  for (let i = 0; i < 4; i++) points.push(0, [1, 0, -1, 0][i], [0, 1, 0, -1][i]);
  const faces: number[] = [];
  for (const pole of [0, 1]) {
    const direction = pole === 0 ? 1 : -1;
    for (let i = 0; i < 4; i++) faces.push(pole, 2 + ((4 + direction * i) % 4), 2 + ((8 + direction * (i + 1)) % 4));
  }
  return polyhedron(points, faces, radius, detail);
}

const PHI = (1 + Math.sqrt(5)) / 2;

export function icosahedron(options: PolyhedronOptions): Geometry;
export function icosahedron(radius?: number, detail?: number): Geometry;
export function icosahedron(radius: number | PolyhedronOptions = 1, detail = 0): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, detail = 0 } = radius);
  }
  // Two polar caps joined by a staggered belt of ten triangles.
  const north = [-1, PHI, 0], south = [1, -PHI, 0];
  const ring = [[-PHI, 0, 1], [0, 1, PHI], [1, PHI, 0], [0, 1, -PHI], [-PHI, 0, -1]];
  const opposite = ring.map(p => p.map(v => v === 0 ? 0 : -v));
  const points = [north, south, ...ring, ...opposite].flat();
  const top = (i: number) => 2 + (10 + i) % 5;
  const bottom = (i: number) => 7 + (10 + i) % 5;
  const faces: number[] = [];
  for (let i = 0; i < 5; i++) faces.push(0, top(i), top(i + 1));
  for (let i = 1; i >= -3; i--) faces.push(top(i + 1), top(i), bottom(i + 3));
  for (let i = 4; i >= 0; i--) faces.push(1, bottom(i), bottom(i - 1));
  for (let i = 0; i >= -4; i--) faces.push(bottom(i + 3), bottom(i + 4), top(i + 1));
  return polyhedron(points, faces, radius, detail);
}

export function dodecahedron(options: PolyhedronOptions): Geometry;
export function dodecahedron(radius?: number, detail?: number): Geometry;
export function dodecahedron(radius: number | PolyhedronOptions = 1, detail = 0): Geometry {
  if (typeof radius === 'object' && radius !== null) {
    ({ radius = 1, detail = 0 } = radius);
  }
  const points: Point[] = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) points.push([x, y, z]);
  for (const axis of [0, 2, 1]) {
    for (const minor of [-1, 1]) for (const major of [-1, 1]) {
      const p: Point = [0, 0, 0];
      p[(axis + 1) % 3] = minor / PHI;
      p[(axis + 2) % 3] = major * PHI;
      points.push(p);
    }
  }
  // One directed boundary edge fixes both the face and the UV seam of its
  // triangle fan. Find the remaining corners by walking the regular solid.
  const edges = [[3,11],[7,19],[17,4],[8,0],[0,12],[6,10],[2,16],[18,1],[4,14],[11,9],[19,5],[1,12]];
  const adjacent = points.map(a => points.flatMap((b, i) => {
    const delta = subtract(a, b);
    return Math.abs(Math.hypot(...delta) - 2 / PHI) < 1e-8 ? [i] : [];
  }));
  const faces: number[] = [];
  for (const [anchor, second] of edges) {
    let prev = anchor, next = second;
    for (let i = 0; i < 3; i++) {
      const corner = adjacent[next].find(k => {
        if (k === prev) return false;
        const normal = cross(subtract(points[next], points[prev]), subtract(points[k], points[next]));
        return normal.reduce((sum, v, j) => sum + v * points[next][j], 0) > 0;
      })!;
      faces.push(anchor, next, corner);
      prev = next;
      next = corner;
    }
  }
  return polyhedron(points.flat(), faces, radius, detail);
}
