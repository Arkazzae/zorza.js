// The picking copies of a scene edit are made while the edit is prepared, in slices of its budget, and installed as it
// publishes (src/scene/mesh-picking.ts preparePickEdit, src/scene/edits.ts). The reference for what picking then finds
// is a picker or a scene built from the same content at once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import { createMeshHit } from '../../src/scene/instance-transform.ts';
import { createMeshPicker, preparePickEdit, PICK_STEP, type MeshPicker, type PickEditPlan, type PickMeshSource, type PickStaticSource } from '../../src/scene/mesh-picking.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

/** A wavy sheet of 2·n·n triangles over [-1, 1]², row by row: sorted input, the long scans of a partition. */
function sheet(name: string, n: number): MeshDesc {
  const positions: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) positions.push((i / n) * 2 - 1, 0.1 * Math.sin(i / 3) * Math.cos(j / 5), (j / n) * 2 - 1);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
    indices.push(a, c, b, b, c, d);
  }
  return buildMesh({ name, positions, indices, pick: true });
}

/** A strip of triangles, each following one of four joints. */
function parts(name: string): MeshDesc {
  const positions: number[] = [], indices: number[] = [], joints: number[] = [], weights: number[] = [];
  for (let t = 0; t < 40; t++) {
    positions.push(t, 0, 0, t + 1, 0, 0, t, 1, 0);
    indices.push(t * 3, t * 3 + 1, t * 3 + 2);
    for (let v = 0; v < 3; v++) { joints.push(t % 4, 0, 0, 0); weights.push(1, 0, 0, 0); }
  }
  return { ...buildMesh({ name, positions, indices, joints, weights }), pick: true };
}

/** A grid bending between two joints, picked as posed. */
function bending(name: string): MeshDesc {
  const positions: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (let v = 0; v < 90; v++) { positions.push(v % 10, Math.floor(v / 10), 0); joints.push(0, 1, 0, 0); weights.push(0.5, 0.5, 0, 0); }
  for (let j = 0; j < 8; j++) for (let i = 0; i < 9; i++) { const a = j * 10 + i; indices.push(a, a + 1, a + 10, a + 1, a + 11, a + 10); }
  return { ...buildMesh({ name, positions, indices, joints, weights }), pick: 'posed' };
}

const plan = (meshes: readonly PickMeshSource[], statics: readonly PickStaticSource[], first = { mesh: 0, static: 0 }): PickEditPlan => ({
  addMeshes: { first: first.mesh, descs: meshes }, replaceMeshes: [], updateMeshes: [], addStatics: { first: first.static, descs: statics },
  removeStatics: [], release: { meshes: [] },
});

/** The same typed arrays, to the byte (assert.deepEqual over large ones runs out of memory when they differ). */
function same(a: ArrayBufferView, b: ArrayBufferView, what: string): void {
  assert.equal(a.byteLength, b.byteLength, what);
  assert.ok(Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength)), what);
}

function sameCopies(got: MeshPicker, want: MeshPicker): void {
  assert.equal(got.meshes.length, want.meshes.length);
  want.meshes.forEach((w, i) => {
    const g = got.meshes[i]!;
    assert.equal(g === null, w === null, `mesh ${i}`);
    if (w === null) return;
    same(g.positions, w.positions, `mesh ${i} positions`);
    same(g.indices, w.indices, `mesh ${i} indices`);
    assert.equal(g.radius, w.radius);
    assert.equal(g.posed === null, w.posed === null);
    assert.equal(g.trees.length, w.trees.length);
    w.trees.forEach((t, k) => {
      assert.equal(g.trees[k].joint, t.joint);
      same(g.trees[k].nodes, t.nodes, `mesh ${i} tree ${k} nodes`);
      same(g.trees[k].links, t.links, `mesh ${i} tree ${k} links`);
      same(g.trees[k].order, t.order, `mesh ${i} tree ${k} order`);
    });
  });
  assert.equal(got.staticCount, want.staticCount);
  same(got.staticMesh.subarray(0, got.staticCount), want.staticMesh.subarray(0, want.staticCount), 'placement meshes');
  // An edit of few placements leaves them outside the tree over the placements, which a picker built at once has.
  const copies = (p: MeshPicker): number => p.bytes - p.tree.nodes.byteLength - p.tree.links.byteLength - p.tree.order.byteLength - p.tree.boxes.byteLength - p.tree.always.byteLength;
  assert.equal(copies(got), copies(want));
}

