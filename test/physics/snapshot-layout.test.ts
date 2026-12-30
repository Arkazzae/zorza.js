// The snapshot header: a layout number checked before anything changes, the stores present, and a length check that
// does not tell the contents by the length (a caller may pass a larger buffer).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstDiff } from './helpers.ts';
import { boxShape, sphereShape, World } from '../../src/physics/index.ts';

function scene(): World {
  const w = new World();
  w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  for (let i = 0; i < 6; i++) w.createBody({ shape: sphereShape(0.4), mass: 1, position: [i * 0.3, 1 + i, 0] });
  return w;
}

function hashes(w: World, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) { w.fixedStep(); w.events.clear(); out.push(w.hash()); }
  return out;
}

/** The world refused `buf`: it threw, and then steps on exactly as a twin that was never asked. */
function refusedUnchanged(make: () => World, prepare: (w: World) => Uint8Array, pattern: RegExp): void {
  const w = make(), twin = make();
  const buf = prepare(w);
  prepare(twin);
  const before = w.snapshot();
  assert.throws(() => w.restore(buf), pattern);
  assert.equal(firstDiff(w.snapshot(), before), -1, 'not one byte of the state changed');
  assert.deepEqual(hashes(w, 60), hashes(twin, 60));
}

test('another layout number is refused before anything changes', () => {
  refusedUnchanged(scene, w => {
    for (let i = 0; i < 30; i++) w.fixedStep();
    const s = w.snapshot();
    s[4] = 2; // the layout word
    for (let i = 0; i < 30; i++) w.fixedStep();
    return s;
  }, /not a snapshot of layout 1/);
});

test('a snapshot from before the layout number (contact capacity first) is refused', () => {
  refusedUnchanged(scene, w => {
    const s = w.snapshot();
    const K = w.contacts.capacity;
    s.fill(0, 0, 24);
    s[0] = K & 255; s[1] = (K >>> 8) & 255; s[2] = (K >>> 16) & 255;
    w.fixedStep();
    return s;
  }, /not a snapshot of layout/);
});

test('a buffer shorter than the state it describes is refused before anything changes, also when contacts must resize', () => {
  refusedUnchanged(scene, w => w.snapshot().slice(0, w.snapshotSize - 8), /does not match this world/);
  // A snapshot taken at a larger contact capacity, cut short: the length is checked before the stores resize.
  const big = () => new World({ maxContacts: 64 });
  refusedUnchanged(big, w => {
    w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
    for (let i = 0; i < 40; i++) w.createBody({ shape: sphereShape(0.2), mass: 1, position: [(i % 8) * 0.35, 0.2 + 0.4 * Math.floor(i / 8), 0] });
    for (let i = 0; i < 20; i++) w.fixedStep();
    return w.snapshot().slice(0, 100);
  }, /does not match this world|not a snapshot/);
});

test('a larger unaligned buffer view restores: the contents are not told by the length', () => {
  const w = scene();
  for (let i = 0; i < 20; i++) w.fixedStep();
  const big = new Uint8Array(w.snapshotSize + 4096).subarray(1);
  w.snapshot(big);
  const after = hashes(w, 60);
  w.restore(big);
  assert.deepEqual(hashes(w, 60), after);
});

test('a snapshot taken at another contact capacity restores, and the world runs on as it did', () => {
  const w = new World({ maxContacts: 16 });
  w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  for (let i = 0; i < 40; i++) w.createBody({ shape: sphereShape(0.2), mass: 1, position: [(i % 8) * 0.35, 0.2 + 0.4 * Math.floor(i / 8), 0] });
  const small = w.snapshot();
  const first = hashes(w, 60);
  assert.ok(w.contacts.capacity > 16, 'the contact store grew');
  w.restore(small);
  assert.equal(w.contacts.capacity, 16);
  assert.deepEqual(hashes(w, 60), first);
});

test('restore rewinds the shared static body even when another body gets its handle', () => {
  const w = new World({ maxBodies: 4 });
  const empty = w.snapshot();
  const anchor = w.staticBody(), saved = w.snapshot();
  w.restore(empty);
  const ball = w.createBody({ shape: sphereShape(1) });
  assert.equal(ball.id, anchor.id);
  const next = w.staticBody();
  assert.notEqual(next, ball);
  assert.equal(w.staticBody(), next);
  w.restore(saved);
  assert.equal(w.staticBody(), anchor);
});

test('invalid contact and manifold capacities are refused before resizing the stores', () => {
  const make = () => new World({ maxBodies: 4, maxContacts: 16, maxManifolds: 16 });
  for (const offset of [12, 16]) for (const capacity of [8, 0xffffffff]) {
    refusedUnchanged(make, w => {
      const buf = w.snapshot();
      new DataView(buf.buffer).setUint32(offset, capacity, true);
      return buf;
    }, /does not match this world/);
  }
});

test('shape slots follow collider lifetime, including shared shapes and recycled slots', () => {
  const w = new World({ maxBodies: 4 });
  for (let i = 0; i < 10_000; i++) w.createBody({ shape: boxShape(1, 1, 1) }).remove();
  assert.equal(w.shapes.length, 0);
  const a = w.createBody(), b = w.createBody(), shared = sphereShape(1), permanent = boxShape(2, 2, 2);
  const first = a.addCollider({ shape: shared }), second = b.addCollider({ shape: shared });
  b.addCollider({ shape: permanent });
  a.removeCollider(first);
  assert.ok(w.shapes.includes(shared));
  b.removeColliders([second]);
  assert.ok(!w.shapes.includes(shared));
  for (let i = 0; i < 100; i++) a.removeCollider(a.addCollider({ shape: sphereShape(1) }));
  assert.ok(w.shapes.length <= 2);
  assert.ok(w.shapes.includes(permanent));
  b.remove();
  assert.equal(w.shapes.length, 0);
});

test('a copy of a snapshot restores the captured shapes after churn and branch changes', () => {
  const w = new World({ maxBodies: 4 });
  const a = sphereShape(1), b = sphereShape(2);
  const body = w.createBody({ shape: a });
  const old = w.snapshot().slice();
  body.remove();
  const next = w.createBody({ shape: b });
  const newer = w.snapshot().slice();
  next.remove();
  for (let i = 0; i < 100; i++) w.createBody({ shape: boxShape(1, 1, 1) }).remove();
  const transient = boxShape(3, 3, 3);
  w.createBody({ shape: transient });
  for (const [bytes, shape, distance] of [[old, a, 3], [newer, b, 2], [old, a, 3]] as const) {
    w.restore(bytes);
    assert.ok(!w.shapes.includes(transient));
    assert.ok(w.shapes[w.colliders.shape[0]] === shape);
    assert.equal(w.rayCast({ from: [-4, 0, 0], to: [4, 0, 0] })?.distance, distance);
    assert.equal(firstDiff(w.snapshot(), bytes), -1);
  }
});

test('shape slot reuse after restore is independent of removal order on a discarded branch', () => {
  const w = new World({ maxBodies: 4, maxColliders: 8 });
  const body = w.createBody();
  const add = () => body.addCollider({ shape: sphereShape(1) });
  const first = add(), second = add();
  add();
  body.removeColliders([first, second]);
  const saved = w.snapshot();
  function branch(): number[] {
    add(); add();
    return Array.from(w.colliders.shape);
  }
  const slots = branch();
  w.restore(saved);
  assert.deepEqual(branch(), slots);
});
