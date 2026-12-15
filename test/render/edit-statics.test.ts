// Scene edits (RFC 22) on WebGPU, statics (src/render/edit-statics.ts): the chunks an edit touches are planned and
// recorded again alone, at their indices. A fresh build of the live content is the oracle: by cell, each chunk's box,
// draws, triangles and shadow casting equal a scene built from the content as the edits left it (an editable scene
// never edited draws as one without the option: off-proof.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MeshDesc, StaticInstanceDesc } from '../../src/scene-contract/content-types.ts';
import type { RenderScene } from '../../src/render/renderer.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, w: number): MeshDesc =>
  buildMesh({ name, positions: [0, 0, 0, w, 0, 0, w, 0, w, 0, 0, w], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1] });
const MESHES = [quad('tile', 1), quad('slab', 2), quad('plate', 3)];
const MATERIALS = [{ name: 'a' }, { name: 'b', baseColorFactor: [0.5, 0.6, 0.7, 1] }];
const SUN = { kind: 'directional' as const, direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { cascades: 2, distance: 60 } };

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

const place = (random: () => number, meshes: number): StaticInstanceDesc => ({
  mesh: Math.floor(random() * meshes), position: [Math.floor(random() * 4) * 20 - 30, 0, Math.floor(random() * 3) * 20 - 20],
  ...(random() < 0.3 ? { materials: [1] } : {}),
});

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

/** Commits an edit and publishes it at the next frame. */
async function publish(engine: Engine, scene: Scene, stage: (e: ReturnType<Scene['edit']>) => void): Promise<void> {
  const edit = scene.edit();
  stage(edit);
  const done = edit.commit();
  await settle();
  engine.frame(scene, engine.createCamera(), 16);
  await done;
}

/** By cell: each chunk's box, draws, triangles and whether it casts. */
function byCell(gpu: RenderScene): Map<string, string> {
  const w = gpu.world, chunks = gpu.edits!.statics.chunks, out = new Map<string, string>();
  chunks.cells.forEach((cell, c) => {
    if (w.chunkDraws[c] === 0) return;
    const box = [...w.chunkAabb.subarray(c * 6, c * 6 + 6)].map((v) => Math.round(v * 1000) / 1000);
    out.set(cell, JSON.stringify({ box, draws: w.chunkDraws[c], triangles: w.chunkTriangles[c], casts: w.chunkCasts[c], shadowDraws: w.shadowDraws[c] }));
  });
  return out;
}

