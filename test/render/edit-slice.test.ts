// Slicing a scene edit's CPU work between frames (RFC 22 E1; src/render/edit-slice.ts): the slicer on a controlled
// clock, and an edit of many statics over many chunks on the fake WebGPU device, prepared in slices of a tiny budget
// (a task each chunk, frames drawn between them) and of a huge one (one slice), publishing the same chunks; the report
// counts the slices and the longest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene } from '../../src/engine.ts';
import type { MeshDesc, StaticInstanceDesc } from '../../src/render/content-types.ts';
import type { RenderScene } from '../../src/render/renderer.ts';
import { createEditSlicer } from '../../src/render/edit-slice.ts';
import { installFakeWebGpu } from './fakes.ts';

test('the slicer: a slice ends once it has run its budget, the task yields, and the next unit starts a new one', async () => {
  let t = 0, yields = 0;
  const s = createEditSlicer(2, () => t, async () => { yields++; });
  t = 1;
  assert.equal(s.next(), undefined, 'under the budget: keep going');
  t = 2.5;
  const due = s.next();
  assert.ok(due !== undefined, 'past it: a promise to await');
  await due;
  assert.equal(yields, 1);
  t = 3;
  assert.equal(s.next(), undefined, 'the new slice started at 2.5');
  t = 9;
  // One unit ran 6 ms alone: it is not cut, and the slice it ends is the longest.
  await s.next();
  s.end();
  assert.deepEqual([s.slices, s.longestMs], [3, 6.5]);
});

const quad = (name: string): MeshDesc =>
  buildMesh({ name, positions: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1] });
const MESHES = [quad('tile'), quad('slab')];
const MATERIALS = [{ name: 'a' }, { name: 'b', baseColorFactor: [0.5, 0.6, 0.7, 1] }];
/** 600 statics over a 10 × 10 grid of 16 m chunks, two meshes and both materials: an edit that touches 100 chunks. */
const STATICS: StaticInstanceDesc[] = Array.from({ length: 600 }, (_, k) => ({
  mesh: k % 2, position: [(k % 10) * 16 + (k % 7), 0, (Math.floor(k / 10) % 10) * 16 + (k % 5)], ...(k % 3 === 0 ? { materials: [1] } : {}),
}));

/** By cell: each chunk's draws and triangles. */
function byCell(gpu: RenderScene): Map<string, string> {
  const w = gpu.world, out = new Map<string, string>();
  gpu.edits!.statics.chunks.cells.forEach((cell, c) => {
    if (w.chunkDraws[c] !== 0) out.set(cell, `${w.chunkDraws[c]}/${w.chunkTriangles[c]}`);
  });
  return out;
}

/** Adds STATICS to a scene of one static in one edit with `budgetMs`, drawing frames until it publishes. */
async function addAll(budgetMs: number): Promise<{ report: { slices: number; longestSliceMs: number }; frames: number; cells: Map<string, string> }> {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene: Scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }] }, { editable: true });
    const edit = scene.edit();
    edit.addStatics(STATICS);
    const done = edit.commit({ budgetMs });
    let frames = 0, published = false;
    void done.then(() => { published = true; });
    for (let t = 16; !published && frames < 2000; t += 16) {
      await new Promise((r) => setImmediate(r));
      engine.frame(scene, engine.createCamera(), t);
      frames++;
    }
    const report = await done;
    const cells = byCell(scene.internal);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
    return { report, frames, cells };
  } finally {
    fake.restore();
  }
}

test('webgpu: an edit of statics over 100 chunks prepares in slices of its budget, frames drawn between them, and publishes the same chunks', async () => {
  const whole = await addAll(1e6), sliced = await addAll(1e-3);
  assert.equal(whole.report.slices, 1, 'a huge budget: one slice');
  // A tiny budget: a slice a chunk at most (every chunk is a unit past it), so about as many slices as chunks touched.
  assert.ok(sliced.report.slices > 50, `slices: ${sliced.report.slices}`);
  assert.ok(sliced.frames > whole.frames, `frames drawn while it prepared: ${sliced.frames} against ${whole.frames}`);
  assert.deepEqual(sliced.cells, whole.cells, 'the same chunks, draws and triangles');
  assert.ok(sliced.cells.size >= 100, `chunks drawing: ${sliced.cells.size}`);
});
