// Marching Cubes (Lorensen and Cline, 1987) on a sampled scalar field, inside where the value is above `iso`, and
// chunks of one field that a game edits while it runs (the `zorzajs/marching-cubes` entry).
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
//
// Seams between chunk meshes. buildMesh stores positions as 16-bit fractions of the mesh's quantisation box. Two
// meshes give a shared point the same float32 position when (1) the lattice step is a power of two, so every lattice
// coordinate up to 2^24 steps from the origin is a float32 exactly, (2) each mesh's box is its chunk's box on that
// lattice (chunkRanges), and (3) the chunks have one size. On the axis across the shared face the point is at an end
// of both boxes and decodes exactly; on the two axes along it both meshes have the same box and the same input.
import { fail } from '../core/assert.ts';
import type { MeshInput, MeshRanges } from './mesh-builder.ts';
import type { Geometry } from './primitives.ts';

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

/** A sampled scalar field on a cubic lattice.
 * @experimental
 */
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

/** Limits of marchingCubes. The output is counted and checked against them before it is allocated.
 * @experimental
 */
export interface MarchingCubesOptions {
  /** Inside is above this. Default 0. */
  readonly iso?: number;
  /** Refused when the surface needs more triangles. */
  readonly maxTriangles: number;
  /** Refused when the surface needs more vertices. Default: no limit beyond maxTriangles. */
  readonly maxVertices?: number;
  /** Names the field in error messages. */
  readonly name?: string;
}

// A crossing is kept this far (in cells) from a sample, so that a value equal to iso cannot put two vertices of a
// triangle on one point.
const KEEP = 1 / 1024;
// Samples a field may hold.
const MAX_SAMPLES = 1 << 26;
// Cells along a chunk's side: (256 + 3)^3 samples are within MAX_SAMPLES.
const MAX_CELLS = 256;
// Lattice coordinates a float32 holds exactly.
const MAX_LATTICE = 2 ** 24;
const UINT16_VERTICES = 65535;

// Scratch of the last call, kept so that re-meshing a chunk does not allocate it again: the case of every cell, and
// the vertex of each lattice edge for two sample layers (a layer of cells needs no more).
let masks = new Uint8Array(0);
let cache = new Int32Array(0);

/**
 * The surface value = iso as Geometry: vertices shared between triangles, counter-clockwise seen from outside,
 * normals against the field's gradient, uv 0 (there is no natural chart), no groups. It is closed when no sample
 * on the outer cell layer is inside; otherwise it ends open at the box, as a chunk must. An empty result has empty
 * arrays, which buildMesh refuses.
 *
 * @experimental
 */
