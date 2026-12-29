// The tree over the static placements and the sphere reject of dynamic instances (src/scene/mesh-picking.ts) against
// the flat scan: the same picker with every placement outside the tree and no sphere. Seeded scenes with placements
// that scene edits add and remove, replaced and released meshes, instances that move and slots that are reused.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import {
  createMeshHit, createMeshPicker, pickAll, pickMeshes, syncPickMeshes, type MeshHit, type MeshPicker, type PickEditPlan,
  type PickInstances, type PickStaticSource,
} from '../../src/scene/mesh-picking.ts';
import { pickBox } from './pick-box.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const picked = () => ({ ...pickBox(), pick: true });
type Rng = () => number;
const quat = (rng: Rng): number[] => {
  const q = [rng() - 0.5, rng() - 0.5, rng() - 0.5, rng() - 0.5], l = Math.hypot(...q);
  return q.map((x) => x / l);
};
const vec = (rng: Rng, size: number): number[] => [(rng() - 0.5) * size, (rng() - 0.5) * size, (rng() - 0.5) * size];

/** A bumpy sheet of 2·n·n triangles, off its origin so that a mesh's box is not centred on it. */
function sheet(name: string, n: number, rng: Rng) {
  const positions: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) positions.push((i / n) * 3 - 0.5, rng() - 0.2, (j / n) * 2 + 0.3);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
    indices.push(a, c, b, b, c, d);
  }
  return buildMesh({ name, positions, indices, pick: true });
}

function placement(rng: Rng, meshes: number): PickStaticSource {
  const size = 0.3 + rng() * 1.5, kind = rng();
  return {
    mesh: Math.floor(rng() * meshes), position: vec(rng, 40), rotation: quat(rng),
    scale: kind < 0.6 ? size : kind < 0.97 ? [size * (rng() < 0.3 ? -1 : 1), size * (0.2 + rng()), size * (0.2 + rng())] : [size, 0, size],
    visibility: rng() < 0.15 ? 2 : 1,
  };
}

/** The same picker as the flat scan reads it. */
function flat(p: MeshPicker): MeshPicker {
  return {
    ...p, meshes: p.meshes.map((m) => m && { ...m, radius: Infinity }),
    tree: { nodes: new Float32Array(0), links: new Uint32Array(0), order: new Uint32Array(0), boxes: new Float32Array(0), always: new Int32Array(0), treed: 0 },
  };
}

function slots(capacity: number): PickInstances & { count: number } {
  return {
    count: 1, handles: new Int32Array(capacity), mesh: new Int32Array(capacity), visible: new Uint8Array(capacity),
    transforms: new Float32Array(capacity * 8), stretch: new Float32Array(capacity * 4),
  };
}

const seen = (h: MeshHit): unknown[] => [h.t, h.staticIndex, h.mesh, h.submesh, h.triangle, ...h.point, ...h.normal, ...h.uv];

test('the tree answers as the flat scan does, over seeded scenes with inserts, moves, removals and reused slots', () => {
  for (const seed of [1, 2, 3]) {
    const rng = createRng(seed);
    const meshes = [picked(), sheet('a', 5, rng), sheet('b', 9, rng)];
    let count = 500;
    const statics = Array.from({ length: count }, () => placement(rng, meshes.length));
    const picker = createMeshPicker({ meshes, statics });
    const arena = [0, 1, 2];
    const live = new Set(statics.map((_, i) => i));
    const inst = slots(65);
    let handle = 1;
    const spawn = (slot: number): void => {
      inst.handles[slot] = (handle++ << 8) | slot; inst.visible[slot] = 1; inst.mesh[slot] = arena[Math.floor(rng() * meshes.length)];
      inst.transforms.set([...vec(rng, 40), 0.5 + rng(), ...quat(rng)], slot * 8);
      inst.stretch.set([rng() < 0.2 ? -1 : 1, 0.3 + rng() * 0.7, 1, 0], slot * 4);
      inst.count = Math.max(inst.count, slot + 1);
    };
    for (let s = 1; s < 65; s++) spawn(s);
    const ray = new Float32Array(6), a = createMeshHit(), b = createMeshHit();
    const many = Array.from({ length: 6 }, createMeshHit), flatMany = Array.from({ length: 6 }, createMeshHit);
    let hits = 0, limited = 0, built = 0, tree = picker.tree;
    for (let step = 0; step < 14; step++) {
      for (let s = 1; s < 65; s++) {
        const what = rng();
        if (what < 0.1) inst.handles[s] = 0;
        else if (what < 0.2) spawn(s);
        else if (what < 0.5) inst.transforms.set(vec(rng, 40), s * 8);
      }
      const added = step % 5 === 4 ? [] : Array.from({ length: Math.floor(rng() * 200) }, () => placement(rng, meshes.length));
      const removed = [...live].filter(() => rng() < (step === 9 ? 0.6 : 0.08)).sort((x, y) => x - y);
      const plan: PickEditPlan = {
        addMeshes: { first: meshes.length, descs: [] },
        // A new shape of a mesh moves every box it is placed in.
        replaceMeshes: step === 6 ? [{ index: 1, desc: sheet('a', 3, rng) }] : [],
        updateMeshes: [], addStatics: { first: count, descs: added }, removeStatics: removed,
        release: { meshes: step === 11 ? [2] : [] },
      };
      for (let k = 0; k < added.length; k++) live.add(count + k);
      count += added.length;
      for (const i of removed) live.delete(i);
      syncPickMeshes(picker, plan, arena);
      if (picker.tree !== tree) { built++; tree = picker.tree; }
      const oracle = flat(picker);
      for (let k = 0; k < 250; k++) {
        const from = vec(rng, 60);
        // Half the rays aim at something, so that most of them meet it.
        const slot = 1 + Math.floor(rng() * 64), at = k % 2 ? [...inst.transforms.subarray(slot * 8, slot * 8 + 3)] : vec(rng, 30);
        const d = at.map((v, i) => v - from[i]), l = Math.hypot(...d);
        ray.set([...from, ...d.map((v) => v / l)]);
        if (k % 25 === 0) ray.set([at[0], at[1] + 30, at[2], 0, -1, 0]);
        const mask = k % 7 === 0 ? 2 : 0xffffffff, far = k % 3 === 0 ? rng() * 50 : Infinity;
        const found = pickMeshes(picker, ray, inst, a, mask, far);
        assert.equal(found, pickMeshes(oracle, ray, inst, b, mask, far), `seed ${seed} step ${step} ray ${k}`);
        assert.deepEqual(seen(a), seen(b), `seed ${seed} step ${step} ray ${k}`);
        assert.ok(found ? a.t < far : a.t === Infinity);
        if (found) { hits++; if (far !== Infinity) limited++; }
        if (a.staticIndex >= 0) assert.ok(live.has(a.staticIndex), `static ${a.staticIndex} was removed`);
        const n = pickAll(picker, ray, inst, many, mask, null, far);
        assert.equal(n, pickAll(oracle, ray, inst, flatMany, mask, null, far), `seed ${seed} step ${step} ray ${k}`);
        assert.deepEqual(many.map((h) => h.t), flatMany.map((h) => h.t), `seed ${seed} step ${step} ray ${k}`);
      }
    }
    assert.ok(hits > 500 && limited > 50, `${hits} hits, ${limited} within a distance: the rays meet little`);
    assert.ok(built > 2, 'the tree was built again');
    assert.ok(picker.staticCount < count, 'removed placements were compacted');
  }
});

