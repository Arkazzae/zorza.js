import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clothMesh, clothSkin, createClothWorld } from '../../src/cloth/index.ts';
import { boxShape, World } from '../../src/physics/index.ts';
import { drawn, fakeScene } from './scene.ts';

const shape = { columns: 5, rows: 4, width: 2, height: 1.5 } as const;
/** Grid vertex (x, y) of a mesh subdivided 3 times over `shape`. */
const vertex = (x: number, y: number): number => y * 13 + x;

test('the grid mesh of a flat sheet lies on the net, faces +Z and runs its texture once', () => {
  const mesh = clothMesh(shape, { name: 'sheet' });
  assert.equal(mesh.layout, 'skinned');
  assert.equal(mesh.vertices.length / 32, 13 * 10);
  assert.equal(mesh.indices.length / 2, 12 * 9 * 6);
  const scene = fakeScene(), world = createClothWorld(), cloth = world.add({ ...shape, position: [1, 2, 3] });
  cloth.draw(scene, 0);
  // Vertex (6, 3) is half way across and a third of the way down.
  const p = drawn(scene, mesh, vertex(6, 3));
  assert.ok(Math.abs(p[0] - 1) < 2e-3 && Math.abs(p[1] - 1.5) < 2e-3 && Math.abs(p[2] - 3) < 2e-3, String(p));
  const normalZ = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset).getInt16(8 + 0, true);
  assert.equal(normalZ, 0); // octahedral x of +Z
});

test('a turned and moved cloth takes its mesh, offsets along the normal included', () => {
  // A vertex 0.1 m in front of the middle of the sheet.
  const mesh = clothSkin(shape, { name: 'badge', positions: [0, -0.5, 0.1, 0.1, -0.5, 0.1, 0, -0.6, 0.1], indices: [0, 2, 1] });
  const scene = fakeScene(), world = createClothWorld();
  const cloth = world.add({ ...shape, pins: [] });
  cloth.draw(scene, 0);
  // A quarter turn about Y: the sheet's front now faces +X.
  cloth.teleport([10, 0, 0], [0, Math.SQRT1_2, 0, Math.SQRT1_2]);
  world.write();
  const p = drawn(scene, mesh, 0);
  assert.ok(Math.abs(p[0] - 10.1) < 2e-3 && Math.abs(p[1] + 0.5) < 2e-3 && Math.abs(p[2]) < 2e-3, String(p));
});

test('a net blown past its bounds scales its object, so the sphere the engine culls with holds every vertex', () => {
  const mesh = clothMesh(shape, { name: 'flag' });
  const scene = fakeScene(), world = createClothWorld(), cloth = world.add({ ...shape, pins: 'corners', maxStretch: 20 });
  cloth.draw(scene, 0);
  const radius = Math.hypot(...Array.from(mesh.boundsMax!));
  assert.equal(scene.object.scale, 1);
  const inside = (): void => {
    for (let v = 0; v < 130; v++) {
      const p = drawn(scene, mesh, v), o = scene.object.position;
      assert.ok(Math.hypot(p[0] - o.x, p[1] - o.y, p[2] - o.z) <= radius * scene.object.scale + 1e-3, `vertex ${v}`);
    }
  };
  inside();
  cloth.movePin(0, -8, 0, 0);
  for (let i = 0; i < 2; i++) world.fixedStep();
  world.write();
  assert.ok(scene.object.scale > 1, 'pins pulled far apart');
  inside();
  // The held corner is still drawn where it is.
  const p = drawn(scene, mesh, 0);
  assert.ok(Math.abs(p[0] + 8) < 5e-3, String(p));
});

test('a resting or inactive cloth uploads nothing, and removal gives the joints back', () => {
  const scene = fakeScene(), world = createClothWorld(), cloth = world.add(shape);
  cloth.draw(scene, 0);
  assert.throws(() => cloth.draw(scene, 0), /drawn already/);
  for (let i = 0; i < 600; i++) { world.step(1 / 60); world.write(); }
  assert.ok(cloth.sleeping);
  const marks = scene.marks;
  for (let i = 0; i < 10; i++) { world.step(1 / 60); world.write(); }
  assert.equal(scene.marks, marks);
  cloth.wake();
  cloth.running = false;
  world.step(1 / 60);
  world.write();
  assert.equal(scene.marks, marks);
  cloth.remove();
  assert.equal(scene.object.removed, true);
  assert.equal(scene.freed, 20);
});

test('bad meshes are refused', () => {
  assert.throws(() => clothMesh(shape, { name: 'fine', subdivide: 0 }), /clothMesh: 'fine': subdivide/);
  assert.throws(() => clothSkin(shape, { name: 'none', positions: [], indices: [] }), /needs positions/);
  assert.equal(clothMesh(shape, { name: 'named', material: 'linen' }).material, 'linen');
});

