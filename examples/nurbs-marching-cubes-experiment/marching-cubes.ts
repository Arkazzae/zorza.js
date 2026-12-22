// Marching Cubes (Lorensen and Cline, 1987) on a sampled scalar field, inside where the value is above `iso`.
//
// The case table is derived here at module load from one rule; no published table is used.
// - Each cube face is walked counter-clockwise as seen from outside the cube. A segment of the surface starts on the
//   side where the walk goes from outside to inside and ends on the next side where it leaves. On a face with two
//   diagonal inside corners this cuts each of them off on its own (the inside corners are never joined). The rule
//   reads only the face's four signs, so the two cells that share a face draw the same segments, in opposite
//   directions: no holes.
// - Every crossed cube edge has one segment leaving and one arriving, so the segments chain into loops. The
//   direction above makes a loop counter-clockwise seen from the outside of the field.
// - A loop is triangulated without any diagonal that joins two points of one face: such a diagonal lies in the face,
//   where the neighbouring cell may draw the same edge. All 256 cases have such a triangulation (the module fails
//   to load if one does not).
// Ambiguity inside a cell (two inside corners across the body) is not examined: the surface may differ in topology
// from the trilinear interpolant there, but it stays closed.

import { fail } from '../../src/core/assert.ts';
import type { Geometry } from '../../src/asset/primitives.ts';

/** Corner i of a cell is at (i & 1, i >> 1 & 1, i >> 2 & 1). Edge e joins EDGES[e], low corner first, along e >> 2. */
export const EDGES: readonly (readonly [number, number])[] = [0, 1, 2].flatMap((axis) =>
  [0, 1, 2, 3, 4, 5, 6, 7].filter((c) => !(c >> axis & 1)).map((c) => [c, c | 1 << axis] as const));

/** The four corners of each face, counter-clockwise seen from outside the cube. */
export const FACES: readonly (readonly number[])[] = [0, 1, 2].flatMap((axis) => [0, 1].map((side) => {
  const b = 1 << (axis + 1) % 3, c = 1 << (axis + 2) % 3, base = side << axis;
  const ring = [base, base | b, base | b | c, base | c];
  return side ? ring : ring.reverse();
}));

const edgeBetween = (a: number, b: number): number => EDGES.findIndex(([x, y]) => (x === a && y === b) || (x === b && y === a));
const onOneFace = (a: number, b: number): boolean => FACES.some((face) => [...EDGES[a], ...EDGES[b]].every((c) => face.includes(c)));

function cellCase(mask: number): readonly number[] {
  const next = new Array<number>(12).fill(-1);
  for (const face of FACES) {
    const inside = face.map((c) => (mask >> c & 1) === 1);
    const side = (k: number): number => edgeBetween(face[k % 4], face[(k + 1) % 4]);
    for (let k = 0; k < 4; k++) {
      if (inside[k] || !inside[(k + 1) % 4]) continue;
      let end = k + 1;
      while (inside[(end + 1) % 4]) end++;
      next[side(k)] = side(end);
    }
  }
  const triangles: number[] = [], seen = new Set<number>();
  for (let start = 0; start < 12; start++) {
    if (next[start] < 0 || seen.has(start)) continue;
    const loop: number[] = [];
    for (let e = start; !seen.has(e); e = next[e]) { seen.add(e); loop.push(e); }
    const n = loop.length;
    const chord = (i: number, j: number): boolean => j - i === 1 || (i === 0 && j === n - 1) || !onOneFace(loop[i], loop[j]);
    // Triangles of the part of the loop from i to j, closed by the chord j-i; null when none is allowed.
    const split = (i: number, j: number): number[] | null => {
      if (j - i < 2) return [];
      for (let k = i + 1; k < j; k++) {
        if (!chord(i, k) || !chord(k, j)) continue;
        const left = split(i, k), right = left && split(k, j);
        if (right) return [...left!, loop[i], loop[k], loop[j], ...right];
      }
      return null;
    };
    triangles.push(...split(0, n - 1) ?? fail(`marchingCubes: case ${mask} has no triangulation inside the cell`));
  }
  return triangles;
}

/** For each of the 256 sets of inside corners (bit i = corner i): edge numbers, three per triangle. */
export const CASES: readonly (readonly number[])[] = Array.from({ length: 256 }, (_, mask) => cellCase(mask));

