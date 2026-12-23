// From the arrays a parser read to mesh descriptions: unit and up axis, repaired normals, and buildMesh, which
// quantises as for every other mesh. One mesh stays one mesh: above 65 535 vertices its indices are uint32, so
// that vertex and index order survive.

import { buildMesh, type SubmeshInput } from '../asset/mesh-builder.ts';
import { fail } from '../core/assert.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { toEngine, type Losses, type Space } from './common.ts';

/** A mesh in file space. The arrays are changed in place. */
export interface RawMesh {
  readonly name: string;
  readonly positions: Float32Array;
  readonly normals?: Float32Array;
  /** Engine convention: origin top left. */
  readonly uvs?: Float32Array;
  /** Linear RGBA in [0, 1]. */
  readonly colors?: Float32Array;
  readonly indices: Uint32Array;
  readonly submeshes: readonly SubmeshInput[];
}

export function buildRaw(fn: string, raw: RawMesh, space: Space, losses: Losses): MeshDesc {
  const { positions, normals, indices } = raw;
  toEngine(positions, space.zUp, space.unit);
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) fail(`${fn}: mesh '${raw.name}': a position is not a finite float32 after the unit`);
  }
  if (normals) {
    toEngine(normals, space.zUp, 1);
    repairNormals(raw.name, positions, normals, indices, losses);
  }
  return buildMesh({
    name: raw.name,
    positions,
    indices,
    ...(normals ? { normals } : {}),
    ...(raw.uvs ? { uvs: raw.uvs } : {}),
    ...(raw.colors ? { colors: raw.colors } : {}),
    submeshes: raw.submeshes,
    wideIndices: true,
  });
}

/** buildMesh refuses a zero normal: a file's one is replaced by the area-weighted normal of its triangles. */
function repairNormals(name: string, p: Float32Array, n: Float32Array, indices: Uint32Array, losses: Losses): void {
  const bad = new Map<number, [number, number, number]>();
  for (let v = 0; v < n.length / 3; v++) {
    if (!(Math.abs(n[v * 3]) + Math.abs(n[v * 3 + 1]) + Math.abs(n[v * 3 + 2]) > 1e-6)) bad.set(v, [0, 0, 0]);
  }
  if (bad.size === 0) return;
  const face = [0, 0, 0];
  for (let t = 0; t < indices.length; t += 3) {
    faceNormal(p, indices[t], indices[t + 1], indices[t + 2], face);
    for (let k = 0; k < 3; k++) {
      const sum = bad.get(indices[t + k]);
      if (sum) { sum[0] += face[0]; sum[1] += face[1]; sum[2] += face[2]; }
    }
  }
  for (const [v, [x, y, z]] of bad) {
    const l = Math.hypot(x, y, z);
    n[v * 3] = l > 0 ? x / l : 0;
    n[v * 3 + 1] = l > 0 ? y / l : 1;
    n[v * 3 + 2] = l > 0 ? z / l : 0;
  }
  losses.add(`mesh '${name}'.normals`, 'a zero normal was replaced by one computed from the triangles', bad.size);
}

/** The cross product of two edges: the face normal, its length twice the area. */
export function faceNormal(p: ArrayLike<number>, a: number, b: number, c: number, out: number[]): void {
  const ax = p[b * 3] - p[a * 3], ay = p[b * 3 + 1] - p[a * 3 + 1], az = p[b * 3 + 2] - p[a * 3 + 2];
  const bx = p[c * 3] - p[a * 3], by = p[c * 3 + 1] - p[a * 3 + 1], bz = p[c * 3 + 2] - p[a * 3 + 2];
  out[0] = ay * bz - az * by;
  out[1] = az * bx - ax * bz;
  out[2] = ax * by - ay * bx;
}

/** For each set of taken names, the suffix to try next for a base name that was asked for again. */
const suffixes = new WeakMap<Set<string>, Map<string, number>>();

/**
 * `name`, or `name.2`, `name.3`, ... until it is not in `used`; the result is added to it. Names are never taken out
 * of `used`, so the count resumes where it stopped for that base name.
 */
export function uniqueName(name: string, used: Set<string>): string {
  let out = name;
  if (used.has(out)) {
    let next = suffixes.get(used);
    if (next === undefined) suffixes.set(used, next = new Map());
    let k = next.get(name) ?? 2;
    while (used.has(out = `${name}.${k}`)) k++;
    next.set(name, k + 1);
  }
  used.add(out);
  return out;
}
