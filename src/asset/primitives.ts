// Primitive solids as plain arrays: the geometry classes of three.js r187 with their parameter names, order and
// defaults, so `new BoxGeometry(2, 1, 1)` becomes `box(2, 1, 1)`. Each returns positions, normals, uvs, indices
// and three's material groups; hand them to buildMesh (`buildMesh({ name, ...box(2, 1, 1) })`) or to a model
// (model.ts), which bakes transforms and materials and calls buildMesh. Tangents are left to buildMesh.
//
// The same vertices, normals, triangles (counter-clockwise front faces, +Y up) and groups as three's, in the same
// order. One difference, on purpose: v is 1 − three's v. Zorza's UV origin is the top left of the image, as
// glTF's (ARCHITECTURE §2), and three's generators assume its image textures' default flipY, which puts the
// origin at the bottom left, so this way an image lands on each face as it does in three.js.
//
// Ported from three.js r187 (src/geometries/*.js), MIT License, Copyright © 2010-2026 three.js authors; full notice
// in THIRD_PARTY_NOTICES.md. The arithmetic keeps three's order of operations, so the float32 arrays equal three's
// bit for bit (uvs once v is flipped) where the JavaScript engine's Math functions agree:
// bench/geometry/three-primitives.ts compares them with the vendored three in Node (all 33 of its calls equal), and
// test/asset/primitives.test.ts checks fingerprints of three's arrays (counts, groups and triangles exactly, the
// floats within a tolerance) without it.
//
// Segment counts are rounded down; where three clamps one to a minimum the same minimum applies, and where three
// would compute NaN (no segments, a zero radius under a division) this fails with an EngineError instead.
// Load-time code: it allocates.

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

const TAU = Math.PI * 2;

