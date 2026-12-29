// Which chunks of the static world a scene edit touches, and how each touched chunk is planned again (RFC 22, E3): the
// CPU side of the statics slice on WebGPU (WebGL 2 draws every static as a dynamic instance and has no chunks).
//
// A chunk is a cell (static-world.ts staticCell). The live statics are kept in the scene's order: the content's, then
// each edit's in staging order, which is ascending content index. An edit touches the chunk of each static it adds or
// removes, and every chunk holding a placement of a mesh whose scene-wide count of placements crosses 1, since a mesh
// placed once is merged and one placed more often is instanced (static-merge.ts). A touched chunk is planned alone with
// the scene's counts of placements, which gives it the merged groups and instanced statics a build of the whole live
// content gives that cell: merging never crosses chunks. A chunk keeps its index for the scene's life; an edit's new
// cell takes the next one. A replaced mesh has another box, so its placements move to the cells a build would give them.

import type { ResolvedStatic } from './content-defaults.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import { planSteps, staticCell, type MergeInput, type StaticPlan } from './static-merge.ts';

export interface StaticChunks {
  /** Live statics by content index; undefined where removed. */
  readonly statics: (ResolvedStatic | undefined)[];
  /** The chunk of each static (−1: removed). */
  readonly chunkOf: number[];
  /** The cell of each chunk, and the chunk of each cell. */
  readonly cells: string[];
  readonly chunkOfCell: Map<string, number>;
  /** Live placements of each content mesh in chunks (a static drawn through the dynamic set is in none). */
  readonly uses: number[];
  /**
   * Statics drawn through the dynamic set instead of a chunk (a material that reads the scene's targets: the build's are
   * static-world.ts planStatics `spawned`, an edit's are those `spawns` names). They count in no chunk's merging.
   */
  readonly spawned: ReadonlySet<number>;
}

/** The chunks of a built scene: its statics, with the chunks its plan gave them (planStatics). */
export function staticChunksOfBuild(
  meshes: readonly MeshDesc[], statics: readonly ResolvedStatic[], plan: StaticPlan, chunkSize: number,
  noCastMaterial: ((material: number) => boolean) | null,
): StaticChunks {
  const cells: string[] = [], chunkOfCell = new Map<string, number>(), uses = new Array<number>(meshes.length).fill(0);
  statics.forEach((s, i) => {
    const c = plan.chunkOfStatic[i];
    // Drawn through the dynamic set: in no chunk, and not counted by the build's merging either.
    if (c < 0) return;
    uses[s.mesh]++;
    if (cells[c] === undefined) {
      const cell = staticCell(meshes, s, chunkSize, noCastMaterial);
      cells[c] = cell;
      chunkOfCell.set(cell, c);
    }
  });
  return { statics: [...statics], chunkOf: Array.from(plan.chunkOfStatic), cells, chunkOfCell, uses, spawned: new Set(plan.spawned) };
}

export interface StaticEditResult {
  /** The chunks after the edit (a copy: the scene's until the edit publishes). */
  readonly chunks: StaticChunks;
  /** The chunks to plan again, ascending; those at or past the count before the edit are new. */
  readonly touched: readonly number[];
}

/**
 * The chunks after adding `added` (at content indices from `first`) and removing `removed`, and the chunks that
 * changes: those statics' chunks, and those of every placement of a mesh whose count of placements crossed 1 or that
 * the edit replaces (`replaced`: a merged placement bakes the mesh, an instanced one copies its mesh info).
 */