/** Runs a prepare to its install, giving the units of work between its pauses. */
function run(p: MeshPicker, edit: PickEditPlan, arena: readonly number[]): { units: number[]; install: () => void } {
  const made = preparePickEdit(p, edit, arena);
  if (typeof made === 'function') return { units: [], install: made };
  const units: number[] = [];
  let step = made.next();
  while (!step.done) { units.push(step.value); step = made.next(); }
  return { units, install: step.value };
}

test('a mesh of 100,000 triangles is copied in units of work, and nothing changes before the install', () => {
  const mesh = sheet('big', 224), triangles = 2 * 224 * 224;
  const p = createMeshPicker({ meshes: [] });
  const statics = [{ mesh: 0, position: [3, 0, 0] }];
  const { units, install } = run(p, plan([mesh], statics), [0]);
  // A unit is what was handled between two pauses: a part of a step may carry into the next one.
  assert.ok(Math.max(...units) < 2 * PICK_STEP, `longest unit ${Math.max(...units)}`);
  // Every one of the 14 levels of the tree passes every triangle at least once.
  assert.ok(units.reduce((a, b) => a + b, 0) > 14 * triangles);
  assert.deepEqual([p.meshes.length, p.staticCount, p.tree.treed], [0, 0, 0]);
  install();
  sameCopies(p, createMeshPicker({ meshes: [mesh], statics }));
});

test('rigid parts, a posed mesh, replaced and released meshes end as a picker built at once has them', () => {
  const old = sheet('old', 6), gone = sheet('gone', 3), next = sheet('old', 40);
  const statics = [{ mesh: 0 }, { mesh: 1, position: [5, 0, 0] }, { mesh: 0, position: [9, 0, 0] }];
  const p = createMeshPicker({ meshes: [old, gone], statics });
  const rigid = parts('parts'), posed = bending('bending');
  const added = [{ mesh: 2, position: [20, 0, 0] }, { mesh: 3, position: [30, 0, 0] }, { mesh: 0, position: [40, 0, 0] }];
  const edit: PickEditPlan = {
    ...plan([rigid, posed], added, { mesh: 2, static: 3 }), replaceMeshes: [{ index: 0, desc: next }], removeStatics: [2], release: { meshes: [1] },
  };
  // The backend gives the replaced mesh the released one's place, and the added ones new places.
  const arena = [1, -1, 2, 3];
  run(p, edit, arena).install();
  const want = createMeshPicker({ meshes: [next, rigid, posed], statics: [{ mesh: 0 }, { mesh: 0, position: [9, 0, 0] }, ...added.map((s) => ({ ...s, mesh: s.mesh === 0 ? 0 : s.mesh - 1 }))] });
  assert.equal(p.meshes[0], null);
  p.meshes.slice(1).forEach((m, i) => assert.equal(m!.indices.length, want.meshes[i]!.indices.length));
  for (const [at, i] of [[1, 0], [2, 1], [3, 2]]) {
    p.meshes[at]!.trees.forEach((t, k) => { same(t.nodes, want.meshes[i]!.trees[k].nodes, 'nodes'); same(t.order, want.meshes[i]!.trees[k].order, 'order'); });
    assert.equal(p.meshes[at]!.trees.length, want.meshes[i]!.trees.length);
  }
  const live = [...p.staticMesh.subarray(0, p.staticCount)];
  // Placement 1 drew the released mesh, placement 2 was removed: both keep a dead place.
  assert.deepEqual(live, [1, -1, -1, 2, 3, 1]);
  assert.deepEqual([...p.staticIndex.subarray(0, p.staticCount)], [0, 1, 2, 3, 4, 5]);
});

