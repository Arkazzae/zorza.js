// A mesh that hangs in a net, cut so that the engine can draw it. A vertex follows four points of the net as skin follows
// joints, and the engine counts joints with 8 bits from the first one of an object. So a net above 256 points is drawn as
// several objects, each over some whole columns, all on the one block of joints that the net writes.
//
// Triangles go column by column. This keeps the draw order of overlapping pleats consistent along their full height.

import type { MeshInput } from '../asset/mesh-builder.ts';
import { fail } from '../core/assert.ts';
import { gridStreams, type ClothGrid } from './grid.ts';
import { restPoints, type ClothShape } from './rest.ts';
import { mostJoints, netFrames, Surface } from './surface.ts';

/** A mesh hung on a net. Each vertex names four net points (row × columns + column) and their non-negative weights. */
export type HungMesh = Pick<MeshInput, 'name' | 'positions' | 'indices' | 'pick' | 'stretch' | 'wideIndices' | 'mutable'> &
  Required<Pick<MeshInput, 'normals' | 'uvs' | 'submeshes' | 'joints' | 'weights'>> & {
    /** Linear R, G, B and A in bytes. */
    readonly colors?: Uint8Array;
  };

/** One object of a cloth. Its first joint counts from the start of the net, column by column. */
export interface ClothPatch {
  readonly mesh: MeshInput & Required<Pick<MeshInput, 'joints' | 'weights' | 'submeshes' | 'normals' | 'uvs' | 'ranges'>>;
  readonly firstJoint: number;
}

/** Check the mesh before indexing its streams. Normalise weights for the surface even if passed as bytes. */
function checkMesh(mesh: HungMesh, count: number, where: string): Float64Array {
  const { positions, indices, normals, uvs, colors, joints, weights } = mesh;
  for (const [field, values] of [['positions', positions], ['indices', indices]] as const) {
    if (!values || !Number.isSafeInteger(values.length) || values.length < 3 || values.length > 0xffffffff || values.length % 3 !== 0) {
      fail(`${where}: ${field} has ${values?.length} entries, expected a positive multiple of 3`);
    }
  }
  const vertices = positions.length / 3;
  for (const [field, values, n] of [['positions', positions, 3], ['normals', normals, 3], ['uvs', uvs, 2], ['joints', joints, 4], ['weights', weights, 4]] as const) {
    if (values?.length !== vertices * n) fail(`${where}: ${field} has ${values?.length} entries, expected ${vertices * n}`);
    for (let i = 0; i < values.length; i++) {
      const x = values[i];
      if (!Number.isFinite(x) || !Number.isFinite(Math.fround(x))) fail(`${where}: ${field}[${i}] is ${x}, expected a finite float32`);
    }
  }
  if (colors !== undefined && (!(colors instanceof Uint8Array) || colors.length !== vertices * 4)) {
    fail(`${where}: colors has ${colors?.length} entries, expected ${vertices * 4} bytes`);
  }
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    if (!Number.isInteger(v) || v < 0 || v >= vertices) fail(`${where}: indices[${i}] is ${v}, expected a vertex from 0 to ${vertices - 1}`);
  }
  const out = new Float64Array(weights.length);
  for (let i = 0; i < out.length; i += 4) {
    let sum = 0;
    for (let k = i; k < i + 4; k++) {
      const j = joints[k], w = weights[k];
      if (!Number.isInteger(j) || j < 0 || j >= count) fail(`${where}: joints[${k}] is ${j}, expected a point from 0 to ${count - 1}`);
      if (w < 0) fail(`${where}: weights[${k}] is ${w}, expected 0 or more`);
      sum += w;
    }
    if (sum === 0) fail(`${where}: weights of vertex ${i / 4} are all 0`);
    for (let k = i; k < i + 4; k++) out[k] = weights[k] / sum;
  }
  return out;
}

