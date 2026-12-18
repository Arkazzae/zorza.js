// The simplifiers that bench/cluster-lod/quality/compare.ts measures.
//
// A simplifier is a function with this signature:
//
//   (positions, normals, uvs, indices, locked, targetTriangles) => { indices, positions?, normals?, uvs? }
//
//   positions        Float32Array, three per vertex
//   normals          Float32Array, three per vertex
//   uvs              Float32Array, two per vertex
//   indices          Uint32Array, three per triangle, counter-clockwise front faces; split vertices mark
//                    attribute seams, unmatched edges are open borders
//   locked           ReadonlySet<number> of vertex indices whose position and attributes must survive as
//                    they are (empty in the comparison: each fixture is simplified as a whole mesh)
//   targetTriangles  the triangle count to stop at
//
// It must not modify its inputs and returns new arrays. `indices` is required. When the simplifier moves or
// creates vertices it also returns the vertex arrays the new indices refer to; any array it leaves out is
// taken from the input, so a simplifier that only removes triangles returns `{ indices }`. It may stop above
// the target; compare.ts then asks every entry for the count it reached and compares at that count.
//
// Adding a simplifier is one line in `simplifiers`, for example:
//
//   { name: 'quadric', load: async () => (await import('../simplify-quadric.ts')).simplifyQuadric },
//
// compare.ts judges every entry against the one marked 'gate' and prints the verdicts. Only the entries
// marked 'tested' gate: a cell of theirs that fails a clause makes the script exit non-zero.

import { BASELINE_OPTIONS, loadMeshopt, meshoptSimplifier, POSITIONS_ONLY_OPTIONS } from './baseline.ts';
import { oldSimplifier } from './old.ts';

export interface SimplifiedMesh {
  readonly indices: Uint32Array;
  readonly positions?: Float32Array;
  readonly normals?: Float32Array;
  readonly uvs?: Float32Array;
}

export type Simplifier = (
  positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint32Array,
  locked: ReadonlySet<number>, targetTriangles: number,
) => SimplifiedMesh;

export interface SimplifierEntry {
  readonly name: string;
  /** Resolves to the simplifier once anything it needs (a module, WebAssembly) is loaded. */
  readonly load: () => Promise<Simplifier>;
  /**
   * 'gate' marks the baseline every other entry is judged against. 'tested' marks a simplifier under test,
   * whose failing cells fail the run. 'reference' entries are also divisors in the printed "vs" columns. An
   * entry with no role is judged and printed, and gates nothing.
   */
  readonly role?: 'gate' | 'tested' | 'reference';
}

export const simplifiers: readonly SimplifierEntry[] = [
  { name: 'old', load: async () => oldSimplifier },
  { name: 'quadric', role: 'tested', load: async () => (await import('../../../src/cluster-lod/dag/simplify.ts')).simplifyMesh },
  { name: 'meshopt',role: 'gate', load: async () => meshoptSimplifier((await loadMeshopt()).api, BASELINE_OPTIONS) },
  { name: 'meshopt-pos', role: 'reference', load: async () => meshoptSimplifier((await loadMeshopt()).api, POSITIONS_ONLY_OPTIONS) },
];