export function marchingCubes(field: ScalarField, options: MarchingCubesOptions): Geometry {
  const { values, dims, spacing, origin = [0, 0, 0], offset = [0, 0, 0], margin = 0 } = field;
  const { iso = 0, maxTriangles, maxVertices = Infinity, name } = options;
  const where = name === undefined ? 'marchingCubes' : `marchingCubes '${name}'`;
  if (!Number.isInteger(margin) || margin < 0) fail(`${where}: margin must be a non-negative integer, got ${margin}`);
  if (dims.length !== 3 || !dims.every((d) => Number.isInteger(d) && d >= 2 + 2 * margin)) fail(`${where}: each of dims must be an integer of at least ${2 + 2 * margin}`);
  const [nx, ny, nz] = dims;
  if (nx * ny * nz > MAX_SAMPLES) fail(`${where}: ${nx * ny * nz} samples exceed ${MAX_SAMPLES}`);
  if (values.length !== nx * ny * nz) fail(`${where}: values needs ${nx * ny * nz} samples, got ${values.length}`);
  if (!(spacing > 0) || !Number.isFinite(spacing)) fail(`${where}: spacing must be positive, got ${spacing}`);
  if (!Number.isFinite(iso) || !origin.every(Number.isFinite) || !offset.every(Number.isInteger)) fail(`${where}: iso and origin must be finite and offset integers`);
  if (!Number.isInteger(maxTriangles) || maxTriangles < 1) fail(`${where}: maxTriangles must be a positive integer, got ${maxTriangles}`);
  if (!(maxVertices >= 1)) fail(`${where}: maxVertices must be a positive number, got ${maxVertices}`);
  for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i])) fail(`${where}: values[${i}] is not finite`);

  const sy = nx, sz = nx * ny;
  // Cell and corner coordinates below count from the first sample inside the margin.
  const cx = nx - 1 - 2 * margin, cy = ny - 1 - 2 * margin, cz = nz - 1 - 2 * margin;
  const first = margin * (1 + sy + sz);

  // Count first: nothing sized by the output exists until the limits have been checked.
  if (masks.length < cx * cy * cz) masks = new Uint8Array(cx * cy * cz);
  let triangles = 0, vertices = 0, cell = 0;
  for (let z = 0; z < cz; z++) {
    for (let y = 0; y < cy; y++) {
      let at = first + y * sy + z * sz;
      // The four corners at x, carried to the next cell as its corners at x = 0.
      let low = (values[at] > iso ? 1 : 0) | (values[at + sy] > iso ? 4 : 0) | (values[at + sz] > iso ? 16 : 0) | (values[at + sy + sz] > iso ? 64 : 0);
      for (let x = 0; x < cx; x++, at++) {
        const high = (values[at + 1] > iso ? 2 : 0) | (values[at + 1 + sy] > iso ? 8 : 0) | (values[at + 1 + sz] > iso ? 32 : 0) | (values[at + 1 + sy + sz] > iso ? 128 : 0);
        const mask = low | high;
        masks[cell++] = mask;
        triangles += CASES[mask].length;
        low = high >> 1;
      }
    }
  }
  triangles /= 3;
  if (triangles > maxTriangles) fail(`${where}: needs ${triangles} triangles, maxTriangles is ${maxTriangles}`);
  for (let z = 0; z <= cz; z++) for (let y = 0; y <= cy; y++) {
    let at = first + y * sy + z * sz;
    for (let x = 0; x <= cx; x++, at++) {
      const inside = values[at] > iso;
      if (x < cx && inside !== values[at + 1] > iso) vertices++;
      if (y < cy && inside !== values[at + sy] > iso) vertices++;
      if (z < cz && inside !== values[at + sz] > iso) vertices++;
    }
  }
  if (vertices > maxVertices) fail(`${where}: needs ${vertices} vertices, maxVertices is ${maxVertices}`);

  const positions = new Float32Array(vertices * 3), normals = new Float32Array(vertices * 3), uvs = new Float32Array(vertices * 2);
  const indices = new Uint32Array(triangles * 3);
  const row = cx + 1, layer = row * (cy + 1);
  if (cache.length < layer * 6) cache = new Int32Array(layer * 6);
  cache.fill(-1, 0, layer * 6);
  let next = 0, index = 0, unset = false;

  // The vertex on the lattice edge from point (x, y, z) along `axis`, made on first use.
  const vertexOn = (x: number, y: number, z: number, axis: number): number => {
    const slot = ((z & 1) * layer + y * row + x) * 3 + axis;
    if (cache[slot] >= 0) return cache[slot];
    const a = first + x + y * sy + z * sz, step = axis === 0 ? 1 : axis === 1 ? sy : sz, b = a + step;
    // Two samples near the largest number differ by more than it: halves of them do not.
    const at = Number.isFinite(values[b] - values[a]) ? (iso - values[a]) / (values[b] - values[a])
      : (iso / 2 - values[a] / 2) / (values[b] / 2 - values[a] / 2);
    const t = Math.min(1 - KEEP, Math.max(KEEP, at));
    const o = next * 3;
    // Lattice integers first, so that two chunks compute the same number for a shared point.
    positions[o] = origin[0] + (offset[0] + x + (axis === 0 ? t : 0)) * spacing;
    positions[o + 1] = origin[1] + (offset[1] + y + (axis === 1 ? t : 0)) * spacing;
    positions[o + 2] = origin[2] + (offset[2] + z + (axis === 2 ? t : 0)) * spacing;
    // Central differences at both ends, one-sided where the field has no sample, interpolated and negated.
    const px = x + margin, py = y + margin, pz = z + margin;
    const qx = px + (axis === 0 ? 1 : 0), qy = py + (axis === 1 ? 1 : 0), qz = pz + (axis === 2 ? 1 : 0);
    let gx = 0, gy = 0, gz = 0, length = 0;
    // Huge samples overflow the differences or their squares; the direction is the same from them scaled down.
    for (let k = 1; ; k = 2 ** -600) {
      const ax = (values[a + (px < nx - 1 ? 1 : 0)] * k - values[a - (px > 0 ? 1 : 0)] * k) / ((px < nx - 1 ? 1 : 0) + (px > 0 ? 1 : 0));
      const ay = (values[a + (py < ny - 1 ? sy : 0)] * k - values[a - (py > 0 ? sy : 0)] * k) / ((py < ny - 1 ? 1 : 0) + (py > 0 ? 1 : 0));
      const az = (values[a + (pz < nz - 1 ? sz : 0)] * k - values[a - (pz > 0 ? sz : 0)] * k) / ((pz < nz - 1 ? 1 : 0) + (pz > 0 ? 1 : 0));
      const bx = (values[b + (qx < nx - 1 ? 1 : 0)] * k - values[b - (qx > 0 ? 1 : 0)] * k) / ((qx < nx - 1 ? 1 : 0) + (qx > 0 ? 1 : 0));
      const by = (values[b + (qy < ny - 1 ? sy : 0)] * k - values[b - (qy > 0 ? sy : 0)] * k) / ((qy < ny - 1 ? 1 : 0) + (qy > 0 ? 1 : 0));
      const bz = (values[b + (qz < nz - 1 ? sz : 0)] * k - values[b - (qz > 0 ? sz : 0)] * k) / ((qz < nz - 1 ? 1 : 0) + (qz > 0 ? 1 : 0));
      gx = -(ax + (bx - ax) * t); gy = -(ay + (by - ay) * t); gz = -(az + (bz - az) * t);
      length = Math.sqrt(gx * gx + gy * gy + gz * gz);
      if (length < Infinity || k < 1) break;
    }
    if (length > 0) {
      normals[o] = gx / length;
      normals[o + 1] = gy / length;
      normals[o + 2] = gz / length;
    } else unset = true;
    return cache[slot] = next++;
  };

  cell = 0;
  for (let z = 0; z < cz; z++) {
    // The slots of the sample layer above belonged to the layer below the last one.
    cache.fill(-1, ((z + 1) & 1) * layer * 3, (((z + 1) & 1) + 1) * layer * 3);
    for (let y = 0; y < cy; y++) for (let x = 0; x < cx; x++) {
      const edges = CASES[masks[cell++]];
      for (let k = 0; k < edges.length; k++) {
        const e = edges[k], low = EDGES[e][0];
        indices[index++] = vertexOn(x + (low & 1), y + (low >> 1 & 1), z + (low >> 2 & 1), e >> 2);
      }
    }
  }
  if (unset) meanNormals(positions, normals, indices);
  return { positions, normals, uvs, indices, groups: [] };
}