/** Rays down through a row of placements, and what each finds. */
function answers(scene: Scene): string[] {
  const hit = createMeshHit(), out: string[] = [];
  for (let x = -1.5; x < 14; x += 0.37) {
    const found = scene.pick(Float32Array.of(x, 5, 0.21, 0, -1, 0), hit);
    out.push(found ? `${x.toFixed(2)} ${hit.staticIndex} ${hit.triangle} ${hit.t}` : `${x.toFixed(2)} -`);
  }
  return out;
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  const withEngine = async (body: (rig: Rig) => Promise<void>): Promise<void> => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
    try {
      const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high' });
      const camera = engine.createCamera();
      let now = 0;
      await body({
        engine,
        async settle(scene, commit, pending) {
          let done = false;
          const out = commit.finally(() => { done = true; });
          out.catch(() => {});
          for (let k = 0; k < 4000 && !done; k++) {
            await new Promise((r) => setImmediate(r));
            if (!done) pending?.();
            engine.frame(scene, camera, now += 16);
          }
          return out;
        },
      });
      engine.destroy();
      assert.deepEqual((fake ?? gl)!.misuse, []);
    } finally {
      fake?.restore();
    }
  };
  const base = (): SceneContent => ({ meshes: [sheet('tile', 4), sheet('old', 4)], materials: [{ name: 'm' }], statics: [{ mesh: 0 }] });
  const big = sheet('big', 80);
  const added = [{ mesh: 2, position: [4, 0, 0] }, { mesh: 2, position: [8, 0, 0] }];

  test(`${backend}: an edit's copies are sliced, seen only once published, and pick as a scene built at once`, () => withEngine(async ({ engine, settle }) => {
    const scene = await engine.createScene(base(), { editable: true });
    const before = answers(scene);
    const edit = scene.edit();
    edit.addMeshes([big]);
    edit.addStatics(added);
    const report = await settle(scene, edit.commit({ budgetMs: 0.001 }), () => assert.deepEqual(answers(scene), before));
    // 12,800 triangles in 14,000-odd units of at most 2 × PICK_STEP: a slice each under this budget.
    assert.ok(report.slices > 20, `${report.slices} slices`);
    const built = await engine.createScene({ ...base(), meshes: [...base().meshes, big], statics: [{ mesh: 0 }, ...added] });
    assert.deepEqual(answers(scene), answers(built));
    assert.notDeepEqual(answers(scene), before);
    // A replaced mesh with placements: they draw the new triangles.
    const taller = sheet('tile', 12);
    const replace = scene.edit();
    replace.replaceMesh(0, taller);
    await settle(scene, replace.commit({ budgetMs: 0.001 }));
    const again = await engine.createScene({ ...base(), meshes: [taller, base().meshes[1], big], statics: [{ mesh: 0 }, ...added] });
    assert.deepEqual(answers(scene), answers(again));
  }));

  test(`${backend}: an edit aborted while it copies, and one refused at its publish point, leave the picker as it was`, () => withEngine(async ({ engine, settle }) => {
    const scene = await engine.createScene(base(), { editable: true });
    const before = answers(scene), bytes = JSON.stringify(before);
    const dropped = scene.edit();
    dropped.addMeshes([big]);
    dropped.addStatics(added);
    const rejected = assert.rejects(dropped.commit({ budgetMs: 0.001 }), /aborted/);
    for (let k = 0; k < 20; k++) await new Promise((r) => setImmediate(r));
    assert.equal(dropped.state, 'preparing');
    dropped.abort();
    await rejected;
    for (let k = 0; k < 50; k++) await new Promise((r) => setImmediate(r));
    assert.equal(JSON.stringify(answers(scene)), bytes);
    const refused = scene.edit();
    const mesh = refused.addMeshes([big]);
    refused.addStatics([{ mesh, position: [4, 0, 0] }]);
    refused.release({ meshes: [1] });
    const commit = refused.commit();
    await new Promise((r) => setImmediate(r));
    const user = scene.add('old', { position: [0, 50, 0] });
    await assert.rejects(settle(scene, commit), /spawned while the edit was prepared/);
    assert.equal(JSON.stringify(answers(scene)), bytes);
    user.remove();
    await settle(scene, refused.commit());
    assert.notEqual(JSON.stringify(answers(scene)), bytes);
  }));

  test(`${backend}: a scene destroyed while its edit copies rejects the commit and publishes nothing`, () => withEngine(async ({ engine }) => {
    const scene = await engine.createScene(base(), { editable: true });
    const edit = scene.edit();
    edit.addMeshes([big]);
    const rejected = assert.rejects(edit.commit({ budgetMs: 0.001 }), /destroyed/);
    for (let k = 0; k < 20; k++) await new Promise((r) => setImmediate(r));
    assert.equal(edit.state, 'preparing');
    scene.destroy();
    await rejected;
    for (let k = 0; k < 50; k++) await new Promise((r) => setImmediate(r));
  }));
}

interface Rig {
  readonly engine: Awaited<ReturnType<typeof createEngine>>;
  settle<T>(scene: Scene, commit: Promise<T>, pending?: () => void): Promise<T>;
}
