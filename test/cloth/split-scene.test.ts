import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { fabrics } from '../../src/cloth/fabric.ts';
import { clothGridPatches } from '../../src/cloth/patches.ts';
import { createClothWorld } from '../../src/cloth/simulation.ts';
import { drawn, fakeScene } from './scene.ts';

const shape = { columns: 17, rows: 25, width: 1.6, height: 2.4, fabric: fabrics.voile };
const patches = clothGridPatches(shape, { name: 'sheet', subdivide: 2, material: 2 });
const count = shape.columns * shape.rows;

test('a transferable pose matches the automatic drawing across detail changes and pauses', () => {
  const world = createClothWorld({ wind: [1, 0, 2] });
  const cloth = world.add({ ...shape, position: [1, 3, 0] });
  const direct = fakeScene(), manual = fakeScene(), first = manual.allocateJoints(cloth.count);
  cloth.draw(direct, patches);
  const meshes = patches.map(p => buildMesh(p.mesh));
  let buffer = new Float32Array(12 * cloth.count);
  function transfer(): void {
    cloth.write(buffer, 0);
    const pose = structuredClone(buffer, { transfer: [buffer.buffer] });
    manual.joints.set(pose, first * 12);
    manual.object.position.set(cloth.position[0], cloth.position[1], cloth.position[2]);
    manual.markJoints(first, cloth.count);
    buffer = structuredClone(pose, { transfer: [pose.buffer] });
  }
  // The automatic drawing recentres and rescales the mesh for culling. Compare world positions.
  function compare(): void {
    for (let p = 0; p < patches.length; p++) {
      const offset = first + patches[p].firstJoint;
      for (let v = 0; v < patches[p].mesh.positions.length / 3; v += 17) {
        const a = drawn(direct, meshes[p], v, offset), b = drawn(manual, meshes[p], v, offset);
        for (let k = 0; k < 3; k++) assert.ok(Math.abs(a[k] - b[k]) < 1e-5, `patch ${p}, vertex ${v}, axis ${k}`);
      }
    }
  }
  transfer();
  compare();
  for (let frame = 0; frame < 60; frame++) {
    if (frame === 10) cloth.setDetail('coarse');
    if (frame === 25) cloth.running = false;
    if (frame === 26) cloth.teleport([3, 5, 1]);
    if (frame === 28) cloth.reset();
    if (frame === 30) cloth.running = true;
    if (frame === 40) cloth.setDetail('fine');
    world.fixedStep();
    world.write();
    if (cloth.poseChanged) transfer();
    if (frame >= 25 && frame < 30) assert.equal(cloth.poseChanged, frame === 26 || frame === 28);
    compare();
  }
  assert.ok(manual.marks > 40 && manual.marks <= 58);
});