// Where the gradient vanishes the normal is the area-weighted mean of the triangles around the vertex, else +Y.
function meanNormals(positions: Float32Array, normals: Float32Array, indices: Uint32Array): void {
  const unset = (v: number): boolean => !normals[v * 3] && !normals[v * 3 + 1] && !normals[v * 3 + 2];
  const vertices = normals.length / 3, sum = new Float64Array(vertices * 3);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
    for (let k = 0; k < 3; k++) {
      const u = (k + 1) % 3, v = (k + 2) % 3;
      const cross = (positions[b + u] - positions[a + u]) * (positions[c + v] - positions[a + v])
        - (positions[b + v] - positions[a + v]) * (positions[c + u] - positions[a + u]);
      sum[a + k] += cross;
      sum[b + k] += cross;
      sum[c + k] += cross;
    }
  }
  for (let v = 0; v < vertices; v++) {
    if (!unset(v)) continue;
    const length = Math.hypot(sum[v * 3], sum[v * 3 + 1], sum[v * 3 + 2]);
    for (let k = 0; k < 3; k++) normals[v * 3 + k] = length > 0 ? sum[v * 3 + k] / length : k === 1 ? 1 : 0;
  }
}

/**
 * Samples `value` on a lattice for marchingCubes: `cells` cells a side from lattice point `offset`, with one margin
 * layer around them. Positions are computed from lattice integers, so chunks sample shared points identically.
 *
 * @experimental
 */
