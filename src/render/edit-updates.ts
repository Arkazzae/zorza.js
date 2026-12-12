// Vertex updates of mutable meshes on WebGPU (RFC 22 updateMeshes). An update keeps the mesh's vertex count,
// triangles, submeshes and quantisation box (edit-ledger.ts updateMesh), so its rows, bounds and every record that
// copies its mesh info stay; only the bytes of the changed runs of vertices go up. Prepare finds where each run lives
// (the mesh's page and first vertex, its secondary UV stream on page 0, and the stream of every hook that reads a
// changed vertex attribute) and counts the bytes; publish writes them between frames, so the last submitted frame
// read the old vertices and the next reads the new, and marks every shadow view's casters for redrawing. A mesh a merged
// static places is refused by the ledger (merging bakes its vertices); one the build merged everywhere and never
// uploaded is refused here.

import { fail } from '../core/assert.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import { hookMeshProblem } from './hook-streams.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import { SECONDARY_UV_STRIDE, strideOf } from './vertex-layout.ts';

/** A write of an update: `data` at `offset` of `buffer`. */
export interface VertexWrite {
  readonly buffer: GPUBuffer;
  readonly offset: number;
  readonly data: Uint8Array;
}

/** The writes of `plan`'s vertex updates and their bytes. Refuses an update it cannot apply, by name. */
export function prepareVertexUpdates(r: Renderer, scene: RenderScene, plan: EditPlan): { readonly writes: VertexWrite[]; readonly bytes: number } {
  const writes: VertexWrite[] = [];
  if (plan.updateMeshes.length === 0) return { writes, bytes: 0 };
  const edits = scene.edits ?? fail('scene edit: the scene keeps no build state (not created with SceneOptions.editable)');
  const arena = scene.arena;
  for (const u of plan.updateMeshes) {
    const d = u.desc, where = `scene edit: updateMesh: mesh ${u.index} (${d.name})`;
    const a = edits.meshArena[u.index] ?? -1;
    if (a < 0) fail(`${where} is not in the scene`);
    if (arena.uploaded[a] === 0) fail(`${where} was merged into static geometry and never uploaded (set SceneOptions.keepMergedSources)`);
    const row = arena.firstGeometry[a], layout = arena.geometry.layout[row], slot = arena.geometry.vertexSlot[row], base = arena.firstVertex[a];
    const stride = strideOf(d.layout);
    const vertices = slot < 2 ? arena.vertexBuffers[layout] : edits.vertexPages[slot];
    if (vertices === null || vertices === undefined) fail(`${where}: its vertex page ${slot} has no buffer`);
    const runs = (r: Uint32Array, each: (first: number, count: number) => void): void => { for (let k = 0; k < r.length; k += 2) each(r[k], r[k + 1]); };
    runs(u.vertices, (first, count) => writes.push({ buffer: vertices, offset: (base + first) * stride, data: d.vertices.subarray(first * stride, (first + count) * stride) }));
    if (u.secondaryUv.length > 0) {
      // The secondary UV streams are the build's, on page 0 (an edit adds no mesh with one).
      const secondary = slot < 2 ? arena.vertexBuffers[2 + layout] : null;
      if (secondary === null || secondary === undefined || d.secondaryUv === undefined) fail(`${where}: its secondary UV set is not on the build's stream`);
      runs(u.secondaryUv, (first, count) => writes.push({
        buffer: secondary, offset: (base + first) * SECONDARY_UV_STRIDE, data: d.secondaryUv!.subarray(first * SECONDARY_UV_STRIDE, (first + count) * SECONDARY_UV_STRIDE),
      }));
    }
    // The streams of the hooks that read a changed attribute: every attribute of the hook for the run's vertices.
    const changed = u.attributes.filter((x) => x.runs.length > 0);
    if (changed.length === 0) continue;
    const streams = scene.dynamicResources.hookStreams?.byHook;
    for (const def of r.forward.hooks.list) {
      if (def === null || def.attributes.length === 0 || !def.attributes.some((x) => changed.some((c) => c.name === x.name))) continue;
      const stream = streams?.[def.id]?.[layout];
      // A hook the scene has no stream of reads nothing here; a mesh the hook cannot draw has no part of its stream.
      if (stream === null || stream === undefined || hookMeshProblem(d, def) !== null) continue;
      if (slot >= 2) fail(`${where}: its vertex attributes are read by hook '${def.name}', whose stream holds the build's meshes only`);
      const floats = def.attributeStride / 4;
      for (const c of changed) {
        if (!def.attributes.some((x) => x.name === c.name)) continue;
        runs(c.runs, (first, count) => {
          const out = new Float32Array(count * floats);
          for (const x of def.attributes) {
            const own = d.attributes!.find((y) => y.name === x.name)!;
            const view = new DataView(own.data.buffer, own.data.byteOffset, own.data.byteLength);
            for (let v = 0; v < count; v++) {
              for (let k = 0; k < x.width; k++) out[v * floats + x.offset + k] = view.getFloat32(((first + v) * x.width + k) * 4, true);
            }
          }
          writes.push({ buffer: stream, offset: (base + first) * def.attributeStride, data: new Uint8Array(out.buffer) });
        });
      }
    }
  }
  return { writes, bytes: writes.reduce((n, w) => n + w.data.byteLength, 0) };
}

/** Writes the updates between frames, keeps the meshes' descriptions as they leave them, and redraws every shadow view. */
export function publishVertexUpdates(r: Renderer, scene: RenderScene, writes: readonly VertexWrite[], plan: EditPlan): void {
  if (plan.updateMeshes.length === 0) return;
  for (const w of writes) r.device.queue.writeBuffer(w.buffer, w.offset, w.data as Uint8Array<ArrayBuffer>);
  // The description as the update leaves it, with the submeshes it keeps, whose materials the edit state holds as slots.
  const edits = scene.edits;
  if (edits !== null) for (const u of plan.updateMeshes) edits.meshes[u.index] = { ...u.desc, submeshes: edits.meshes[u.index]!.submeshes };
  // A static instancing the mesh, or a dynamic one, casts another shape: every view draws its casters again.
  scene.shadows.staticValid.fill(0);
}