test('copies keep 16-bit positions, uv0 only where it varies and is asked for', () => {
  const box = picked(), bare = buildMesh({ name: 'bare', positions: [-1, 0, -1, 1, 0, -1, 0, 0, 1], indices: [0, 2, 1], pick: true });
  const statics = [{ mesh: 0 }, { mesh: 1, position: [10, 0, 0] }];
  const full = createMeshPicker({ meshes: [box, bare], statics }), none = createMeshPicker({ meshes: [box, bare], statics }, undefined, false);
  assert.ok(full.meshes[0]!.positions instanceof Uint16Array);
  assert.equal(full.meshes[0]!.positions.length, box.vertexCount * 3);
  assert.equal(full.meshes[1]!.uv.length, 0);
  assert.equal(full.bytes - none.bytes, box.vertexCount * 4);
  const hit = createMeshHit(), inst = slots(1), ray = [0.5, 5, -0.5, 0, -1, 0];
  assert.ok(pickMeshes(full, ray, inst, hit));
  assert.ok(Math.abs(hit.uv[0] - 0.75) < 1e-4 && Math.abs(hit.uv[1] - 0.25) < 1e-4 && hit.t === 4, `${seen(hit)}`);
  assert.ok(pickMeshes(none, ray, inst, hit));
  assert.deepEqual([...hit.uv, hit.t], [0, 0, 4]);
  assert.throws(() => createMeshPicker({ meshes: [box] }, undefined, 1 as unknown as boolean), /pickUv/);
  assert.throws(() => pickMeshes(full, ray, inst, hit, 1, Number.NaN), /maxDistance/);
  assert.throws(() => pickMeshes(full, ray, inst, hit, 1, -1), /maxDistance/);
  assert.equal(pickMeshes(full, ray, inst, hit, 1, 4), false);
  assert.equal(pickMeshes(full, ray, inst, hit, 1, 4.001), true);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: statics that a scene edit adds are picked, and no longer once it removes them`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const canvas = gpu ? gpu.canvas : new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
    const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
    try {
      const content = { meshes: [picked()], materials: [{ name: 'm' }], statics: [], lights: [] } as unknown as SceneContent;
      const scene = await engine.createScene(content, { editable: true });
      const camera = engine.createCamera();
      let frame = 0;
      const publish = async (done: Promise<unknown>): Promise<void> => {
        let over = false;
        void done.then(() => { over = true; }, () => { over = true; });
        for (let k = 0; k < 500 && !over; k++) { engine.frame(scene, camera, frame++ * 16); await new Promise((r) => setImmediate(r)); }
        await done;
      };
      const hit = createMeshHit(), ray = [5, 9, 0, 0, -1, 0];
      assert.equal(scene.pick(ray, hit), false);
      const edit = scene.edit();
      const first = edit.addStatics([{ mesh: 0, position: [5, 0, 0], group: 3 }]);
      await publish(edit.commit());
      assert.equal(scene.pick(ray, hit), true);
      assert.deepEqual([hit.staticIndex, hit.object, hit.t], [first, null, 8]);
      assert.equal(scene.pick(ray, hit, undefined, 8), false);
      assert.equal(scene.pickAll(ray, [createMeshHit()], undefined, 9), 1);
      const gone = scene.edit();
      gone.removeStatics(3);
      await publish(gone.commit());
      assert.equal(scene.pick(ray, hit), false);
      scene.destroy();
    } finally {
      engine.destroy();
      gpu?.restore();
    }
  });
}