function finite(fn: string, name: string, v: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${fn}: ${name} is ${v}, not a finite number`);
  return v;
}

/** A segment count rounded down, at least `min`. */
function count(fn: string, name: string, v: number, min = 1): number {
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

/**
 * The arrays as float32 and uint32, v flipped to Zorza's top-left origin (see the header): 1 minus three's
 * float32 v, so it is exactly what flipping three's array gives.
 */
function geometry(vertices: number[], normals: number[] | Float32Array, uvs: number[], indices: number[] | null, groups: GeometryGroup[] = []): Geometry {
  const uv = new Float32Array(uvs.length);
  for (let i = 0; i < uvs.length; i += 2) {
    uv[i] = uvs[i];
    uv[i + 1] = 1 - Math.fround(uvs[i + 1]);
  }
  let index: Uint32Array;
  if (indices) index = Uint32Array.from(indices);
  else {
    index = new Uint32Array(vertices.length / 3);
    for (let i = 0; i < index.length; i++) index[i] = i;
  }
  return {
    positions: Float32Array.from(vertices),
    normals: normals instanceof Float32Array ? normals : Float32Array.from(normals),
    uvs: uv,
    indices: index,
    groups,
  };
}

/** Scales (x, y, z) to unit length as three's Vector3.normalize does (multiplying by 1 / length). */
function pushUnit(out: number[], x: number, y: number, z: number): void {
  const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
  out.push(x * inv, y * inv, z * inv);
}

// ---------------------------------------------------------------------------
// Boxes, planes, discs

/**
 * A box centred at the origin, `width` along x, `height` along y, `depth` along z (three.js's BoxGeometry). Six
 * groups, material index 0 to 5 for the faces +x, −x, +y, −y, +z, −z. Each face is a grid of its own vertices, so
 * the edges are sharp; its image is upright seen from outside, with the +y and −y faces upright seen from +z.
 */
export function box(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1): Geometry {
  const fn = 'box';
  finite(fn, 'width', width); finite(fn, 'height', height); finite(fn, 'depth', depth);
  const ws = count(fn, 'widthSegments', widthSegments), hs = count(fn, 'heightSegments', heightSegments);
  const ds = count(fn, 'depthSegments', depthSegments);
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  const groups: GeometryGroup[] = [];
  let numberOfVertices = 0, groupStart = 0;
  const vector = [0, 0, 0];
  const buildPlane = (
    u: number, v: number, w: number, udir: number, vdir: number, pw: number, ph: number, pd: number, gridX: number, gridY: number,
    materialIndex: number,
  ): void => {
    const segmentWidth = pw / gridX, segmentHeight = ph / gridY;
    const widthHalf = pw / 2, heightHalf = ph / 2, depthHalf = pd / 2;
    const gridX1 = gridX + 1, gridY1 = gridY + 1;
    let vertexCounter = 0, groupCount = 0;
    for (let iy = 0; iy < gridY1; iy++) {
      const y = iy * segmentHeight - heightHalf;
      for (let ix = 0; ix < gridX1; ix++) {
        const x = ix * segmentWidth - widthHalf;
        vector[u] = x * udir;
        vector[v] = y * vdir;
        vector[w] = depthHalf;
        vertices.push(vector[0], vector[1], vector[2]);
        vector[u] = 0;
        vector[v] = 0;
        vector[w] = pd > 0 ? 1 : -1;
        normals.push(vector[0], vector[1], vector[2]);
        uvs.push(ix / gridX, 1 - iy / gridY);
        vertexCounter++;
      }
    }
    for (let iy = 0; iy < gridY; iy++) {
      for (let ix = 0; ix < gridX; ix++) {
        const a = numberOfVertices + ix + gridX1 * iy;
        const b = numberOfVertices + ix + gridX1 * (iy + 1);
        const c = numberOfVertices + (ix + 1) + gridX1 * (iy + 1);
        const d = numberOfVertices + (ix + 1) + gridX1 * iy;
        indices.push(a, b, d, b, c, d);
        groupCount += 6;
      }
    }
    groups.push({ start: groupStart, count: groupCount, materialIndex });
    groupStart += groupCount;
    numberOfVertices += vertexCounter;
  };
  const X = 0, Y = 1, Z = 2;
  buildPlane(Z, Y, X, -1, -1, depth, height, width, ds, hs, 0);
  buildPlane(Z, Y, X, 1, -1, depth, height, -width, ds, hs, 1);
  buildPlane(X, Z, Y, 1, 1, width, depth, height, ws, ds, 2);
  buildPlane(X, Z, Y, 1, -1, width, depth, -height, ws, ds, 3);
  buildPlane(X, Y, Z, 1, -1, width, height, depth, ws, hs, 4);
  buildPlane(X, Y, Z, -1, -1, width, height, -depth, ws, hs, 5);
  return geometry(vertices, normals, uvs, indices, groups);
}

/**
 * A rectangle in the xy plane facing +z, centred at the origin (three.js's PlaneGeometry). For a floor, turn it by
 * −90° about x: `{ rotation: [-Math.PI / 2, 0, 0] }` in a model.
 */
export function plane(width = 1, height = 1, widthSegments = 1, heightSegments = 1): Geometry {
  const fn = 'plane';
  finite(fn, 'width', width); finite(fn, 'height', height);
  const gridX = count(fn, 'widthSegments', widthSegments), gridY = count(fn, 'heightSegments', heightSegments);
  const widthHalf = width / 2, heightHalf = height / 2;
  const gridX1 = gridX + 1, gridY1 = gridY + 1;
  const segmentWidth = width / gridX, segmentHeight = height / gridY;
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  for (let iy = 0; iy < gridY1; iy++) {
    const y = iy * segmentHeight - heightHalf;
    for (let ix = 0; ix < gridX1; ix++) {
      const x = ix * segmentWidth - widthHalf;
      vertices.push(x, -y, 0);
      normals.push(0, 0, 1);
      uvs.push(ix / gridX, 1 - iy / gridY);
    }
  }
  for (let iy = 0; iy < gridY; iy++) {
    for (let ix = 0; ix < gridX; ix++) {
      const a = ix + gridX1 * iy;
      const b = ix + gridX1 * (iy + 1);
      const c = ix + 1 + gridX1 * (iy + 1);
      const d = ix + 1 + gridX1 * iy;
      indices.push(a, b, d, b, c, d);
    }
  }
  return geometry(vertices, normals, uvs, indices);
}

/**
 * A disc (or a sector of one, from `thetaStart` over `thetaLength`, counter-clockwise from +x) in the xy plane
 * facing +z (three.js's CircleGeometry): a centre vertex and a fan of `segments` (at least 3) triangles.
 */
export function circle(radius = 1, segments = 32, thetaStart = 0, thetaLength = TAU): Geometry {
  const fn = 'circle';
  nonZero(fn, 'radius', radius); finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const n = clamped(fn, 'segments', segments, 3);
  const indices: number[] = [], vertices: number[] = [0, 0, 0], normals: number[] = [0, 0, 1], uvs: number[] = [0.5, 0.5];
  for (let s = 0, i = 3; s <= n; s++, i += 3) {
    const segment = thetaStart + s / n * thetaLength;
    vertices.push(radius * Math.cos(segment), radius * Math.sin(segment), 0);
    normals.push(0, 0, 1);
    uvs.push((vertices[i] / radius + 1) / 2, (vertices[i + 1] / radius + 1) / 2);
  }
  for (let i = 1; i <= n; i++) indices.push(i, i + 1, 0);
  return geometry(vertices, normals, uvs, indices);
}

/**
 * A flat ring (or a sector of one) in the xy plane facing +z, between `innerRadius` and `outerRadius`
 * (three.js's RingGeometry): `thetaSegments` (at least 3) around, `phiSegments` (at least 1) across.
 */
export function ring(innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = TAU): Geometry {
  const fn = 'ring';
  finite(fn, 'innerRadius', innerRadius); nonZero(fn, 'outerRadius', outerRadius);
  finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const ts = clamped(fn, 'thetaSegments', thetaSegments, 3), ps = clamped(fn, 'phiSegments', phiSegments, 1);
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  let radius = innerRadius;
  const radiusStep = (outerRadius - innerRadius) / ps;
  for (let j = 0; j <= ps; j++) {
    for (let i = 0; i <= ts; i++) {
      const segment = thetaStart + i / ts * thetaLength;
      const x = radius * Math.cos(segment), y = radius * Math.sin(segment);
      vertices.push(x, y, 0);
      normals.push(0, 0, 1);
      uvs.push((x / outerRadius + 1) / 2, (y / outerRadius + 1) / 2);
    }
    radius += radiusStep;
  }
  for (let j = 0; j < ps; j++) {
    const level = j * (ts + 1);
    for (let i = 0; i < ts; i++) {
      const segment = i + level;
      const a = segment, b = segment + ts + 1, c = segment + ts + 2, d = segment + 1;
      indices.push(a, b, d, b, c, d);
    }
  }
  return geometry(vertices, normals, uvs, indices);
}

// ---------------------------------------------------------------------------
// Round solids

/**
 * A sphere centred at the origin (three.js's SphereGeometry), `widthSegments` (at least 3) around y and
 * `heightSegments` (at least 2) from the top down. `phiStart` and `phiLength` cut it around y (phi 0 at −x, then
 * towards +z), `thetaStart` and `thetaLength` from the top (+y) down; a cut sphere is open. u runs once around,
 * v from the top (0) to the bottom (1); the pole rows are offset by half a segment in u, as three's.
 */
export function sphere(radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = TAU, thetaStart = 0, thetaLength = Math.PI): Geometry {
  const fn = 'sphere';
  finite(fn, 'radius', radius); finite(fn, 'phiStart', phiStart); finite(fn, 'phiLength', phiLength);
  finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const ws = clamped(fn, 'widthSegments', widthSegments, 3), hs = clamped(fn, 'heightSegments', heightSegments, 2);
  const thetaEnd = Math.min(thetaStart + thetaLength, Math.PI);
  let index = 0;
  const grid: number[][] = [];
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  for (let iy = 0; iy <= hs; iy++) {
    const row: number[] = [];
    const v = iy / hs;
    const theta = thetaStart + v * thetaLength;
    const y = radius * Math.cos(theta);
    const ringRadius = Math.sqrt(radius * radius - y * y);
    let uOffset = 0;
    if (iy === 0 && thetaStart === 0) uOffset = 0.5 / ws;
    else if (iy === hs && thetaEnd === Math.PI) uOffset = -0.5 / ws;
    for (let ix = 0; ix <= ws; ix++) {
      const u = ix / ws;
      const phi = phiStart + u * phiLength;
      const x = -ringRadius * Math.cos(phi), z = ringRadius * Math.sin(phi);
      vertices.push(x, y, z);
      pushUnit(normals, x, y, z);
      uvs.push(u + uOffset, 1 - v);
      row.push(index++);
    }
    grid.push(row);
  }
  for (let iy = 0; iy < hs; iy++) {
    for (let ix = 0; ix < ws; ix++) {
      const a = grid[iy][ix + 1], b = grid[iy][ix], c = grid[iy + 1][ix], d = grid[iy + 1][ix + 1];
      if (iy !== 0 || thetaStart > 0) indices.push(a, b, d);
      if (iy !== hs - 1 || thetaEnd < Math.PI) indices.push(b, c, d);
    }
  }
  return geometry(vertices, normals, uvs, indices);
}

/**
 * A cylinder or truncated cone along y, centred at the origin, `radiusTop` at +height/2 and `radiusBottom` at
 * −height/2 (three.js's CylinderGeometry). Groups: 0 the side, 1 the top cap, 2 the bottom cap (a cap of radius 0,
 * or every cap when `openEnded`, is left out). theta 0 is +z, then towards +x; `thetaStart` and `thetaLength` cut
 * it around y. The side's u runs once around, v from the top (0) down; each cap has a disc of uv centred at 0.5.
 */
export function cylinder(
  radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = TAU,
): Geometry {
  const fn = 'cylinder';
  finite(fn, 'radiusTop', radiusTop); finite(fn, 'radiusBottom', radiusBottom); nonZero(fn, 'height', height);
  finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const rs = count(fn, 'radialSegments', radialSegments), hs = count(fn, 'heightSegments', heightSegments);
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  const groups: GeometryGroup[] = [];
  let index = 0, groupStart = 0;
  const halfHeight = height / 2;

  // The side.
  {
    const rows: number[][] = [];
    let groupCount = 0;
    const slope = (radiusBottom - radiusTop) / height;
    for (let y = 0; y <= hs; y++) {
      const row: number[] = [];
      const v = y / hs;
      const radius = v * (radiusBottom - radiusTop) + radiusTop;
      for (let x = 0; x <= rs; x++) {
        const u = x / rs;
        const theta = u * thetaLength + thetaStart;
        const sinTheta = Math.sin(theta), cosTheta = Math.cos(theta);
        vertices.push(radius * sinTheta, -v * height + halfHeight, radius * cosTheta);
        pushUnit(normals, sinTheta, slope, cosTheta);
        uvs.push(u, 1 - v);
        row.push(index++);
      }
      rows.push(row);
    }
    for (let x = 0; x < rs; x++) {
      for (let y = 0; y < hs; y++) {
        const a = rows[y][x], b = rows[y + 1][x], c = rows[y + 1][x + 1], d = rows[y][x + 1];
        if (radiusTop > 0 || y !== 0) { indices.push(a, b, d); groupCount += 3; }
        if (radiusBottom > 0 || y !== hs - 1) { indices.push(b, c, d); groupCount += 3; }
      }
    }
    groups.push({ start: groupStart, count: groupCount, materialIndex: 0 });
    groupStart += groupCount;
  }

  const cap = (top: boolean): void => {
    const centerIndexStart = index;
    let groupCount = 0;
    const radius = top ? radiusTop : radiusBottom;
    const sign = top ? 1 : -1;
    for (let x = 1; x <= rs; x++) {
      vertices.push(0, halfHeight * sign, 0);
      normals.push(0, sign, 0);
      uvs.push(0.5, 0.5);
      index++;
    }
    const centerIndexEnd = index;
    for (let x = 0; x <= rs; x++) {
      const u = x / rs;
      const theta = u * thetaLength + thetaStart;
      const cosTheta = Math.cos(theta), sinTheta = Math.sin(theta);
      vertices.push(radius * sinTheta, halfHeight * sign, radius * cosTheta);
      normals.push(0, sign, 0);
      uvs.push(cosTheta * 0.5 + 0.5, sinTheta * 0.5 * sign + 0.5);
      index++;
    }
    for (let x = 0; x < rs; x++) {
      const c = centerIndexStart + x, i = centerIndexEnd + x;
      if (top) indices.push(i, i + 1, c);
      else indices.push(i + 1, i, c);
      groupCount += 3;
    }
    groups.push({ start: groupStart, count: groupCount, materialIndex: top ? 1 : 2 });
    groupStart += groupCount;
  };
  if (openEnded !== true) {
    if (radiusTop > 0) cap(true);
    if (radiusBottom > 0) cap(false);
  }
  return geometry(vertices, normals, uvs, indices, groups);
}

/** A cone along y, its tip at +height/2 (three.js's ConeGeometry: a cylinder with radiusTop 0; groups 0 and 2). */
export function cone(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = TAU): Geometry {
  return cylinder(0, radius, height, radialSegments, heightSegments, openEnded, thetaStart, thetaLength);
}

/**
 * A capsule along y (three.js's CapsuleGeometry): a cylinder of `radius` whose straight part is `height` long
 * (so it is height + 2 · radius long in all), with hemispherical ends of `capSegments` rows, `radialSegments`
 * around and `heightSegments` along the straight part. v runs by arc length from the top (0) to the bottom (1).
 */
export function capsule(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1): Geometry {
  const fn = 'capsule';
  finite(fn, 'radius', radius); finite(fn, 'height', height);
  height = Math.max(0, height);
  const cs = clamped(fn, 'capSegments', capSegments, 1), rs = clamped(fn, 'radialSegments', radialSegments, 3);
  const hs = clamped(fn, 'heightSegments', heightSegments, 1);
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  const halfHeight = height / 2;
  const capArcLength = (Math.PI / 2) * radius;
  const cylinderPartLength = height;
  const totalArcLength = 2 * capArcLength + cylinderPartLength;
  const numVerticalSegments = cs * 2 + hs;
  const verticesPerRow = rs + 1;
  for (let iy = 0; iy <= numVerticalSegments; iy++) {
    let currentArcLength = 0, profileY = 0, profileRadius = 0, normalYComponent = 0;
    if (iy <= cs) {
      const segmentProgress = iy / cs;
      const angle = (segmentProgress * Math.PI) / 2;
      profileY = -halfHeight - radius * Math.cos(angle);
      profileRadius = radius * Math.sin(angle);
      normalYComponent = -radius * Math.cos(angle);
      currentArcLength = segmentProgress * capArcLength;
    } else if (iy <= cs + hs) {
      const segmentProgress = (iy - cs) / hs;
      profileY = -halfHeight + segmentProgress * height;
      profileRadius = radius;
      normalYComponent = 0;
      currentArcLength = capArcLength + segmentProgress * cylinderPartLength;
    } else {
      const segmentProgress = (iy - cs - hs) / cs;
      const angle = (segmentProgress * Math.PI) / 2;
      profileY = halfHeight + radius * Math.sin(angle);
      profileRadius = radius * Math.cos(angle);
      normalYComponent = radius * Math.sin(angle);
      currentArcLength = capArcLength + cylinderPartLength + segmentProgress * capArcLength;
    }
    const v = Math.max(0, Math.min(1, currentArcLength / totalArcLength));
    let uOffset = 0;
    if (iy === 0) uOffset = 0.5 / rs;
    else if (iy === numVerticalSegments) uOffset = -0.5 / rs;
    for (let ix = 0; ix <= rs; ix++) {
      const u = ix / rs;
      const theta = u * Math.PI * 2;
      const sinTheta = Math.sin(theta), cosTheta = Math.cos(theta);
      vertices.push(-profileRadius * cosTheta, profileY, profileRadius * sinTheta);
      pushUnit(normals, -profileRadius * cosTheta, normalYComponent, profileRadius * sinTheta);
      uvs.push(u + uOffset, v);
    }
    if (iy > 0) {
      const prev = (iy - 1) * verticesPerRow;
      for (let ix = 0; ix < rs; ix++) {
        const i1 = prev + ix, i2 = prev + ix + 1, i3 = iy * verticesPerRow + ix, i4 = iy * verticesPerRow + ix + 1;
        indices.push(i1, i2, i3, i2, i4, i3);
      }
    }
  }
  return geometry(vertices, normals, uvs, indices);
}

/**
 * A torus around the z axis, in the xy plane (three.js's TorusGeometry): `radius` from the centre to the middle of
 * the tube, `tube` the tube's radius, `radialSegments` around the tube and `tubularSegments` around the ring;
 * `arc` cuts the ring, `thetaStart` and `thetaLength` the tube. u runs around the ring, v around the tube.
 */
export function torus(radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = TAU, thetaStart = 0, thetaLength = TAU): Geometry {
  const fn = 'torus';
  finite(fn, 'radius', radius); finite(fn, 'tube', tube); finite(fn, 'arc', arc);
  finite(fn, 'thetaStart', thetaStart); finite(fn, 'thetaLength', thetaLength);
  const rs = count(fn, 'radialSegments', radialSegments), ts = count(fn, 'tubularSegments', tubularSegments);
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  for (let j = 0; j <= rs; j++) {
    const v = thetaStart + (j / rs) * thetaLength;
    for (let i = 0; i <= ts; i++) {
      const u = i / ts * arc;
      const x = (radius + tube * Math.cos(v)) * Math.cos(u);
      const y = (radius + tube * Math.cos(v)) * Math.sin(u);
      const z = tube * Math.sin(v);
      vertices.push(x, y, z);
      pushUnit(normals, x - radius * Math.cos(u), y - radius * Math.sin(u), z);
      uvs.push(i / ts, j / rs);
    }
  }
  for (let j = 1; j <= rs; j++) {
    for (let i = 1; i <= ts; i++) {
      const a = (ts + 1) * j + i - 1, b = (ts + 1) * (j - 1) + i - 1, c = (ts + 1) * (j - 1) + i, d = (ts + 1) * j + i;
      indices.push(a, b, d, b, c, d);
    }
  }
  return geometry(vertices, normals, uvs, indices);
}

/**
 * A torus knot (three.js's TorusKnotGeometry): a tube of radius `tube` around a (p, q) knot of `radius`, winding p
 * times around its axis of rotational symmetry and q times around a circle in its interior.
 */
export function torusKnot(radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3): Geometry {
  const fn = 'torusKnot';
  finite(fn, 'radius', radius); finite(fn, 'tube', tube); nonZero(fn, 'p', p); finite(fn, 'q', q);
  const ts = count(fn, 'tubularSegments', tubularSegments), rs = count(fn, 'radialSegments', radialSegments);
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  const onCurve = (u: number): [number, number, number] => {
    const cu = Math.cos(u), su = Math.sin(u);
    const quOverP = q / p * u;
    const cs = Math.cos(quOverP);
    return [radius * (2 + cs) * 0.5 * cu, radius * (2 + cs) * su * 0.5, radius * Math.sin(quOverP) * 0.5];
  };
  for (let i = 0; i <= ts; ++i) {
    const u = i / ts * p * Math.PI * 2;
    const P1 = onCurve(u), P2 = onCurve(u + 0.01);
    const T = [P2[0] - P1[0], P2[1] - P1[1], P2[2] - P1[2]];
    let N = [P2[0] + P1[0], P2[1] + P1[1], P2[2] + P1[2]];
    const B = [T[1] * N[2] - T[2] * N[1], T[2] * N[0] - T[0] * N[2], T[0] * N[1] - T[1] * N[0]];
    N = [B[1] * T[2] - B[2] * T[1], B[2] * T[0] - B[0] * T[2], B[0] * T[1] - B[1] * T[0]];
    const ib = 1 / (Math.sqrt(B[0] * B[0] + B[1] * B[1] + B[2] * B[2]) || 1);
    B[0] *= ib; B[1] *= ib; B[2] *= ib;
    const inn = 1 / (Math.sqrt(N[0] * N[0] + N[1] * N[1] + N[2] * N[2]) || 1);
    N[0] *= inn; N[1] *= inn; N[2] *= inn;
    for (let j = 0; j <= rs; ++j) {
      const v = j / rs * Math.PI * 2;
      const cx = -tube * Math.cos(v), cy = tube * Math.sin(v);
      const x = P1[0] + (cx * N[0] + cy * B[0]), y = P1[1] + (cx * N[1] + cy * B[1]), z = P1[2] + (cx * N[2] + cy * B[2]);
      vertices.push(x, y, z);
      pushUnit(normals, x - P1[0], y - P1[1], z - P1[2]);
      uvs.push(i / ts, j / rs);
    }
  }
  for (let j = 1; j <= ts; j++) {
    for (let i = 1; i <= rs; i++) {
      const a = (rs + 1) * (j - 1) + (i - 1), b = (rs + 1) * j + (i - 1), c = (rs + 1) * j + i, d = (rs + 1) * (j - 1) + i;
      indices.push(a, b, d, b, c, d);
    }
  }
  return geometry(vertices, normals, uvs, indices);
}

// ---------------------------------------------------------------------------
// Surfaces from a profile or a path

function vec2Of(where: string, p: Vec2Like): [number, number] {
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
export function lathe(points: readonly Vec2Like[] = [[0, -0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = TAU): Geometry {
  const fn = 'lathe';
  if (!Array.isArray(points) || points.length < 2) fail(`${fn}: points needs at least 2 points, got ${Array.isArray(points) ? points.length : typeof points}`);
  const pts = points.map((p, i) => vec2Of(`${fn}: points[${i}]`, p));
  for (let j = 1; j < pts.length; j++) {
    if (pts[j][0] === pts[j - 1][0] && pts[j][1] === pts[j - 1][1]) fail(`${fn}: points[${j}] equals points[${j - 1}], which leaves no direction for a normal`);
  }
  const n = count(fn, 'segments', segments);
  finite(fn, 'phiStart', phiStart); finite(fn, 'phiLength', phiLength);
  phiLength = Math.max(0, Math.min(TAU, phiLength));
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  const initNormals: number[] = [];
  const inverseSegments = 1.0 / n;
  const last = pts.length - 1;
  let prev: [number, number, number] = [0, 0, 0];
  for (let j = 0; j <= last; j++) {
    if (j === 0) {
      const dx = pts[1][0] - pts[0][0], dy = pts[1][1] - pts[0][1];
      prev = [dy * 1.0, -dx, dy * 0.0];
      pushUnit(initNormals, prev[0], prev[1], prev[2]);
    } else if (j === last) {
      pushUnit(initNormals, prev[0], prev[1], prev[2]);
    } else {
      const dx = pts[j + 1][0] - pts[j][0], dy = pts[j + 1][1] - pts[j][1];
      const cur: [number, number, number] = [dy * 1.0, -dx, dy * 0.0];
      pushUnit(initNormals, cur[0] + prev[0], cur[1] + prev[1], cur[2] + prev[2]);
      prev = cur;
    }
  }
  for (let j = 0; j <= last; j++) {
    if (initNormals[3 * j] === 0 && initNormals[3 * j + 1] === 0) {
      fail(`${fn}: the profile turns back on itself at points[${j}], which leaves no direction for a normal`);
    }
  }
  for (let i = 0; i <= n; i++) {
    const phi = phiStart + i * inverseSegments * phiLength;
    const sin = Math.sin(phi), cos = Math.cos(phi);
    for (let j = 0; j <= last; j++) {
      vertices.push(pts[j][0] * sin, pts[j][1], pts[j][0] * cos);
      uvs.push(i / n, j / last);
      normals.push(initNormals[3 * j] * sin, initNormals[3 * j + 1], initNormals[3 * j] * cos);
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < last; j++) {
      const base = j + i * pts.length;
      const a = base, b = base + pts.length, c = base + pts.length + 1, d = base + 1;
      indices.push(a, b, d, c, d, b);
    }
  }
  return geometry(vertices, normals, uvs, indices);
}

/**
 * A tube of `radius` along `path` (three.js's TubeGeometry), `tubularSegments` steps of equal arc length along it
 * and `radialSegments` around; `closed` joins its end to its start (for a closed curve). The frames are three's
 * (parallel transport, see curves.ts), so the same path gives the same vertices. Without a path, three's default:
 * a quadratic Bézier curve from (−1, −1, 0) through (−1, 1, 0) to (1, 1, 0). u runs along the path, v around.
 */
export function tube(path: Curve = quadraticBezierCurve([-1, -1, 0], [-1, 1, 0], [1, 1, 0]), tubularSegments = 64, radius = 1, radialSegments = 8, closed = false): Geometry {
  const fn = 'tube';
  if (!path || typeof path.getPoint !== 'function') fail(`${fn}: path is not a curve (an object with getPoint(t))`);
  finite(fn, 'radius', radius);
  const ts = count(fn, 'tubularSegments', tubularSegments), rs = count(fn, 'radialSegments', radialSegments);
  const frames = curveFrames(path, ts, closed === true);
  const indices: number[] = [], vertices: number[] = [], normals: number[] = [], uvs: number[] = [];
  const segment = (i: number): void => {
    const P = frames.points[i], N = frames.normals[i], B = frames.binormals[i];
    for (let j = 0; j <= rs; j++) {
      const v = j / rs * Math.PI * 2;
      const sin = Math.sin(v), cos = -Math.cos(v);
      let nx = cos * N[0] + sin * B[0], ny = cos * N[1] + sin * B[1], nz = cos * N[2] + sin * B[2];
      const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
      nx *= inv; ny *= inv; nz *= inv;
      normals.push(nx, ny, nz);
      vertices.push(P[0] + radius * nx, P[1] + radius * ny, P[2] + radius * nz);
    }
  };
  for (let i = 0; i < ts; i++) segment(i);
  segment(closed === true ? 0 : ts);
  for (let i = 0; i <= ts; i++) for (let j = 0; j <= rs; j++) uvs.push(i / ts, j / rs);
  for (let j = 1; j <= ts; j++) {
    for (let i = 1; i <= rs; i++) {
      const a = (rs + 1) * (j - 1) + (i - 1), b = (rs + 1) * j + (i - 1), c = (rs + 1) * j + i, d = (rs + 1) * (j - 1) + i;
      indices.push(a, b, d, b, c, d);
    }
  }
  return geometry(vertices, normals, uvs, indices);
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
export function polyhedron(vertices: ArrayLike<number>, indices: ArrayLike<number>, radius = 1, detail = 0): Geometry {
  const fn = 'polyhedron';
  if (!vertices || vertices.length < 9 || vertices.length % 3 !== 0) fail(`${fn}: vertices has ${vertices?.length} numbers, expected 3 per point and at least 3 points`);
  for (let i = 0; i < vertices.length; i++) finite(fn, `vertices[${i}]`, vertices[i]);
  const points = vertices.length / 3;
  if (!indices || indices.length === 0 || indices.length % 3 !== 0) fail(`${fn}: indices has ${indices?.length} entries, expected 3 per triangle`);
  for (let i = 0; i < indices.length; i++) {
    const k = indices[i];
    if (!(Number.isInteger(k) && k >= 0 && k < points)) fail(`${fn}: indices[${i}] is ${k}, not a point (an integer from 0 to ${points - 1})`);
  }
  finite(fn, 'radius', radius);
  const d = count(fn, 'detail', detail, 0);
  if (d > 256) fail(`${fn}: detail is ${detail}, more than 256`);
  const vertexBuffer: number[] = [];
  const uvBuffer: number[] = [];
  type P = [number, number, number];
  const lerp = (a: P, b: P, alpha: number): P => [a[0] + (b[0] - a[0]) * alpha, a[1] + (b[1] - a[1]) * alpha, a[2] + (b[2] - a[2]) * alpha];
  const push = (v: P): void => { vertexBuffer.push(v[0], v[1], v[2]); };
  const at = (k: number): P => [vertices[k * 3], vertices[k * 3 + 1], vertices[k * 3 + 2]];

  // Subdivide every face.
  const cols = d + 1;
  for (let f = 0; f < indices.length; f += 3) {
    const a = at(indices[f]), b = at(indices[f + 1]), c = at(indices[f + 2]);
    const v: P[][] = [];
    for (let i = 0; i <= cols; i++) {
      v[i] = [];
      const aj = lerp(a, c, i / cols), bj = lerp(b, c, i / cols);
      const rows = cols - i;
      for (let j = 0; j <= rows; j++) v[i][j] = j === 0 && i === cols ? aj : lerp(aj, bj, j / rows);
    }
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < 2 * (cols - i) - 1; j++) {
        const k = Math.floor(j / 2);
        if (j % 2 === 0) { push(v[i][k + 1]); push(v[i + 1][k]); push(v[i][k]); }
        else { push(v[i][k + 1]); push(v[i + 1][k + 1]); push(v[i + 1][k]); }
      }
    }
  }

  // Onto the sphere.
  for (let i = 0; i < vertexBuffer.length; i += 3) {
    const x = vertexBuffer[i], y = vertexBuffer[i + 1], z = vertexBuffer[i + 2];
    const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
    vertexBuffer[i] = x * inv * radius;
    vertexBuffer[i + 1] = y * inv * radius;
    vertexBuffer[i + 2] = z * inv * radius;
  }

  // Longitude and latitude, then three's corrections at the poles and the seam.
  const azimuth = (x: number, z: number): number => Math.atan2(z, -x);
  const inclination = (x: number, y: number, z: number): number => Math.atan2(-y, Math.sqrt(x * x + z * z));
  for (let i = 0; i < vertexBuffer.length; i += 3) {
    const x = vertexBuffer[i], y = vertexBuffer[i + 1], z = vertexBuffer[i + 2];
    const u = azimuth(x, z) / 2 / Math.PI + 0.5;
    const v = inclination(x, y, z) / Math.PI + 0.5;
    uvBuffer.push(u, 1 - v);
  }
  for (let i = 0, j = 0; i < vertexBuffer.length; i += 9, j += 6) {
    const cx = (vertexBuffer[i] + vertexBuffer[i + 3] + vertexBuffer[i + 6]) * (1 / 3);
    const cz = (vertexBuffer[i + 2] + vertexBuffer[i + 5] + vertexBuffer[i + 8]) * (1 / 3);
    const azi = azimuth(cx, cz);
    for (let k = 0; k < 3; k++) {
      const s = j + k * 2;
      const ux = uvBuffer[s];
      if (azi < 0 && ux === 1) uvBuffer[s] = ux - 1;
      if (vertexBuffer[i + k * 3] === 0 && vertexBuffer[i + k * 3 + 2] === 0) uvBuffer[s] = azi / 2 / Math.PI + 0.5;
    }
  }
  for (let i = 0; i < uvBuffer.length; i += 6) {
    const x0 = uvBuffer[i], x1 = uvBuffer[i + 2], x2 = uvBuffer[i + 4];
    const max = Math.max(x0, x1, x2), min = Math.min(x0, x1, x2);
    if (max > 0.9 && min < 0.1) {
      if (x0 < 0.2) uvBuffer[i] += 1;
      if (x1 < 0.2) uvBuffer[i + 2] += 1;
      if (x2 < 0.2) uvBuffer[i + 4] += 1;
    }
  }

  // Normals as three computes them, from the float32 positions: the faces' with detail 0, else the sphere's.
  const position = Float32Array.from(vertexBuffer);
  const normals = new Float32Array(position.length);
  if (d === 0) {
    for (let i = 0; i < position.length; i += 9) {
      const ax = position[i], ay = position[i + 1], az = position[i + 2];
      const bx = position[i + 3], by = position[i + 4], bz = position[i + 5];
      const cx = position[i + 6], cy = position[i + 7], cz = position[i + 8];
      const cbx = cx - bx, cby = cy - by, cbz = cz - bz, abx = ax - bx, aby = ay - by, abz = az - bz;
      const nx = cby * abz - cbz * aby, ny = cbz * abx - cbx * abz, nz = cbx * aby - cby * abx;
      for (let k = 0; k < 9; k += 3) { normals[i + k] = nx; normals[i + k + 1] = ny; normals[i + k + 2] = nz; }
    }
  } else {
    normals.set(position);
  }
  for (let i = 0; i < normals.length; i += 3) {
    const x = normals[i], y = normals[i + 1], z = normals[i + 2];
    const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
    normals[i] = x * inv; normals[i + 1] = y * inv; normals[i + 2] = z * inv;
  }
  return geometry(vertexBuffer, normals, uvBuffer, null);
}

/** A tetrahedron of `radius` (three.js's TetrahedronGeometry); `detail` above 0 rounds it towards a sphere. */
export function tetrahedron(radius = 1, detail = 0): Geometry {
  return polyhedron([1, 1, 1, -1, -1, 1, -1, 1, -1, 1, -1, -1], [2, 1, 0, 0, 3, 2, 1, 3, 0, 2, 3, 1], radius, detail);
}

/** An octahedron of `radius` (three.js's OctahedronGeometry). */
export function octahedron(radius = 1, detail = 0): Geometry {
  return polyhedron(
    [1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1],
    [0, 2, 4, 0, 4, 3, 0, 3, 5, 0, 5, 2, 1, 2, 5, 1, 5, 3, 1, 3, 4, 1, 4, 2],
    radius, detail,
  );
}

/** An icosahedron of `radius` (three.js's IcosahedronGeometry); detail 1 or more is the usual geodesic sphere. */
export function icosahedron(radius = 1, detail = 0): Geometry {
  const t = (1 + Math.sqrt(5)) / 2;
  return polyhedron(
    [-1, t, 0, 1, t, 0, -1, -t, 0, 1, -t, 0, 0, -1, t, 0, 1, t, 0, -1, -t, 0, 1, -t, t, 0, -1, t, 0, 1, -t, 0, -1, -t, 0, 1],
    [
      0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
      3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
    ],
    radius, detail,
  );
}

/** A dodecahedron of `radius` (three.js's DodecahedronGeometry): twelve pentagons of three triangles each. */
export function dodecahedron(radius = 1, detail = 0): Geometry {
  const t = (1 + Math.sqrt(5)) / 2;
  const r = 1 / t;
  return polyhedron(
    [
      -1, -1, -1, -1, -1, 1, -1, 1, -1, -1, 1, 1, 1, -1, -1, 1, -1, 1, 1, 1, -1, 1, 1, 1,
      0, -r, -t, 0, -r, t, 0, r, -t, 0, r, t,
      -r, -t, 0, -r, t, 0, r, -t, 0, r, t, 0,
      -t, 0, -r, t, 0, -r, -t, 0, r, t, 0, r,
    ],
    [
      3, 11, 7, 3, 7, 15, 3, 15, 13, 7, 19, 17, 7, 17, 6, 7, 6, 15, 17, 4, 8, 17, 8, 10, 17, 10, 6, 8, 0, 16, 8, 16, 2,
      8, 2, 10, 0, 12, 1, 0, 1, 18, 0, 18, 16, 6, 10, 2, 6, 2, 13, 6, 13, 15, 2, 16, 18, 2, 18, 3, 2, 3, 13, 18, 1, 9,
      18, 9, 11, 18, 11, 3, 4, 14, 12, 4, 12, 0, 4, 0, 8, 11, 9, 5, 11, 5, 19, 11, 19, 7, 19, 5, 14, 19, 14, 4, 19, 4, 17,
      1, 12, 14, 1, 14, 5, 1, 5, 9,
    ],
    radius, detail,
  );
}