export interface ScalarField {
  /** dims[0] * dims[1] * dims[2] samples, x fastest. */
  readonly values: ArrayLike<number>;
  readonly dims: readonly [number, number, number];
  /** Distance between samples, the same on every axis. */
  readonly spacing: number;
  /** Position of lattice point (0, 0, 0). Default the world origin. */
  readonly origin?: readonly [number, number, number];
  /** Lattice point of the first sample that belongs to a cell (integers). Chunks differ here, not in origin. */
  readonly offset?: readonly [number, number, number];
  /**
   * Sample layers around the cells that only feed the gradient. Chunks that share a layer of samples need 1 for
   * equal normals on it. Default 0.
   */
  readonly margin?: number;
}

export interface MarchingCubesOptions {
  /** Inside is above this. Default 0. */
  readonly iso?: number;
  /** Refused before the output is allocated when the field needs more. */
  readonly maxTriangles: number;
}

// A crossing is kept this far (in cells) from a sample, so that a value equal to iso cannot put two vertices of a
// triangle on one point.
const KEEP = 1 / 1024;
/** Samples a field may hold. */
export const MAX_SAMPLES = 1 << 26;

/**
 * The surface value = iso as Geometry: vertices shared between triangles, counter-clockwise seen from outside,
 * normals against the field's gradient, uv 0 (there is no natural chart), no groups. It is closed when no sample
 * on the outer cell layer is inside; otherwise it ends open at the box, as a chunk must. An empty result has empty
 * arrays, which buildMesh refuses.
 */