test('webgpu: after statics added and removed, every chunk draws by cell what a fresh build of the live content draws', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    for (const seed of [1, 2]) {
      const random = rng(seed);
      const built = Array.from({ length: 16 }, () => place(random, MESHES.length));
      const scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: built, lights: [SUN] }, { editable: true });
      const live = new Map<number, StaticInstanceDesc>(built.map((s, i) => [i, s]));
      let next = built.length;
      for (let step = 0; step < 12; step++) {
        const removed = [...live.keys()].filter(() => random() < 0.15);
        const added = Array.from({ length: Math.floor(random() * 4) }, () => place(random, MESHES.length));
        // Statics are removed by group: each static an edit adds here takes a group of its own (1000 + its index), so
        // removing that group removes it alone; the build's statics are in group 0, which no step removes.
        await publish(engine, scene, (e) => {
          for (const i of removed) e.removeStatics(1000 + i);
          if (added.length > 0) e.addStatics(added.map((s, k) => ({ ...s, group: 1000 + next + k })));
        });
        for (const i of removed) if ((live.get(i) as { group?: number } | undefined)?.group === 1000 + i) live.delete(i);
        added.forEach((s, k) => live.set(next + k, { ...s, group: 1000 + next + k } as StaticInstanceDesc));
        next += added.length;
        const content: SceneContent = { meshes: MESHES, materials: MATERIALS, statics: [...live.values()], lights: [SUN] };
        const fresh = await engine.createScene(content, { editable: true });
        assert.deepEqual(byCell(scene.internal), byCell(fresh.internal), `seed ${seed}, step ${step}`);
        fresh.destroy();
      }
      engine.frame(scene, engine.createCamera(), 32);
      scene.destroy();
    }
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a level of a new mesh, a new material and its statics goes in as one edit and draws', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }], lights: [SUN] }, { editable: true });
    const bundles = fake.created.bundle ?? 0;
    await publish(engine, scene, (e) => {
      const [mesh] = [e.addMeshes([quad('level', 4)])];
      const [material] = [e.addMaterials([{ name: 'level', baseColorFactor: [0.2, 0.8, 0.3, 1] }])];
      e.addStatics([{ mesh, position: [100, 0, 100], materials: [material], group: 7 }, { mesh, position: [104, 0, 100], group: 7 }]);
    });
    const gpu = scene.internal, chunk = gpu.edits!.statics.chunks.chunkOfCell.get('6,0,6')!;
    assert.ok(chunk > 0 && gpu.world.chunkDraws[chunk] > 0, 'a new chunk for the new cell, drawing');
    assert.ok((fake.created.bundle ?? 0) > bundles, 'its bundles recorded');
    engine.frame(scene, engine.createCamera(), 32);
    // The level goes again: its chunk is left empty.
    await publish(engine, scene, (e) => e.removeStatics(7));
    assert.equal(gpu.world.chunkDraws[chunk], 0);
    engine.frame(scene, engine.createCamera(), 48);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: an application that draws no frame: the commit of a mesh and its static resolves, and the next frame draws them', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }], lights: [SUN] }, { editable: true });
    const edit = scene.edit();
    const mesh = edit.addMeshes([quad('level', 4)]);
    edit.addStatics([{ mesh, position: [100, 0, 100], group: 7 }]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timed out'>((resolve) => { timer = setTimeout(() => resolve('timed out'), 1000); });
    const won = await Promise.race([edit.commit().then((report) => report.revision), timeout]);
    clearTimeout(timer);
    assert.equal(won, 1, 'published without a frame');
    const gpu = scene.internal, chunk = gpu.edits!.statics.chunks.chunkOfCell.get('6,0,6')!;
    assert.ok(chunk > 0 && gpu.world.chunkDraws[chunk] > 0);
    engine.frame(scene, engine.createCamera(), 16);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a mesh the build merged everywhere goes up when a second placement makes it instanced', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 2 }] }, { editable: true });
    const gpu = scene.internal;
    assert.equal(gpu.arena.uploaded[2], 0, 'placed once: merged, not uploaded');
    await publish(engine, scene, (e) => e.addStatics([{ mesh: 2, position: [1, 0, 1] }]));
    assert.equal(gpu.arena.uploaded[2], 1);
    engine.frame(scene, engine.createCamera(), 32);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a static with a per-axis scale is refused by name', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }] }, { editable: true });
    for (const [s, message] of [
      [{ mesh: 0, scale: [1, 2, 1] }, /static 1 has a per-axis scale/],
    ] as const) {
      const edit = scene.edit();
      edit.addStatics([s as StaticInstanceDesc]);
      await assert.rejects(edit.commit(), message);
      edit.abort();
    }
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: a static edit records both reused and appended mesh rows after a level swap', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const scene = await engine.createScene({ meshes: [MESHES[0]], materials: MATERIALS, statics: [{ mesh: 0 }], lights: [SUN] },
      { editable: true, mergeStatics: false });
    // The first two levels occupy different rows until publication. The third reuses the first row
    // and also appends a row, so contiguous content ids no longer imply contiguous arena indices.
    for (const group of [1, 2, 3]) {
      const tiles = group === 3 ? [quad('bank', 5), quad('bank-east', 2)] : [quad('level' + group, group)];
      const statics = tiles.map((_, i) => ({ mesh: i + 1, position: [10 + 64 * i, 0, 0] }));
      await publish(engine, scene, edit => {
        if (group > 1) edit.releaseGroup(group - 1);
        const first = edit.addMeshes(tiles, { group });
        edit.addStatics(statics.map((s, i) => ({ ...s, mesh: first + i, group })));
      });
      const fresh = await engine.createScene({ meshes: [MESHES[0], ...tiles], materials: MATERIALS,
        statics: [{ mesh: 0 }, ...statics], lights: [SUN] }, { editable: true, mergeStatics: false });
      assert.deepEqual(byCell(scene.internal), byCell(fresh.internal), 'publication ' + group);
      fresh.destroy();
    }
  } finally { engine.destroy(); fake.restore(); }
});
