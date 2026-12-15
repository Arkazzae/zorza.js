// meshoptimizer as the reference simplifier of decision C2. It is a third-party baseline for benchmarks only:
// pinned in bench/vendor-package.json, installed under the untracked bench/.vendor by bench/fetch-vendors.sh,
// never a dependency of the package and never imported by the tests that run in CI. It is called as a black
// box through the API its README and type declarations document.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Simplifier } from './registry.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE = join(HERE, '..', '..', '.vendor', 'node_modules', 'meshoptimizer');
const MANIFEST = join(HERE, '..', '..', 'vendor-package.json');

type Flag = 'LockBorder' | 'Sparse' | 'ErrorAbsolute' | 'Prune' | 'Regularize' | 'Permissive' | 'RegularizeLight';

/** The part of MeshoptSimplifier this harness calls, as meshopt_simplifier.d.ts declares it. */
export interface MeshoptSimplifierApi {
  readonly supported: boolean;
  readonly ready: Promise<void>;
  simplify(indices: Uint32Array, positions: Float32Array, positionsStride: number, targetIndexCount: number, targetError: number,
    flags?: Flag[]): [Uint32Array, number];
  simplifyWithAttributes(indices: Uint32Array, positions: Float32Array, positionsStride: number, attributes: Float32Array,
    attributesStride: number, attributeWeights: number[], vertexLock: Uint8Array | null, targetIndexCount: number,
    targetError: number, flags?: Flag[]): [Uint32Array, number];
}

export interface BaselineOptions {
  /** Pass normals and UVs with these five weights (normal x, y, z, then u, v), or positions only when null. */
  readonly attributeWeights: readonly number[] | null;
  /** Relative error limit; large enough that the target triangle count alone decides where it stops. */
  readonly targetError: number;
  readonly flags: readonly Flag[];
}

/**
 * The configuration the C2 gate divides by, chosen from the README:
 * - simplifyWithAttributes with normals and UVs, because the simplifier under test keeps normal and UV terms
 *   and the UV-sign guard; comparing it with a run that ignores attributes would compare different tasks.
 * - Weight 1 for each normal lane: the README calls about 1.0 appropriate for normalised attributes.
 * - Weight 1 for each UV lane: every fixture's UVs span at most 0..1 over the whole mesh, the same range as a
 *   normalised attribute, so the README's advice to divide by the attribute's scale leaves 1.
 * - No LockBorder: the README reserves it for chunks stitched together later; these are whole meshes, and
 *   the locked set passed to the adapter is the way to pin vertices (vertex_lock = 1).
 * - No Prune: every fixture is one connected component, so pruning isolated components has nothing to
 *   remove; with 1.3.0 it returns the same indices on every fixture and ratio.
 * - No Permissive, Regularize or RegularizeLight: the first collapses across attribute seams that the
 *   simplifier under test must keep, the others trade geometric quality away by the README's own account.
 * - No Sparse: the input is the whole mesh, not a subset.
 * - Error limit 1, the top of the documented [0..1] range (100% of the mesh extents), so the target count
 *   decides. With 1.3.0, limits of 10, 1e9 and Infinity return the same indices on every fixture and ratio.
 * Positions scaled by 2, 0.5 or 1024 (exact in float32) return the same indices with and without attributes,
 * so the weights mean the same on the 17 m ridge as on the unit-sized meshes. A scale of 10 rounds the
 * inputs and changes some choices; compare.ts reports that spread beside the gate.
 * The returned index buffer refers to the input vertices; no vertex is moved (simplifyWithUpdate is not used,
 * as the cluster LOD builder never creates or moves vertices).
 */
export const BASELINE_OPTIONS: BaselineOptions = { attributeWeights: [1, 1, 1, 1, 1], targetError: 1, flags: [] };

/** The same call with positions only: the baseline's own best geometric result, printed for reference. */
export const POSITIONS_ONLY_OPTIONS: BaselineOptions = { attributeWeights: null, targetError: 1, flags: [] };

const MISSING = 'meshoptimizer is not installed under bench/.vendor. Run `sh bench/fetch-vendors.sh` from the repository root (it needs the network for npm).';

/** Loads the pinned package from bench/.vendor and waits for its WebAssembly to be ready. */
export async function loadMeshopt(): Promise<{ api: MeshoptSimplifierApi; version: string }> {
  const entry = join(PACKAGE, 'meshopt_simplifier.js');
  if (!existsSync(entry)) throw new Error(MISSING);
  const pinned = (JSON.parse(readFileSync(MANIFEST, 'utf8')) as { dependencies: Record<string, string> }).dependencies.meshoptimizer;
  const version = (JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as { version: string }).version;
  if (pinned === undefined) throw new Error('bench/vendor-package.json does not pin meshoptimizer');
  if (version !== pinned) throw new Error(`bench/.vendor has meshoptimizer ${version} but ${pinned} is pinned. Run \`sh bench/fetch-vendors.sh\`.`);
  const module = await import(pathToFileURL(entry).href) as { MeshoptSimplifier?: MeshoptSimplifierApi };
  const api = module.MeshoptSimplifier;
  if (!api) throw new Error(`meshoptimizer ${version} does not export MeshoptSimplifier from meshopt_simplifier.js`);
  if (!api.supported) throw new Error('meshoptimizer reports that WebAssembly is not supported in this Node.js');
  await api.ready;
  return { api, version };
}

/** Wraps the baseline as a harness simplifier with fixed options. Inputs are copied; the outputs are new arrays. */
export function meshoptSimplifier(api: MeshoptSimplifierApi, options: BaselineOptions): Simplifier {
  return (positions, normals, uvs, indices, locked, targetTriangles) => {
    const vertices = positions.length / 3;
    const target = 3 * Math.max(0, Math.floor(targetTriangles));
    const flags = options.flags.slice();
    let result: [Uint32Array, number];
    if (options.attributeWeights === null && locked.size === 0) {
      result = api.simplify(indices.slice(), positions.slice(), 3, target, options.targetError, flags);
    } else {
      const lock = new Uint8Array(vertices);
      for (const v of locked) lock[v] = 1;
      const weights = options.attributeWeights;
      // With positions only but some vertices locked, a single zero-weight attribute lane carries the lock.
      const stride = weights === null ? 1 : 5;
      const attributes = new Float32Array(vertices * stride);
      if (weights !== null) {
        for (let v = 0; v < vertices; v++) {
          attributes.set(normals.subarray(3 * v, 3 * v + 3), 5 * v);
          attributes.set(uvs.subarray(2 * v, 2 * v + 2), 5 * v + 3);
        }
      }
      result = api.simplifyWithAttributes(indices.slice(), positions.slice(), 3, attributes, stride, weights === null ? [0] : weights.slice(),
        locked.size > 0 ? lock : null, target, options.targetError, flags);
    }
    return { indices: Uint32Array.from(result[0]) };
  };
}