export function editStaticChunks(
  before: StaticChunks, meshes: readonly MeshDesc[], first: number, added: readonly ResolvedStatic[], removed: readonly number[],
  chunkSize: number, noCastMaterial: ((material: number) => boolean) | null, replaced: ReadonlySet<number> = new Set(),
  spawns: (s: ResolvedStatic) => boolean = () => false,
): StaticEditResult {
  const spawned = new Set(before.spawned);
  const chunks: StaticChunks = {
    statics: [...before.statics], chunkOf: [...before.chunkOf], cells: [...before.cells], chunkOfCell: new Map(before.chunkOfCell),
    uses: [...before.uses], spawned,
  };
  const touched = new Set<number>(), changed = new Set<number>();
  /** The chunk of the static's cell, a new one when the cell has none. */
  const chunkAt = (s: ResolvedStatic): number => {
    const cell = staticCell(meshes, s, chunkSize, noCastMaterial);
    let c = chunks.chunkOfCell.get(cell);
    if (c === undefined) {
      c = chunks.cells.length;
      chunks.cells.push(cell);
      chunks.chunkOfCell.set(cell, c);
    }
    return c;
  };
  for (const i of removed) {
    const s = chunks.statics[i];
    if (s === undefined) continue;
    // One in the dynamic set is in no chunk.
    if (spawned.delete(i)) {
      chunks.statics[i] = undefined;
      continue;
    }
    touched.add(chunks.chunkOf[i]);
    chunks.uses[s.mesh]--;
    changed.add(s.mesh);
    chunks.statics[i] = undefined;
    chunks.chunkOf[i] = -1;
  }
  // A replacement's box can put a placement's centre in another cell. A chunk is planned as one cell: a placement left
  // behind would plan a second chunk beside it, which nothing installs.
  if (replaced.size > 0) {
    chunks.statics.forEach((s, i) => {
      if (s === undefined || chunks.chunkOf[i] < 0 || !replaced.has(s.mesh)) return;
      touched.add(chunks.chunkOf[i]);
      chunks.chunkOf[i] = chunkAt(s);
    });
  }
  added.forEach((s, k) => {
    if (spawns(s)) {
      chunks.statics[first + k] = s;
      chunks.chunkOf[first + k] = -1;
      spawned.add(first + k);
      return;
    }
    const c = chunkAt(s);
    touched.add(c);
    while (chunks.uses.length <= s.mesh) chunks.uses.push(0);
    chunks.uses[s.mesh]++;
    changed.add(s.mesh);
    chunks.statics[first + k] = s;
    chunks.chunkOf[first + k] = c;
  });
  // A mesh placed once is merged, one placed more often instanced: a count that crosses 1 changes every placement.
  const crossed = new Set<number>(replaced);
  for (const m of changed) {
    const was = before.uses[m] ?? 0, is = chunks.uses[m];
    if ((was === 1) !== (is === 1)) crossed.add(m);
  }
  if (crossed.size > 0) {
    chunks.statics.forEach((s, i) => { if (s !== undefined && chunks.chunkOf[i] >= 0 && crossed.has(s.mesh)) touched.add(chunks.chunkOf[i]); });
  }
  return { chunks, touched: [...touched].sort((a, b) => a - b) };
}

/** The live statics of chunk `c`, in the scene's order, with their content indices. */
export function chunkStatics(chunks: StaticChunks, c: number): { readonly indices: number[]; readonly statics: ResolvedStatic[] } {
  const indices: number[] = [], statics: ResolvedStatic[] = [];
  chunks.statics.forEach((s, i) => {
    if (s !== undefined && chunks.chunkOf[i] === c && c >= 0) { indices.push(i); statics.push(s); }
  });
  return { indices, statics };
}

/**
 * Chunk `c` planned alone (planStatics over its statics, with the scene's counts of placements): its one chunk's merged
 * groups and instanced statics are those a build of the whole live content gives its cell. In the steps of the merge
 * (planSteps), for the edit to run between frames.
 */
export function* planChunkSteps(
  chunks: StaticChunks, c: number, meshes: readonly MeshDesc[], chunkSize: number, merge: boolean,
  mergeableMaterial: MergeInput['mergeableMaterial'], noCastMaterial: ((material: number) => boolean) | null, baked?: MergeInput['baked'],
): Generator<void, { readonly indices: number[]; readonly statics: ResolvedStatic[]; readonly plan: StaticPlan }> {
  const { indices, statics } = chunkStatics(chunks, c);
  const plan = yield* planSteps(meshes, statics, chunkSize, merge, mergeableMaterial, null, noCastMaterial, chunks.uses, baked);
  return { indices, statics, plan };
}