test('write follows the drawn pose and interpolates between two full-rate steps', () => {
  const scene = fakeScene(), world = createClothWorld({ alternate: false }), cloth = world.add({ ...shape, pins: [] });
  cloth.draw(scene, 0);
  const centre = (): number => cloth.positions.reduce((sum, v, i) => i % 3 === 1 ? sum + v : sum, 0) / cloth.count;
  world.fixedStep();
  world.fixedStep();
  world.write();
  assert.ok(Math.abs(scene.object.position.y - centre()) < 1e-6);
  const mid = (): number => cloth.fine.positions.reduce((sum, v, i) => i % 3 === 1 ? sum + v : sum, 0) / cloth.count;
  const before = mid();
  // One step and a quarter of the next: a quarter of the way from the step before the last to the last.
  world.step(1.25 / 60);
  world.write();
  assert.ok(Math.abs(scene.object.position.y - (before + 0.25 * (mid() - before))) < 1e-6);
});

test('a removed object leaves the other cloths written, and a step that is not finite is left out', () => {
  // One stand-in scene each, so that one object can go without the other.
  const gone = fakeScene(), kept = fakeScene(), world = createClothWorld();
  world.add({ ...shape }).draw(gone, 0);
  const second = world.add({ ...shape, position: [3, 0, 0] });
  second.draw(kept, 0);
  gone.object.remove();
  // What the engine does with a removed object's pose.
  gone.object.position.set = () => { throw new Error('instance: the object was removed'); };
  const marks = kept.marks;
  second.wake();
  world.step(1 / 60);
  world.write();
  assert.ok(kept.marks > marks);
  world.step(Infinity);
  world.step(1 / 60);
  world.write();
  assert.ok(second.positions.every(Number.isFinite));
  assert.ok(Number.isFinite(kept.object.position.x));
});

test('a cloth whose object is gone may be drawn again, in this scene or another', () => {
  const first = fakeScene(), next = fakeScene(), cloth = createClothWorld().add({ ...shape });
  cloth.draw(first, 0);
  assert.throws(() => cloth.draw(next, 0), /drawn already/);
  first.object.remove();
  cloth.draw(next, 0);
  assert.equal(first.freed, cloth.count);
  assert.equal(cloth.object, next.object);
});

test('a rail, a pin or a wind that moves every step does not ask the world about every point again', () => {
  const asked = (act: (w: ReturnType<typeof createClothWorld>, cloth: ReturnType<ReturnType<typeof createClothWorld>['add']>, step: number) => void): number => {
    const physics = new World();
    physics.createBody({ type: 'static', shape: boxShape(5, 2, 0.1), position: [0, 1, -0.13] });
    const w = createClothWorld({ world: physics, wind: [2, 0, 0.5], gust: 0.5 });
    const cloth = w.add({ columns: 12, rows: 16, width: 1, height: 1.4, position: [0, 2.2, 0] });
    const queries = physics._q;
    let count = 0;
    for (const k of [1, 2] as const) {
      const query = queries[k] as (...a: unknown[]) => unknown;
      (queries as unknown as unknown[])[k] = (...a: unknown[]) => { count++; return query(...a); };
    }
    physics.step(1 / 60);
    for (let i = 0; i < 120; i++) { act(w, cloth, i); w.fixedStep(); }
    count = 0;
    for (let i = 120; i < 240; i++) { act(w, cloth, i); w.fixedStep(); }
    return count;
  };
  const left = asked(() => {});
  for (const act of [
    (w, _c, i) => w.setWind(2 + 0.001 * Math.sin(i / 10), 0, 0.5),
    (_w, c, i) => c.setFrame([0.02 * Math.sin(i / 20), 2.2, 0]),
    (_w, c, i) => c.movePin(0, -0.5, 2.2 + 0.01 * Math.sin(i / 10), 0),
  ] satisfies Parameters<typeof asked>[0][]) {
    const count = asked(act);
    assert.ok(count < left * 2, `${count} queries, ${left} with nothing set`);
  }
});

test('one mesh cannot address a second palette and a rejected draw leaves the net available', () => {
  const world = createClothWorld(), scene = fakeScene();
  const cloth = world.add({ columns: 17, rows: 17, width: 1.6, height: 1.6 });
  assert.throws(() => cloth.draw(scene, 0), /256 points, got 289/);
  assert.equal(cloth.object, null);
  assert.equal(scene.freed, 0);
  assert.equal(scene.marks, 0);
  world.fixedStep();
  assert.ok(cloth.positions.every(Number.isFinite));
});

test('unknown detail is rejected before creating a sheet or changing its level', () => {
  const world = createClothWorld(), detail = 'missing' as 'fine';
  assert.throws(() => world.add({ ...shape, detail }), /detail.*missing/);
  assert.equal(world.cloths.length, 0);
  const cloth = world.add(shape);
  assert.throws(() => cloth.setDetail(detail), /detail.*missing/);
  assert.equal(cloth.detail, 'fine');
  assert.equal(cloth.auto, true);
});
