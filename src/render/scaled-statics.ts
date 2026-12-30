// Statics of unequal or mirrored scale for a scene edit that only places a uniform one: a streamed level
// (scene/stream-edits.ts) gets a copy of the mesh for each distinct pair of mesh and scale, with the scale baked in by
// the packer's rule (core/math/bake-frame.ts), and places the copy at scale 1. The copies belong to the level like its
// other meshes.

import { bakeFrame, linearTRS } from '../core/math/bake-frame.ts';
import type { MeshDesc, StaticInstanceDesc } from '../scene-contract/content-types.ts';
import { createEditSlicer, runSliced, type EditSlicer } from './edit-slice.ts';
import { staticAxes } from './static-merge.ts';
import { decodeVertices, encodeSteps } from './vertex-layout.ts';

interface Placed { readonly meshes: readonly MeshDesc[]; readonly statics: readonly StaticInstanceDesc[] }

/** Whether `level` places a static that has to be baked before an edit can take it, or holds a mesh with a `stretch` flag. */
export function needsBake(level: Placed): boolean {
  return level.meshes.some((m) => m.stretch) || level.statics.some((s) => axesOf(level.meshes[s.mesh], s) !== null);
}

/** `m` without its flag: the baked copies stand in for the stretch twins, which an edit refuses to make. */
function unflagged(m: MeshDesc): MeshDesc {
  if (!m.stretch) return m;
  const { stretch: _stretch, ...rest } = m;
  return rest;
}

/** The axes to bake into the mesh of static `s`, or null: also for a static or a mesh the edit is left to refuse. */
function axesOf(mesh: MeshDesc | undefined, s: StaticInstanceDesc): [number, number, number] | null {
  if (s.scale === undefined || mesh?.layout !== 'static' || mesh.morph !== undefined || mesh.clusterLod !== undefined || mesh.clusterStream) return null;
  const axes = staticAxes(s.scale);
  return axes !== null && axes.every((a) => Number.isFinite(a) && a !== 0) ? axes : null;
}

/** One mesh per distinct baked scale, in append order. The upload estimate only needs the source of each copy.
 * The bake also redirects its statics to their new indices. */
export function* scaledCopies(level: Placed, statics?: StaticInstanceDesc[]): Generator<{ mesh: MeshDesc; axes: number[] }> {
  const made = new Map<string, number>();
  for (let i = 0; i < level.statics.length; i++) {
    const s = level.statics[i], axes = axesOf(level.meshes[s.mesh], s);
    if (axes === null) continue;
    const key = `${s.mesh}|${axes.join(',')}`;
    let copy = made.get(key);
    if (copy === undefined) {
      copy = level.meshes.length + made.size;
      made.set(key, copy);
      yield { mesh: level.meshes[s.mesh], axes };
    }
    if (statics) statics[i] = { ...s, mesh: copy, scale: 1 };
  }
}

/** `level` with those statics on baked copies, appended to its meshes; a slice of `budgetMs` of work at a time. */
export async function bakeScaledStatics<T extends Placed>(level: T, budgetMs: number, signal: AbortSignal): Promise<T> {
  const slicer = createEditSlicer(budgetMs, undefined, undefined, signal);
  const meshes = level.meshes.map(unflagged), statics = level.statics.slice();
  for (const { mesh, axes } of scaledCopies(level, statics)) {
    const due = slicer.next();
    if (due !== undefined) await due;
    meshes.push(await scaled(mesh, axes, slicer));
  }
  return { ...level, meshes, statics };
}

/** `mesh` with `axes` baked into its positions and frames, its triangles turned over under a mirror. */
async function scaled(mesh: MeshDesc, axes: readonly number[], slicer: EditSlicer): Promise<MeshDesc> {
  const d = decodeVertices(mesh.layout, mesh.vertices, mesh.vertexCount, mesh.aabbMin, mesh.aabbMax, mesh.uvMin, mesh.uvMax);
  const m: number[] = [], nm: number[] = [], f = [0, 0, 0, 0, 0, 0, 0];
  const det = linearTRS(0, 0, 0, 1, axes[0], axes[1], axes[2], m, nm);
  for (let v = 0; v < d.count; v++) {
    for (let k = 0; k < 3; k++) d.positions[v * 3 + k] *= axes[k];
    bakeFrame(m, nm, d.normals[v * 3], d.normals[v * 3 + 1], d.normals[v * 3 + 2],
      d.tangents[v * 4], d.tangents[v * 4 + 1], d.tangents[v * 4 + 2], d.tangents[v * 4 + 3], true, f);
    d.normals.set([f[0], f[1], f[2]], v * 3);
    d.tangents.set([f[3], f[4], f[5], f[6]], v * 4);
  }
  const enc = await runSliced(encodeSteps(mesh.layout, d), slicer);
  let indices = mesh.indices;
  if (det < 0) {
    // A raw section may be a Node Buffer view into the pack. Its slice() shares the backing store.
    indices = Uint8Array.from(mesh.indices);
    const at = mesh.indexFormat === 'uint32' ? new Uint32Array(indices.buffer) : new Uint16Array(indices.buffer);
    for (const { firstIndex, indexCount } of mesh.submeshes) {
      for (let t = firstIndex; t + 2 < firstIndex + indexCount; t += 3) {
        const second = at[t + 1];
        at[t + 1] = at[t + 2];
        at[t + 2] = second;
      }
    }
  }
  // A baked scale rounds again, on the box of the result.
  const { boundsMin: _min, boundsMax: _max, positionStep: _step, stretch: _stretch, ...rest } = mesh;
  return { ...rest, vertices: enc.bytes, indices, aabbMin: enc.aabbMin, aabbMax: enc.aabbMax, uvMin: enc.uvMin, uvMax: enc.uvMax };
}