export function sampleField(
  value: (x: number, y: number, z: number) => number, cells: readonly [number, number, number], spacing: number,
  origin: readonly [number, number, number] = [0, 0, 0], offset: readonly [number, number, number] = [0, 0, 0],
): ScalarField {
  if (cells.length !== 3 || !cells.every((c) => Number.isInteger(c) && c >= 1)) fail('sampleField: cells must be three positive integers');
  const dims: [number, number, number] = [cells[0] + 3, cells[1] + 3, cells[2] + 3];
  if (dims[0] * dims[1] * dims[2] > MAX_SAMPLES) fail(`sampleField: ${dims[0] * dims[1] * dims[2]} samples exceed ${MAX_SAMPLES}`);
  const values = new Float64Array(dims[0] * dims[1] * dims[2]);
  let at = 0;
  for (let z = -1; z <= cells[2] + 1; z++) for (let y = -1; y <= cells[1] + 1; y++) for (let x = -1; x <= cells[0] + 1; x++) {
    values[at++] = value(origin[0] + (offset[0] + x) * spacing, origin[1] + (offset[1] + y) * spacing, origin[2] + (offset[2] + z) * spacing);
  }
  return { values, dims, spacing, origin, offset, margin: 1 };
}

/** Where a chunk lies and what its field holds at the start.
 * @experimental
 */
export interface FieldChunkOptions {
  /** Chunk coordinates (integers, negative too): the chunk's low corner is at `at * cells * step` in the world. */
  readonly at: readonly [number, number, number];
  /** Cells along each side, 1 to 256. Every chunk of one field has the same. */
  readonly cells: number;
  /** Distance between samples in metres, a power of two (0.25, 0.5, 1, 2, …). Every chunk of one field has the same. */
  readonly step: number;
  /** The field at a world position, above `iso` inside. A pure function: neighbours call it at shared points. */
  readonly value: (x: number, y: number, z: number) => number;
  /** The name of the chunk's mesh. Default `chunk x,y,z`. */
  readonly name?: string;
}

/** One chunk of an editable field: (cells + 3)^3 float32 samples, the cells' corners and one margin layer around them.
 * @experimental
 */
export interface FieldChunk {
  readonly at: readonly [number, number, number];
  readonly cells: number;
  readonly step: number;
  readonly name: string;
  /** The chunk's field, for marchingCubes. Change `values` through editFieldChunks, which keeps neighbours equal. */
  readonly field: ScalarField & { readonly values: Float32Array };
}

// The lattice coordinate of the chunk's low corner on each axis, refusing what the seam rule does not cover.
function latticeOf(at: readonly number[], cells: number, step: number, where: string): [number, number, number] {
  if (!Number.isInteger(cells) || cells < 1 || cells > MAX_CELLS) fail(`${where}: cells must be an integer from 1 to ${MAX_CELLS}, got ${cells}`);
  if (!(step > 0) || !Number.isFinite(step) || 2 ** Math.round(Math.log2(step)) !== step) fail(`${where}: step must be a power of two, got ${step}`);
  if (at?.length !== 3 || !at.every(Number.isInteger)) fail(`${where}: at must be three integers`);
  const low: [number, number, number] = [at[0] * cells, at[1] * cells, at[2] * cells];
  if (!low.every((c) => c - 1 >= -MAX_LATTICE && c + cells + 1 <= MAX_LATTICE)) {
    fail(`${where}: chunk ${at.join(',')} lies beyond ${MAX_LATTICE} steps from the origin, where float32 does not hold every lattice point`);
  }
  return low;
}

/**
 * The quantisation ranges of chunk `at`: its box. Build every chunk of one field with its own, and a point two chunks
 * share decodes to the same float32 position in both meshes. Holds while `step` is a power of two and the chunk is
 * within 2^24 steps of the origin.
 *
 * @experimental
 */
export function chunkRanges(at: readonly [number, number, number], cells: number, step: number): MeshRanges {
  const low = latticeOf(at, cells, step, 'chunkRanges');
  return { aabbMin: low.map((c) => c * step), aabbMax: low.map((c) => (c + cells) * step) };
}

/** A chunk of an editable field, sampled from `value`.
 * @experimental
 */
export function createFieldChunk(options: FieldChunkOptions): FieldChunk {
  const { at, cells, step, value, name = `chunk ${at?.join(',')}` } = options;
  const where = `createFieldChunk '${name}'`;
  const low = latticeOf(at, cells, step, where);
  const side = cells + 3, values = new Float32Array(side ** 3);
  let i = 0;
  for (let z = -1; z <= cells + 1; z++) for (let y = -1; y <= cells + 1; y++) for (let x = -1; x <= cells + 1; x++, i++) {
    values[i] = value((low[0] + x) * step, (low[1] + y) * step, (low[2] + z) * step);
    if (!Number.isFinite(values[i])) fail(`${where}: the value at sample ${i} is not a finite float32`);
  }
  return { at: [at[0], at[1], at[2]], cells, step, name, field: { values, dims: [side, side, side], spacing: step, offset: low, margin: 1 } };
}