export function marchingCubes(field: ScalarField, options: MarchingCubesOptions): Geometry {
  const { values, dims, spacing, origin = [0, 0, 0], offset = [0, 0, 0], margin = 0 } = field;
  const { iso = 0, maxTriangles } = options;
  const [nx, ny, nz] = dims;
  if (!Number.isInteger(margin) || margin < 0) fail(`marchingCubes: margin must be a non-negative integer, got ${margin}`);
  if (!dims.every((d) => Number.isInteger(d) && d >= 2 + 2 * margin)) fail(`marchingCubes: each of dims must be an integer of at least ${2 + 2 * margin}`);
  if (nx * ny * nz > MAX_SAMPLES) fail(`marchingCubes: ${nx * ny * nz} samples exceed ${MAX_SAMPLES}`);
  if (values.length !== nx * ny * nz) fail(`marchingCubes: values needs ${nx * ny * nz} samples, got ${values.length}`);
  if (!(spacing > 0) || !Number.isFinite(spacing)) fail(`marchingCubes: spacing must be positive, got ${spacing}`);
  if (!Number.isFinite(iso) || !origin.every(Number.isFinite) || !offset.every(Number.isInteger)) fail('marchingCubes: iso and origin must be finite and offset integers');
  if (!Number.isInteger(maxTriangles) || maxTriangles < 1) fail(`marchingCubes: maxTriangles must be a positive integer, got ${maxTriangles}`);
  for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i])) fail(`marchingCubes: values[${i}] is not finite`);

  const step = [1, nx, nx * ny];
  // Cell and corner coordinates below count from the first sample inside the margin.
  const cx = nx - 1 - 2 * margin, cy = ny - 1 - 2 * margin, cz = nz - 1 - 2 * margin;
  const sample = (x: number, y: number, z: number): number => x + margin + nx * (y + margin + ny * (z + margin));
  const corner = Array.from({ length: 8 }, (_, c) => (c & 1) + (c >> 1 & 1) * nx + (c >> 2 & 1) * nx * ny);
  const maskAt = (base: number): number => {
    let mask = 0;
    for (let c = 0; c < 8; c++) if (values[base + corner[c]] > iso) mask |= 1 << c;
    return mask;
  };

  // Count first: nothing sized by the output exists until the limit has been checked.
  let triangles = 0, vertices = 0;
  for (let z = 0; z < cz; z++) for (let y = 0; y < cy; y++) for (let x = 0; x < cx; x++) triangles += CASES[maskAt(sample(x, y, z))].length / 3;
  if (triangles > maxTriangles) fail(`marchingCubes: needs ${triangles} triangles, maxTriangles is ${maxTriangles}`);
  for (let z = 0; z <= cz; z++) for (let y = 0; y <= cy; y++) for (let x = 0; x <= cx; x++) {
    const at = sample(x, y, z), inside = values[at] > iso;
    if (x < cx && inside !== values[at + step[0]] > iso) vertices++;
    if (y < cy && inside !== values[at + step[1]] > iso) vertices++;
    if (z < cz && inside !== values[at + step[2]] > iso) vertices++;
  }

  const positions = new Float32Array(vertices * 3), normals = new Float32Array(vertices * 3), uvs = new Float32Array(vertices * 2);
  const indices = new Uint32Array(triangles * 3);
  // Vertex of each lattice edge, kept for two sample layers: a layer of cells needs no more.
  const layer = (cx + 1) * (cy + 1);
  const cache = new Int32Array(layer * 3 * 2).fill(-1);
  let next = 0, at = 0;

  const gradient = (index: number, coordinate: number, axis: number): number => {
    const s = step[axis], low = coordinate > 0 ? 1 : 0, high = coordinate < dims[axis] - 1 ? 1 : 0;
    return (values[index + high * s] - values[index - low * s]) / (low + high);
  };
  const vertexOn = (x: number, y: number, z: number, axis: number): number => {
    const slot = ((z & 1) * layer + y * (cx + 1) + x) * 3 + axis;
    if (cache[slot] >= 0) return cache[slot];
    const from = [x, y, z], a = sample(x, y, z), b = a + step[axis];
    const t = Math.min(1 - KEEP, Math.max(KEEP, (iso - values[a]) / (values[b] - values[a])));
    let length = 0;
    for (let k = 0; k < 3; k++) {
      // Lattice integers first, so that two chunks compute the same number for a shared point.
      positions[next * 3 + k] = origin[k] + (offset[k] + from[k] + (k === axis ? t : 0)) * spacing;
      const ga = gradient(a, from[k] + margin, k), gb = gradient(b, from[k] + margin + (k === axis ? 1 : 0), k);
      const g = -(ga + (gb - ga) * t);
      normals[next * 3 + k] = g;
      length += g * g;
    }
    length = Math.sqrt(length);
    for (let k = 0; k < 3; k++) normals[next * 3 + k] = length > 0 ? normals[next * 3 + k] / length : 0;
    return cache[slot] = next++;
  };

  for (let z = 0; z < cz; z++) {
    cache.fill(-1, ((z + 1) & 1) * layer * 3, (((z + 1) & 1) + 1) * layer * 3);
    for (let y = 0; y < cy; y++) for (let x = 0; x < cx; x++) {
      for (const e of CASES[maskAt(sample(x, y, z))]) {
        const low = EDGES[e][0];
        indices[at++] = vertexOn(x + (low & 1), y + (low >> 1 & 1), z + (low >> 2 & 1), e >> 2);
      }
    }
  }

  // Where the gradient vanishes the normal is the area-weighted mean of the triangles around the vertex, else +Y.
  const unset: number[] = [];
  for (let v = 0; v < vertices; v++) if (!normals[v * 3] && !normals[v * 3 + 1] && !normals[v * 3 + 2]) unset.push(v);
  for (const v of unset) {
    const sum = [0, 0, 0];
    for (let i = 0; i < indices.length; i += 3) {
      if (indices[i] !== v && indices[i + 1] !== v && indices[i + 2] !== v) continue;
      const [a, b, c] = [indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3];
      const e = [0, 1, 2].map((k) => positions[b + k] - positions[a + k]), f = [0, 1, 2].map((k) => positions[c + k] - positions[a + k]);
      for (let k = 0; k < 3; k++) sum[k] += e[(k + 1) % 3] * f[(k + 2) % 3] - e[(k + 2) % 3] * f[(k + 1) % 3];
    }
    const length = Math.hypot(sum[0], sum[1], sum[2]);
    for (let k = 0; k < 3; k++) normals[v * 3 + k] = length > 0 ? sum[k] / length : k === 1 ? 1 : 0;
  }
  return { positions, normals, uvs, indices, groups: [] };
}

/**
 * Samples `value` on a lattice for marchingCubes: `cells` cells a side from lattice point `offset`, with one margin
 * layer around them. Positions are computed from lattice integers, so chunks sample shared points identically.
 */
export function sampleField(
  value: (x: number, y: number, z: number) => number, cells: readonly [number, number, number], spacing: number,
  origin: readonly [number, number, number] = [0, 0, 0], offset: readonly [number, number, number] = [0, 0, 0],
): ScalarField {
  const dims: [number, number, number] = [cells[0] + 3, cells[1] + 3, cells[2] + 3];
  const values = new Float64Array(dims[0] * dims[1] * dims[2]);
  let at = 0;
  for (let z = -1; z <= cells[2] + 1; z++) for (let y = -1; y <= cells[1] + 1; y++) for (let x = -1; x <= cells[0] + 1; x++) {
    values[at++] = value(origin[0] + (offset[0] + x) * spacing, origin[1] + (offset[1] + y) * spacing, origin[2] + (offset[2] + z) * spacing);
  }
  return { values, dims, spacing, origin, offset, margin: 1 };
}