test('a large grid draws all columns through a single joint allocation, even after changing detail', () => {
  const world = createClothWorld(), cloth = world.add({ ...shape, position: [1, 3, 0] });
  const scene = fakeScene(), views = patches.map(() => fakeScene());
  const starts: number[] = [];
  scene.add = (mesh, options) => {
    const view = views[starts.length];
    starts.push(options!.jointOffset!);
    return view.add(mesh, options);
  };
  const objects = cloth.draw(scene, patches);
  assert.equal(objects.length, 2);
  assert.deepEqual(starts, [256, 256 + 9 * shape.rows]);
  assert.throws(() => cloth.draw(scene, patches), /already/);
  const checkVertices = (atRest: boolean) => {
    const seen = new Set<number>();
    for (let p = 0; p < patches.length; p++) {
      const desc = patches[p].mesh, mesh = buildMesh(desc);
      assert.equal(mesh.submeshes[0].material, 2);
      for (let i = 0; i < desc.positions.length / 3; i++) {
        const c = Math.round(desc.uvs[i * 2] * 16), r = Math.round(desc.uvs[i * 2 + 1] * 24);
        if (desc.uvs[i * 2] * 16 !== c || desc.uvs[i * 2 + 1] * 24 !== r) continue;
        const point = r * shape.columns + c;
        seen.add(point);
        const pos = drawn({ ...scene, object: views[p].object }, mesh, i, starts[p]);
        const target = atRest ? [0.2 + 0.1 * c, 3 - 0.1 * r, 0] : cloth.shown.subarray(point * 3, point * 3 + 3);
        for (let k = 0; k < 3; k++) assert.ok(Math.abs(pos[k] - target[k]) < 0.0001, `point ${point}, axis ${k}: ${pos[k]} vs ${target[k]}`);
      }
    }
    assert.equal(seen.size, count);
  };
  checkVertices(true);
  cloth.wind.set([0, 0, 3]);
  for (const detail of ['fine', 'coarse', 'fine'] as const) {
    cloth.setDetail(detail);
    for (let f = 0; f < 15; f++) world.step(1 / 60);
    world.write();
    assert.ok(Math.abs(cloth.shown.at(-1)!) > 0.001);
    checkVertices(false);
  }
  world.write();
  assert.equal(scene.marks, 4);
  cloth.running = false;
  objects[1].remove();
  world.step(1 / 60);
  world.write();
  assert.equal(objects[0].alive, false);
  assert.equal(scene.freed, count);
  cloth.remove();
  cloth.remove();
  assert.equal(scene.freed, count);
  assert.equal(world.cloths.length, 0);
  assert.throws(() => cloth.draw(scene, patches), /after removal/);
});

test('one patch draws at once, and only its owner releases the block', () => {
  const small = { ...shape, columns: 4, rows: 5 };
  const [patch] = clothGridPatches(small, { name: 'small' });
  const first = createClothWorld(), second = createClothWorld(), cloth = first.add(small);
  const scene = fakeScene();
  const [object] = cloth.draw(scene, patch);
  second.remove(cloth);
  assert.ok(object.alive);
  assert.equal(scene.marks, 1);
  first.remove(cloth);
  assert.equal(scene.freed, 20);
  assert.equal(object.alive, false);
});

test('a failed initial upload gives the range back and permits a retry', () => {
  const world = createClothWorld(), cloth = world.add(shape), broken = fakeScene();
  broken.markJoints = () => { throw new Error('upload'); };
  assert.throws(() => cloth.draw(broken, patches), /upload/);
  assert.equal(broken.freed, count);
  const scene = fakeScene();
  cloth.draw(scene, patches);
  cloth.remove();
  assert.equal(scene.freed, count);
});

test('teleport and reset update a paused drawing immediately, even after replacing the object', () => {
  const small = { ...shape, columns: 4, rows: 5 };
  const [patch] = clothGridPatches(small, { name: 'small' });
  const world = createClothWorld(), cloth = world.add(small), mesh = buildMesh(patch.mesh);
  const old = fakeScene(), scene = fakeScene();
  cloth.draw(old, patch)[0].remove();
  cloth.draw(scene, patch);
  assert.equal(old.freed, 20);
  cloth.wind.set([0, 0, 3]);
  for (let i = 0; i < 12; i++) world.step(1 / 60);
  cloth.running = false;
  cloth.teleport([3, 5, 1]);
  world.write();
  const vertex = patch.mesh.positions.length / 3 - 1;
  const before = drawn(scene, mesh, vertex);
  assert.ok(Math.abs(before[2] - 1) > 0.001);
  assert.ok(Math.abs(before[2] - cloth.shown.at(-1)!) < 0.0001);
  cloth.reset();
  world.write();
  world.write();
  const after = drawn(scene, mesh, vertex);
  for (const [k, expected] of [3.8, 2.6, 1].entries()) assert.ok(Math.abs(after[k] - expected) < 0.0001);
  assert.equal(scene.marks, 3);
  assert.equal(old.marks, 1);
});