/** A box in world metres, its faces included.
 * @experimental
 */
export interface FieldBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

/**
 * Replaces each sample inside `box` with `value(x, y, z, old)` in every chunk given, margin layers included, and
 * returns the chunks in which a sample changed: the ones to mesh again, neighbours that only share the layer
 * included. `value` must depend on its arguments alone, so that the copies of a shared point stay equal. Give it
 * every chunk the box can reach: a neighbour left out keeps the old samples and the seam opens. A value that is not
 * finite throws and leaves the field partly edited.
 *
 * @experimental
 */
export function editFieldChunks(
  chunks: Iterable<FieldChunk>, box: FieldBox, value: (x: number, y: number, z: number, old: number) => number,
): FieldChunk[] {
  if (box?.min?.length !== 3 || box.max?.length !== 3 || !box.min.every((c, k) => Number.isFinite(c) && Number.isFinite(box.max[k]) && c <= box.max[k])) {
    fail('editFieldChunks: box needs finite min and max of three numbers each, min not above max');
  }
  const changed: FieldChunk[] = [];
  for (const chunk of chunks) {
    const { cells, step } = chunk, { values, offset } = chunk.field, side = cells + 3;
    // Sample indices of the box, 0 the margin layer at lattice offset - 1.
    const from = (k: number): number => Math.max(0, Math.ceil(box.min[k] / step) - offset![k] + 1);
    const to = (k: number): number => Math.min(side - 1, Math.floor(box.max[k] / step) - offset![k] + 1);
    const x0 = from(0), x1 = to(0), y0 = from(1), y1 = to(1), z0 = from(2), z1 = to(2);
    let touched = false;
    for (let z = z0; z <= z1; z++) for (let y = y0; y <= y1; y++) {
      let i = x0 + side * (y + side * z);
      for (let x = x0; x <= x1; x++, i++) {
        const old = values[i];
        const next = Math.fround(value((offset![0] + x - 1) * step, (offset![1] + y - 1) * step, (offset![2] + z - 1) * step, old));
        if (next === old) continue;
        if (!Number.isFinite(next)) fail(`editFieldChunks '${chunk.name}': the value at sample ${i} is not a finite float32`);
        values[i] = next;
        touched = true;
      }
    }
    if (touched) changed.push(chunk);
  }
  return changed;
}

/** How chunkMeshInput meshes a chunk.
 * @experimental
 */
export interface ChunkMeshOptions {
  /** The chunk's capacity: a surface that needs more triangles is refused by the chunk's name. */
  readonly maxTriangles: number;
  /** Inside is above this. Default 0. */
  readonly iso?: number;
  /** Index into the content's materials. Default 0. */
  readonly material?: number;
  /** Allow more than 65 535 vertices (uint32 indices). Without it such a chunk is refused. @default false */
  readonly wideIndices?: boolean;
}

/**
 * The chunk's surface as buildMesh input, with the chunk's ranges. Pass it to buildMesh, then add it with
 * `addMeshes` or put it in place with `replaceMesh`. A chunk with no surface gives one triangle of zero area at its
 * low corner, which draws nothing, so that its mesh index and its static stay.
 *
 * @experimental
 */
export function chunkMeshInput(chunk: FieldChunk, options: ChunkMeshOptions): MeshInput {
  const { maxTriangles, iso, material, wideIndices = false } = options;
  const { name } = chunk, ranges = chunkRanges(chunk.at, chunk.cells, chunk.step);
  const surface = marchingCubes(chunk.field, { iso, maxTriangles, maxVertices: wideIndices ? undefined : UINT16_VERTICES, name });
  const empty = surface.indices.length === 0;
  return {
    name,
    positions: empty ? ranges.aabbMin : surface.positions,
    normals: empty ? [0, 1, 0] : surface.normals,
    indices: empty ? [0, 0, 0] : surface.indices,
    ranges,
    ...(material === undefined ? {} : { material }),
    ...(wideIndices ? { wideIndices } : {}),
  };
}
