// The WaterVolume that createWaterVolume() returns, under the body's rules, and the water block of a snapshot: made on
// first use, restored into a world that has it, refused by a world that has none; and snapshots that do not depend on
// the order in which the joint and water stores were made. Each check has a mutation in tools/physics-mutate.sh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstDiff } from './helpers.ts';
import { boxShape, createJoint, createWaterVolume, prepareJoints, prepareWater, sphereShape, World, type WaterDef } from '../../src/physics/index.ts';

const POOL: WaterDef = { kind: 'box', min: [-3, -1, -3], max: [3, 1, 3], density: 1000 };

function scene(w: World): void {
  w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -1.5, 0] });
  for (let i = 0; i < 5; i++) w.createBody({ shape: sphereShape(0.3), mass: 20, position: [-1 + i * 0.5, 1.5 + i * 0.4, 0] });
}

function hashes(w: World, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) { w.fixedStep(); w.events.clear(); out.push(w.hash()); }
  return out;
}

test('volume removed: the object reads dead and a second remove does nothing', () => {
  const w = new World();
  scene(w);
  const v = createWaterVolume(w, POOL);
  assert.equal(v.alive, true);
  assert.equal(v.remove(), true);
  assert.equal(v.alive, false);
  assert.equal(v.remove(), false);
});

test('volume reused slot and wrapped generation: the old object does not reach the volume made later', () => {
  const w = new World({ maxWaters: 1 });
  scene(w);
  const a = createWaterVolume(w, POOL);
  a.remove();
  const b = createWaterVolume(w, POOL);
  assert.equal(b.slot, a.slot);
  assert.equal(a.alive, false);
  assert.equal(a.remove(), false, 'the old object cannot remove the volume in its slot');
  assert.equal(b.alive, true);
  // As after the generation limit: the next volume gets the very handle `a` had.
  b.remove();
  const W = w.waters! as unknown as { generation: Int32Array; slotBits: number };
  W.generation[a.slot] = a.id >>> W.slotBits;
  const c = createWaterVolume(w, POOL);
  assert.equal(c.id, a.id, 'the handle came round');
  assert.equal(a.alive, false);
  assert.equal(a.remove(), false);
  assert.equal(c.alive, true);
});

test('volume restored: a volume removed after the snapshot comes back to the object the game holds', () => {
  const w = new World();
  scene(w);
  const v = createWaterVolume(w, POOL);
  const snap = w.snapshot();
  v.remove();
  const other = createWaterVolume(w, POOL); // takes v's slot
  w.restore(snap);
  assert.equal(v.alive, true);
  assert.equal(other.alive, false);
});

test('the water store is made by the first volume, and snapshotSize grows by its bytes', () => {
  const w = new World();
  scene(w);
  const size = w.snapshotSize;
  assert.ok(w.waters === null);
  createWaterVolume(w, POOL);
  assert.equal(w.snapshotSize, size + w.waters!.registry.byteLength);
});

test('a snapshot from before the first volume restores into a world that has water, as a world that never had it', () => {
  const w = new World(), twin = new World();
  scene(w); scene(twin);
  for (let i = 0; i < 10; i++) { w.fixedStep(); twin.fixedStep(); }
  const snap = w.snapshot();
  const v = createWaterVolume(w, POOL);
  for (let i = 0; i < 40; i++) w.fixedStep();
  w.restore(snap);
  assert.equal(v.alive, false);
  assert.equal(w.waters!.count, 0);
  assert.deepEqual(hashes(w, 60), hashes(twin, 60));
  const again = createWaterVolume(w, POOL);
  assert.equal(again.id, v.id, 'the store went back to the state it was made in');
});

test('a snapshot with water is refused by a world without it, and that world steps on unchanged', () => {
  const src = new World();
  scene(src);
  createWaterVolume(src, POOL);
  const snap = src.snapshot();
  const w = new World(), twin = new World();
  scene(w); scene(twin);
  for (let i = 0; i < 5; i++) { w.fixedStep(); twin.fixedStep(); }
  const before = w.snapshot();
  assert.throws(() => w.restore(snap), /prepareWater\(world\)/);
  assert.ok(w.waters === null);
  assert.equal(firstDiff(w.snapshot(), before), -1);
  assert.deepEqual(hashes(w, 60), hashes(twin, 60));
});

test('prepareWater lets a world restore a snapshot with water taken elsewhere, hash for hash', () => {
  const src = new World();
  scene(src);
  createWaterVolume(src, POOL);
  for (let i = 0; i < 15; i++) src.fixedStep();
  const snap = src.snapshot();
  const w = new World();
  scene(w);
  prepareWater(w);
  w.restore(snap);
  assert.deepEqual(hashes(w, 60), hashes(src, 60));
});

test('joints and water made in either order give the same snapshot bytes, and each world restores the other\'s', () => {
  const make = (waterFirst: boolean): World => {
    const w = new World();
    scene(w);
    const post = w.createBody({ type: 'static', shape: boxShape(0.1, 1, 0.1), position: [4, 0, 0] });
    const door = w.createBody({ shape: boxShape(0.5, 0.8, 0.05), mass: 3, position: [4.5, 0, 0] });
    const joint = (): void => { createJoint(w, { type: 'hinge', bodyA: post, bodyB: door, anchor: [4, 0, 0], axis: [0, 1, 0] }); };
    if (waterFirst) { createWaterVolume(w, POOL); joint(); } else { joint(); createWaterVolume(w, POOL); }
    return w;
  };
  const a = make(false), b = make(true);
  for (let i = 0; i < 20; i++) { a.fixedStep(); b.fixedStep(); }
  const sa = a.snapshot(), sb = b.snapshot();
  assert.equal(firstDiff(sa, sb), -1, 'the same bytes');
  const after = hashes(a, 60);
  hashes(b, 60);
  b.restore(sa);
  assert.deepEqual(hashes(b, 60), after);
  // The stores made ahead of time, in the other order, read the same snapshot.
  const c = new World();
  scene(c);
  c.createBody({ type: 'static', shape: boxShape(0.1, 1, 0.1), position: [4, 0, 0] });
  c.createBody({ shape: boxShape(0.5, 0.8, 0.05), mass: 3, position: [4.5, 0, 0] });
  prepareWater(c); prepareJoints(c);
  c.restore(sa);
  assert.deepEqual(hashes(c, 60), after);
});

test('volume restored: the snapshot\'s own object comes back, not the object of now that took its handle number', () => {
  const w = new World();
  scene(w);
  prepareWater(w);
  const old = w.snapshot();
  const x = createWaterVolume(w, POOL);
  const a = w.snapshot();
  w.restore(old);
  const z = createWaterVolume(w, POOL);
  assert.ok(z.id === x.id, 'the volume made after the older restore takes the same handle number');
  w.restore(a);
  assert.ok(x.alive && !z.alive, 'the snapshot held x, so x answers');
});