/** The smallest and the largest value for each of `size` components. */
function range(values: ArrayLike<number>, size: number): { min: number[]; max: number[] } {
  const min = new Array<number>(size).fill(Infinity), max = new Array<number>(size).fill(-Infinity);
  for (let i = 0; i < values.length; i++) { const k = i % size, x = Math.fround(values[i]); if (x < min[k]) min[k] = x; if (x > max[k]) max[k] = x; }
  return { min, max };
}

/** The net that a mesh hangs in: its counts, and its points as the cloth was made, counted from where the mesh does. */
export interface NetShape { readonly columns: number; readonly rows: number; readonly points: Float64Array; readonly wrap?: boolean }

/**
 * Cuts a mesh into patches. A triangle goes to the first patch that has all its joints. Every patch gets the same ranges,
 * so a vertex on a shared column is the same number in both, and no gap opens. The places in a patch are those from which
 * the net's joints take a vertex to its original position. A patch must fit at least two columns within 256 joints.
 */
export function clothPatches(mesh: HungMesh, net: NetShape): ClothPatch[] {
  if (typeof mesh?.name !== 'string' || !mesh.name) fail('cloth: the mesh needs a non-empty name');
  const where = `cloth: '${mesh.name}'`;
  if (!net) fail(`${where}: expected a net`);
  const { columns, rows, points } = net, { joints, indices, uvs, colors, submeshes } = mesh;
  const reach = Math.floor(mostJoints / rows);
  if (reach < 2) fail(`${where}: ${rows} rows, but an object reaches ${mostJoints} joints and needs two columns`);
  const surface = new Surface(points, columns, rows, where, net.wrap), weights = checkMesh(mesh, columns * rows, where);
  const triangles = indices.length / 3, first = new Int32Array(triangles), last = new Int32Array(triangles), left = new Float64Array(triangles), material = new Float64Array(triangles).fill(-1);
  if (!Array.isArray(submeshes) || !submeshes.length) fail(`${where}: expected at least one submesh`);
  for (let k = 0; k < submeshes.length; k++) {
    const part = submeshes[k], start = part?.firstIndex, n = part?.indexCount, m = part?.material;
    if (!(Number.isSafeInteger(start) && start >= 0 && start % 3 === 0 && Number.isSafeInteger(n) && n >= 0 && n % 3 === 0 && start + n <= indices.length)) {
      fail(`${where}: submeshes[${k}] starts at ${start} with ${n} indices, expected whole triangles within ${indices.length} indices`);
    }
    if (!Number.isSafeInteger(m) || m < 0) fail(`${where}: submeshes[${k}].material is ${m}, expected an integer from 0`);
    for (let t = start / 3; t < (start + n) / 3; t++) {
      if (material[t] !== -1) fail(`${where}: submeshes overlap at triangle ${t}`);
      material[t] = m;
    }
  }
  let used = 0;
  for (let t = 0; t < triangles; t++) {
    if (material[t] === -1) continue;
    let low = Infinity, high = 0;
    left[t] = Infinity;
    for (let k = 0; k < 3; k++) {
      let mean = 0;
      for (let v = indices[t * 3 + k] * 4, end = v + 4; v < end; v++) {
        if (!(weights[v] > 0)) continue;
        const column = joints[v] % columns;
        low = Math.min(low, column); high = Math.max(high, column);
        mean += column * weights[v];
      }
      left[t] = Math.min(left[t], mean);
    }
    if (high - low >= reach) fail(`${where}: triangle ${t} goes over ${high - low + 1} columns of the net, more than the ${reach} of one object`);
    first[t] = low; last[t] = high;
    used++;
  }
  if (!used) fail(`${where}: submeshes cover no triangles`);
  const positions = new Float64Array(mesh.positions.length), normals = new Float64Array(mesh.normals.length);
  for (let v = 0; v < positions.length; v += 3) {
    const place = [mesh.positions[v], mesh.positions[v + 1], mesh.positions[v + 2]], normal = [mesh.normals[v], mesh.normals[v + 1], mesh.normals[v + 2]];
    surface.hang(place, normal, joints, weights, v / 3 * 4);
    const long = 1 / Math.sqrt(normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]);
    if (!Number.isFinite(long)) fail(`${where}: normal of vertex ${v / 3} has zero length`);
    for (let k = 0; k < 3; k++) {
      if (!Number.isFinite(Math.fround(place[k]))) fail(`${where}: vertex ${v / 3} lies outside the float32 range after binding`);
      positions[v + k] = place[k]; normals[v + k] = normal[k] * long;
    }
  }
  const order = Int32Array.from({ length: triangles }, (_, t) => t).filter((t) => material[t] !== -1).sort((a, b) => first[a] - first[b] || a - b);
  const box = range(positions, 3), uv = range(uvs, 2), ranges = { aabbMin: box.min, aabbMax: box.max, uvMin: uv.min, uvMax: uv.max };
  const patches: ClothPatch[] = [], place = new Int32Array(positions.length / 3).fill(-1);
  for (let at = 0; at < used;) {
    // The first triangle fits by the span check above. Start with it so every pass consumes at least one.
    const firstColumn = first[order[at]], mine = [order[at]], later: number[] = [];
    for (let end = at + 1; end < used && first[order[end]] < firstColumn + reach; end++) {
      const t = order[end];
      (last[t] < firstColumn + reach ? mine : later).push(t);
    }
    // What reaches further to the right begins the next patch.
    order.set(mine, at); order.set(later, at + mine.length);
    at += mine.length;
    mine.sort((a, b) => material[a] - material[b] || left[a] - left[b] || a - b);
    const list: number[] = [], source: number[] = [], parts: { firstIndex: number; indexCount: number; material: number }[] = [];
    for (const t of mine) {
      const own = material[t];
      let part = parts.at(-1);
      if (!part || part.material !== own) parts.push(part = { firstIndex: list.length, indexCount: 0, material: own });
      part.indexCount += 3;
      for (let k = 0; k < 3; k++) {
        const v = indices[t * 3 + k];
        if (place[v] === -1) { place[v] = source.length; source.push(v); }
        list.push(place[v]);
      }
    }
    for (const v of source) place[v] = -1;
    const take = (values: ArrayLike<number>, size: number): Float64Array => {
      const out = new Float64Array(source.length * size);
      for (let i = 0; i < source.length; i++) for (let k = 0; k < size; k++) out[i * size + k] = values[source[i] * size + k];
      return out;
    };
    // A joint of no weight may be anywhere: it goes to the first one of the patch.
    const own = new Uint8Array(source.length * 4);
    for (let i = 0; i < own.length; i++) { const v = source[i >> 2] * 4 + i % 4; if (weights[v] > 0) own[i] = (joints[v] % columns - firstColumn) * rows + Math.floor(joints[v] / columns); }
    patches.push({
      firstJoint: firstColumn * rows,
      mesh: {
        name: used === mine.length ? mesh.name : `${mesh.name}/${patches.length}`, indices: list, submeshes: parts, ranges, joints: own,
        pick: mesh.pick, stretch: mesh.stretch, wideIndices: mesh.wideIndices, mutable: mesh.mutable,
        positions: take(positions, 3), normals: take(normals, 3), uvs: take(uvs, 2), weights: take(weights, 4), ...(colors ? { colors: Uint8Array.from(take(colors, 4)) } : {}),
      },
    });
  }
  return patches;
}

/** A grid with a UV seam for a ring, or split at column boundaries where a sheet exceeds 256 joints. */
export function clothGridPatches(shape: ClothShape, grid: ClothGrid & { readonly material?: number }): ClothPatch[] {
  const { columns, rows, wrap = false } = shape, points = restPoints(shape);
  const frames = new Float64Array(columns * rows * 9);
  netFrames(points, columns, rows, frames, wrap);
  const streams = gridStreams(points, frames, columns, rows, wrap, grid, `clothGridPatches: '${grid.name}'`);
  const submeshes = [{ firstIndex: 0, indexCount: streams.indices.length, material: grid.material ?? 0 }];
  return clothPatches({ ...streams, name: grid.name, submeshes }, { columns, rows, points, wrap });
}
