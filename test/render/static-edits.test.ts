// Which chunks a scene edit touches, and their plans (src/render/static-edits.ts, RFC 22 E3): after random sequences of
// statics added and removed, every touched chunk planned alone has the merged groups (their bytes included) and the
// instanced statics a plan of the whole live content gives its cell, and no untouched chunk's would have changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { ResolvedStatic } from '../../src/render/content-defaults.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { editStaticChunks, planChunkSteps, staticChunksOfBuild, type StaticChunks } from '../../src/render/static-edits.ts';
import { drain } from '../../src/render/vertex-layout.ts';
import { planStatics, staticCell, type StaticPlan } from '../../src/render/static-world.ts';

const CHUNK = 16;
const quad = (name: string, w: number): MeshDesc =>
  buildMesh({ name, positions: [0, 0, 0, w, 0, 0, w, 0, w, 0, 0, w], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1] });
const MESHES = [quad('tile', 1), quad('slab', 2), quad('plate', 3), quad('patch', 0.5)];
const mergeable = (): boolean => true;

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

const place = (random: () => number): ResolvedStatic => ({
  mesh: Math.floor(random() * MESHES.length), position: [Math.floor(random() * 4) * 10 - 15, 0, Math.floor(random() * 3) * 10 - 10],
  rotation: [0, 0, 0, 1], scale: 1, ...(random() < 0.2 ? { tint: [1, 0.5, 0.5, 1] } : {}),
});

/** What a plan gives one chunk, its statics named by `content` (plan index → content index). */
function summary(plan: StaticPlan, chunk: number, content: (i: number) => number): string {
  const instanced = plan.instanced.filter((i) => plan.chunkOfStatic[i] === chunk).map(content).sort((a, b) => a - b);
  const merged = plan.merged.filter((m) => m.chunk === chunk).map((m) => {
    const mesh = plan.mergedMeshes[m.mesh];
    let h = 0;
    for (const b of mesh.vertices) h = (Math.imul(h, 31) + b) >>> 0;
    return `${m.material}/${m.tint.join(',')}/${m.sources.map(content).join(',')}/${mesh.vertexCount}/${h}`;
  });
  return JSON.stringify({ instanced, merged });
}

/** Material 1 reads the scene's targets (glass): a static with it is drawn through the dynamic set, in no chunk. */
const glass = (m: number): boolean => m === 1;

/** Per cell, what a plan of the whole live content gives it. */
function freshByCell(chunks: StaticChunks, readsTargets: ((m: number) => boolean) | null = null): Map<string, string> {
  const live = chunks.statics.flatMap((s, i) => (s === undefined ? [] : [{ s, i }]));
  const plan = planStatics(MESHES, live.map((l) => l.s), CHUNK, true, mergeable, readsTargets);
  const cellOfChunk = new Map<number, string>();
  live.forEach((l, j) => { if (plan.chunkOfStatic[j] >= 0) cellOfChunk.set(plan.chunkOfStatic[j], staticCell(MESHES, l.s, CHUNK, null)); });
  const out = new Map<string, string>();
  for (const [c, cell] of cellOfChunk) out.set(cell, summary(plan, c, (j) => live[j].i));
  return out;
}

test('a touched chunk planned alone is what a plan of the whole live content gives its cell; the others stay', () => {
  for (const seed of [1, 2, 3, 4]) {
    const random = rng(seed);
    const built = Array.from({ length: 24 }, () => place(random));
    const plan = planStatics(MESHES, built, CHUNK, true, mergeable);
    let chunks = staticChunksOfBuild(MESHES, built, plan, CHUNK, null);
    // What each chunk holds now, by cell.
    const held = new Map<string, string>(freshByCell(chunks));
    for (let step = 0; step < 60; step++) {
      const live = chunks.statics.flatMap((s, i) => (s === undefined ? [] : [i]));
      const removed = live.filter(() => random() < 0.08);
      const added = Array.from({ length: Math.floor(random() * 4) }, () => place(random));
      const { chunks: after, touched } = editStaticChunks(chunks, MESHES, chunks.statics.length, added, removed, CHUNK, null);
      const fresh = freshByCell(after);
      for (const c of touched) {
        const { indices, plan: alone } = drain(planChunkSteps(after, c, MESHES, CHUNK, true, mergeable, null));
        const cell = after.cells[c];
        const got = indices.length === 0 ? JSON.stringify({ instanced: [], merged: [] }) : summary(alone, 0, (j) => indices[j]);
        assert.equal(got, fresh.get(cell) ?? JSON.stringify({ instanced: [], merged: [] }), `seed ${seed}, step ${step}, chunk ${c} (${cell})`);
        held.set(cell, got);
      }
      // No untouched chunk would plan differently.
      for (const [cell, now] of fresh) assert.equal(held.get(cell), now, `seed ${seed}, step ${step}: untouched cell ${cell} changed`);
      chunks = after;
    }
  }
});

test('statics the build drew through the dynamic set are in no chunk and count in no merging; removing one touches no chunk', () => {
  const random = rng(7);
  // Every fourth static of the build is glass (material 1 on its submesh).
  const built = Array.from({ length: 24 }, (_, i) => (i % 4 === 0 ? { ...place(random), materials: [1] } : place(random)));
  const plan = planStatics(MESHES, built, CHUNK, true, mergeable, glass);
  let chunks = staticChunksOfBuild(MESHES, built, plan, CHUNK, null);
  assert.deepEqual([...chunks.spawned], [0, 4, 8, 12, 16, 20]);
  assert.ok([...chunks.spawned].every((i) => chunks.chunkOf[i] === -1));
  for (let step = 0; step < 30; step++) {
    const removable = chunks.statics.flatMap((s, i) => (s === undefined || chunks.spawned.has(i) ? [] : [i]));
    const removed = removable.filter(() => random() < 0.1);
    const added = Array.from({ length: Math.floor(random() * 3) }, () => place(random));
    const { chunks: after, touched } = editStaticChunks(chunks, MESHES, chunks.statics.length, added, removed, CHUNK, null);
    const fresh = freshByCell(after, glass);
    for (const c of touched) {
      const { indices, plan: alone } = drain(planChunkSteps(after, c, MESHES, CHUNK, true, mergeable, null));
      const got = indices.length === 0 ? JSON.stringify({ instanced: [], merged: [] }) : summary(alone, 0, (j) => indices[j]);
      assert.equal(got, fresh.get(after.cells[c]) ?? JSON.stringify({ instanced: [], merged: [] }), `step ${step}, chunk ${c}`);
    }
    chunks = after;
  }
  const { chunks: after, touched } = editStaticChunks(chunks, MESHES, chunks.statics.length, [], [4], CHUNK, null);
  assert.equal(touched.length, 0);
  assert.deepEqual([...after.spawned], [0, 8, 12, 16, 20]);
  assert.equal(after.statics[4], undefined);
  assert.ok(chunks.spawned.has(4), 'the state before the edit is left as it was');
});
