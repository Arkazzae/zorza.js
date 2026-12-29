// Scene objects (src/scene/instance.ts): never silently wrong. Each case that guards a check names it in brackets;
// test/scene/instance-mutate.sh takes each check out and shows that its case then fails.
//
//   node --test test/scene/instance.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../src/core/assert.ts';
import { fromEuler, toEuler, type EulerOrder } from '../../src/core/math/quat.ts';
import { World } from '../../src/physics/world.ts';
import { createMeshHit } from '../../src/scene/mesh-picking.ts';
import { despawnDynamic, spawnDynamic, STORE_TRANSFORMS } from '../../src/render/dynamic-draws.ts';
import { addMany } from '../../src/scene/many.ts';
import { objectAt, type Instance, type InstancePointerEvent } from '../../src/scene/instance.ts';
import type { Scene } from '../../src/engine.ts';
import { meshes, objectScene } from './instance-scene.ts';

const f32 = Math.fround;
const DEG = Math.PI / 180;
const throwsEngine = (fn: () => unknown, re?: RegExp): void => {
  assert.throws(fn, (e: unknown) => e instanceof EngineError && (re === undefined || re.test(e.message)));
};
const slotPose = (scene: Scene, o: Instance): number[] => {
  const b = o.slot * 8;
  return Array.from(scene.transforms.subarray(b, b + 8));
};
/** Degrees between the rotation in slot pose p and quaternion q (from the chord, which keeps its precision near 0). */
const turn = (p: ArrayLike<number>, q: ArrayLike<number>, at = 4): number => {
  let minus = 0, plus = 0;
  for (let k = 0; k < 4; k++) { minus += (p[at + k] - q[k]) ** 2; plus += (p[at + k] + q[k]) ** 2; }
  return 4 * Math.asin(Math.min(1, Math.sqrt(Math.min(minus, plus)) / 2)) / DEG;
};

test('removed object: reads and writes throw, alive is false [check: slot holds the handle]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('tri', { position: [1, 2, 3] });
  const other = s.scene.add('tri', { position: [7, 7, 7] });
  void a.position.x; // views made while alive
  const pos = a.position, q = a.quaternion;
  assert.equal(a.remove(), true);
  assert.equal(a.alive, false);
  // Before the flush the slot still holds a's numbers: a write would land in a dead slot.
  throwsEngine(() => { pos.x = 5; }, /removed/);
  throwsEngine(() => pos.set(1, 1, 1), /removed/);
  throwsEngine(() => q.x, /removed/);
  throwsEngine(() => a.position, /removed/);
  throwsEngine(() => a.tint, /removed/);
  other.remove();
  throwsEngine(() => { other.position.y = 1; }, /removed/);
  assert.equal(a.remove(), false);
});

test('destroyed scene: every object refuses [check: the scene link is cut at destroy]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('quad', { position: [1, 2, 3] });
  const pos = a.position;
  const before = s.scene.internal.dynamic.transforms;
  s.scene.destroy();
  assert.equal(a.alive, false);
  throwsEngine(() => { pos.x = 9; }, /destroyed/);
  throwsEngine(() => a.quaternion.w, /destroyed/);
  assert.notEqual(before[8], 9);
  throwsEngine(() => s.scene.add('tri'), /destroyed/);
});

test('reused slot: the old object cannot reach the new owner [check: handle and generation]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('wedge', { position: [1, 0, 0] });
  const slot = a.slot;
  a.remove();
  s.frame();
  // Free slots are reused oldest first, one queue per kind: this is the only free 'wedge' slot.
  const b = s.scene.add('wedge', { position: [4, 5, 6] });
  assert.equal(b.slot, slot);
  throwsEngine(() => { a.position.x = -1; });
  assert.deepEqual(slotPose(s.scene, b).slice(0, 3), [4, 5, 6]);
  assert.equal(b.position.x, 4);
});

test('wrapped generation: a handle that repeats still refuses [check: full generation count]', async (t) => {
  // 24 slot bits leave 6 for the generation: handles repeat after 63 reuses of a slot.
  const s = await objectScene({ maxInstances: 0xfffffe }); t.after(s.close);
  assert.equal(s.scene.generationLimit, 63);
  const a = s.scene.add('tri', { position: [1, 0, 0] });
  const handle = a._handle;
  a.remove(); s.frame();
  let h: Instance | undefined;
  for (let reuse = 0; reuse < 200; reuse++) {
    h = s.scene.add('tri');
    if (h._handle === handle) break;
    h.remove(); s.frame();
  }
  assert.ok(h);
  assert.equal(h._handle, handle, 'the handle repeated');
  assert.equal(a.alive, false);
  throwsEngine(() => { a.position.x = 99; });
  const b = h.slot * 8;
  assert.notEqual(s.scene.transforms[b], 99);
});

test('storage grew: the object and the block write the new array [check: arrays read afresh on each access]', async (t) => {
  const s = await objectScene({ dynamicCapacity: 4 }); t.after(s.close);
  const a = s.scene.add('tri', { position: [1, 2, 3] });
  a.position.set(1, 1, 1);
  const before = s.scene.transforms;
  for (let i = 0; i < 64; i++) s.scene.add('quad');
  assert.ok(s.scene.transforms !== before, 'storage was replaced');
  a.position.set(3, 4, 5);
  a.rotation.y = 0.5;
  assert.deepEqual(slotPose(s.scene, a).slice(0, 3), [3, 4, 5]);
  assert.equal(slotPose(s.scene, a)[5], f32(Math.sin(0.25)));
  const block = addMany(s.scene, 'wedge', 8);
  const view = block.transforms;
  for (let i = 0; i < 64; i++) s.scene.add('quad');
  assert.ok(block.transforms !== view, 'the block view follows the new array');
  block.transforms[0] = 42; block.changed(0, 1);
  assert.equal(s.scene.transforms[block._first * 8], 42);
});

for (const writer of ['physics', 'bulk array', 'animation copying a node pose'] as const) {
  test(`another writer (${writer}): one angle refuses, read and write [check: last written quaternion]`, async (t) => {
    const s = await objectScene(); t.after(s.close);
    const a = s.scene.add('tri', { position: [0, 0, 0] });
    a.rotation.y += 0.1;
    const q = new Float64Array(4);
    fromEuler(q, 0, 2 * Math.PI / 3, 0);
    if (writer === 'physics') {
      const world = new World();
      const body = world.createBody({ position: [0, 1, 0], quaternion: q });
      a.follow(body, { interpolate: false }); s.frame(); a.follow(null);
    } else if (writer === 'bulk array') {
      const o = a.slot * 8, tr = s.scene.transforms;
      tr[o + 4] = q[0]; tr[o + 5] = q[1]; tr[o + 6] = q[2]; tr[o + 7] = q[3];
      s.scene.markMoved(a.slot, 1);
    } else {
      a.quaternion.set(q[0], q[1], q[2], q[3]);
    }
    const written = slotPose(s.scene, a).slice(4);
    throwsEngine(() => { a.rotation.y += 10 * DEG; }, /rotation\.set/);
    throwsEngine(() => a.rotation.x, /quat\.toEuler/);
    throwsEngine(() => { a.rotation.z = 1; }, /rotation\.set/);
    // Nothing was written by the refused calls, and the quaternion still reads.
    assert.deepEqual(slotPose(s.scene, a).slice(4), written);
    assert.equal(a.quaternion.y, written[1]);
    // rotation.set takes the angles back.
    a.rotation.set(0, 130 * DEG, 0);
    a.rotation.y += 0;
    assert.equal(a.rotation.y, 130 * DEG);
  });
}

test('the error\'s two lines, run as written, take a heading over 90° back and += turns by 10°', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const car = s.scene.add('tri', { rotation: [0, 0, 0, 'YXZ'] });
  const world = new World(), q = new Float64Array(4), want = new Float64Array(4);
  for (const [pitch, heading, roll] of [[0, 120, 0], [0.3, 150, -0.2], [-0.25, -135, 0.4]]) {
    fromEuler(q, pitch, heading * DEG, roll, 'YXZ');
    const body = world.createBody({ position: [0, 1, 0], quaternion: q });
    car.follow(body, { interpolate: false }); s.frame(); car.follow(null);
    let message = '';
    try { void car.rotation.y; } catch (e) { message = (e as Error).message; }
    // Both lines name the object's own order.
    assert.ok(message.includes("quat.toEuler(out, object.quaternion, 'YXZ')") && message.includes("object.rotation.set(out[0], out[1], out[2], 'YXZ')"), message);
    const out = [0, 0, 0];
    toEuler(out, car.quaternion, 'YXZ');
    car.rotation.set(out[0], out[1], out[2], 'YXZ');
    car.rotation.y += 10 * DEG;
    fromEuler(want, pitch, (heading + 10) * DEG, roll, 'YXZ');
    assert.ok(turn(slotPose(s.scene, car), want) < 0.001, `heading ${heading}°: ${turn(slotPose(s.scene, car), want)}°`);
  }
});

test('a heading from −180° to 180° and back in steps of 10°, then rotation.y += 10° turns by 10°', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('tri');
  const want = new Float64Array(4);
  const steps = [...Array.from({ length: 37 }, (_, i) => -180 + 10 * i), ...Array.from({ length: 37 }, (_, i) => 180 - 10 * i)];
  let worst = 0;
  for (const deg of steps) {
    a.rotation.set(0, deg * DEG, 0, 'YXZ');
    a.rotation.y += 10 * DEG;
    fromEuler(want, 0, (deg + 10) * DEG, 0, 'YXZ');
    worst = Math.max(worst, turn(slotPose(s.scene, a), want));
  }
  assert.ok(worst < 0.001, `worst ${worst}°`);
});

test('own quaternion.set: one angle refuses at every angle, rotation.set restores [check: quaternion.set forgets the angles]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('tri');
  a.rotation.y = 0.3;
  // The very numbers the angles gave: the comparison with the last written quaternion cannot see this write.
  a.quaternion.set(a.quaternion.x, a.quaternion.y, a.quaternion.z, a.quaternion.w);
  throwsEngine(() => a.rotation.y, /quat\.toEuler/);
  throwsEngine(() => { a.rotation.y += 0.1; }, /rotation\.set/);
  a.rotation.set(0, 0.2, 0);
  a.rotation.y += 0.1;
  assert.ok(Math.abs(a.rotation.y - 0.3) < 1e-15);
});

test('objects made with a quaternion refuse one angle and name rotation.set; the common path never throws', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const q = s.scene.add('tri', { quaternion: [0, 0, 0, 1] });
  throwsEngine(() => { q.rotation.y += 0.1; }, /rotation\.set/);
  throwsEngine(() => q.rotation.y, /quat\.toEuler/);
  const node = s.scene.add('quad', { position: [1, 2, 3], quaternion: [0, Math.SQRT1_2, 0, Math.SQRT1_2] });
  throwsEngine(() => { node.rotation.x = 0; }, /rotation\.set/);
  assert.equal(node.quaternion.w, f32(Math.SQRT1_2));
  // The common path.
  const plain = s.scene.add('tri'), placed = s.scene.add('quad', { position: [1, 0, 0] }), turned = s.scene.add('wedge', { rotation: [0.1, 0.2, 0.3] });
  let y = 0, worst = 0;
  const want = new Float64Array(4);
  for (let f = 0; f < 3600; f++) {
    const dt = 1 / 60;
    plain.rotation.y += dt; placed.rotation.y += dt; turned.rotation.y += dt;
    y += dt;
    if (f % 60 === 0) s.frame();
    fromEuler(want, 0.1, 0.2 + y, 0.3);
    worst = Math.max(worst, turn(slotPose(s.scene, turned), want));
  }
  assert.ok(worst < 0.05, `drift over 3,600 steps of += is ${worst} degrees`);
  t.diagnostic(`drift over 3,600 steps of rotation.y += 1/60: worst ${worst.toFixed(5)} degrees`);
});

test('quaternion reads never throw on a live object; after remove or destroy they refuse and alive says so', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('tri', { rotation: [0, 1, 0] });
  a.quaternion.set(0, 0, 0, 1);
  assert.equal(a.quaternion.w, 1);
  a.quaternion.set(0, 1, 0, 0);
  assert.equal(a.quaternion.y, 1);
  a.remove();
  assert.equal(a.alive, false);
  throwsEngine(() => a.quaternion.y, /removed/);
  const b = s.scene.add('tri');
  s.scene.destroy();
  assert.equal(b.alive, false);
  throwsEngine(() => b.quaternion.w, /destroyed/);
});

const ORDERS: EulerOrder[] = ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'];

test('rotation.set in all six orders matches quat.fromEuler; YXZ yaw 120 then += 10 is yaw 130', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('tri');
  const want = new Float64Array(4);
  for (const order of ORDERS) {
    a.rotation.set(0.3, -1.1, 2.2, order);
    fromEuler(want, 0.3, -1.1, 2.2, order);
    const p = slotPose(s.scene, a);
    for (let k = 0; k < 4; k++) assert.ok(Math.abs(p[4 + k] - want[k]) <= 2 ** -23, `${order} component ${k}: ${p[4 + k]} against ${want[k]}`);
    assert.equal(a.rotation.order, order);
  }
  // Without the fourth argument the object keeps its last order.
  a.rotation.set(0.1, 0.2, 0.3);
  assert.equal(a.rotation.order, 'XZY');
  a.rotation.set(0, 120 * DEG, 0, 'YXZ');
  a.rotation.y += 10 * DEG;
  fromEuler(want, 0, 130 * DEG, 0, 'YXZ');
  const p = slotPose(s.scene, a);
  for (let k = 0; k < 4; k++) assert.ok(Math.abs(p[4 + k] - want[k]) <= 2 ** -23);
  // Creation takes the order too, and an object in a reused slot starts with XYZ.
  const b = s.scene.add('wedge', { rotation: [0.3, -1.1, 2.2, 'ZYX'] });
  fromEuler(want, 0.3, -1.1, 2.2, 'ZYX');
  const pb = slotPose(s.scene, b);
  for (let k = 0; k < 4; k++) assert.ok(Math.abs(pb[4 + k] - want[k]) <= 2 ** -23);
  assert.equal(b.rotation.order, 'ZYX');
  const slot = b.slot;
  b.remove(); s.frame();
  const c = s.scene.add('wedge');
  assert.equal(c.slot, slot);
  assert.equal(c.rotation.order, 'XYZ');
  throwsEngine(() => s.scene.add('tri', { rotation: [0, 0, 0, 'xyz' as EulerOrder] }), /order xyz/);
});

test('cascade removal releases the child and its listeners before slot reuse', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const parent = s.scene.add('quad');
  const child = s.scene.add('box', { parent });
  const slot = child.slot;
  child.on('click', () => {});
  parent.remove();
  s.frame();
  assert.equal(child.alive, false);
  assert.ok(child._root.objects[slot] === undefined);
  assert.equal(child._on, null);
});

for (const policy of ['remove', 'detach'] as const) {
  test(`parent removed before its child (onParentRemoved '${policy}') [check: slot holds the handle; offset row read afresh]`, async (t) => {
    const s = await objectScene(); t.after(s.close);
    const parent = s.scene.add('quad', { position: [5, 0, 0], rotation: [0, Math.PI / 2, 0] });
    const child = s.scene.add('tri', { parent, position: [0, 1, 2], onParentRemoved: policy });
    // Another pair stays attached, so the table is not empty after the removal.
    s.scene.add('tri', { parent: s.scene.add('quad'), position: [0, 3, 0] });
    s.frame();
    const wx = child.worldPosition.x, wy = child.worldPosition.y, wz = child.worldPosition.z;
    assert.ok(child.parent === parent);
    parent.remove();
    // Until the flush the child is alive and still in its parent's space.
    assert.equal(child.alive, true);
    assert.equal(child.position.y, 1);
    s.frame();
    if (policy === 'remove') {
      assert.equal(child.alive, false);
      throwsEngine(() => { child.position.x = 1; }, /removed/);
      throwsEngine(() => child.worldPosition.x, /removed/);
    } else {
      assert.equal(child.alive, true);
      assert.ok(child.parent === null);
      // Detached where it was: its position is now in the world, and equal to the world position it had.
      assert.ok(Math.abs(child.position.x - wx) < 1e-5 && Math.abs(child.position.y - wy) < 1e-5 && Math.abs(child.position.z - wz) < 1e-5);
      assert.equal(child.worldPosition.x, child.position.x);
      child.position.x += 1;
      assert.equal(slotPose(s.scene, child)[0], f32(child.position.x));
      // Its rotation was the parent's quarter turn composed in: one angle refuses rather than guess.
      throwsEngine(() => { child.rotation.y += 0.1; }, /rotation\.set/);
    }
  });
}

test('a detached grandchild keeps the latest world pose through cascading removal', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('quad');
  const b = s.scene.add('tri', { parent: a, position: [2, 0, 0] });
  const c = s.scene.add('quad', { parent: b, position: [3, 0, 0], onParentRemoved: 'detach' });
  s.frame();
  a.position.x = 10;
  assert.equal(c.worldPosition.x, 15);
  a.remove();
  s.frame();
  assert.equal(b.alive, false);
  assert.equal(c.parent, null);
  assert.equal(c.position.x, 15);
});

test('child worldPosition before the resolver ran is the composed pose [check: chain composed on read]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const parent = s.scene.add('quad', { position: [5, 0, 0] });
  const child = s.scene.add('tri', { parent, position: [0, 1, 0], scale: 2 });
  // First frame not run yet: the slot still holds the numbers given at add (0, 1, 0).
  assert.deepEqual([child.worldPosition.x, child.worldPosition.y, child.worldPosition.z], [5, 1, 0]);
  s.frame();
  parent.position.x = 8;
  parent.rotation.y = Math.PI;
  child.position.y += 1;
  // Moved this frame, resolved only at the next.
  assert.ok(Math.abs(child.worldPosition.x - 8) < 1e-12 && child.worldPosition.y === 2);
  s.frame();
  assert.equal(slotPose(s.scene, child)[1], 2);
  assert.equal(child.position.y, 2);
  // parent = null takes it down where it is; a parent set again keeps its numbers as the offset.
  child.parent = null;
  assert.ok(child.parent === null);
  assert.ok(Math.abs(child.position.x - 8) < 1e-5);
  child.position.set(0, 1, 0);
  child.parent = parent;
  s.frame();
  assert.ok(Math.abs(slotPose(s.scene, child)[0] - 8) < 1e-5 && Math.abs(slotPose(s.scene, child)[1] - 1) < 1e-5);
  throwsEngine(() => { parent.parent = child; }, /cycle/);
});

test('a joint carries its removal policy into scene.add unless explicitly overridden', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const owner = s.scene.add('quad');
  const source = {
    model: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]),
    version: 1, owner: { version: 1 }, skeleton: { jointCount: 1 },
  };
  const parent = { owner, source, index: 0, onParentRemoved: 'detach' as const };
  const kept = s.scene.add('tri', { parent });
  const removed = s.scene.add('tri', { parent, onParentRemoved: 'remove' });
  owner.remove();
  s.frame();
  assert.equal(kept.alive, true);
  assert.equal(kept.parent, null);
  assert.equal(removed.alive, false);
});

test('worldPosition in a scene with per-axis scale composes the stretched chain [check: the stretch half reads the chain]', async (t) => {
  const s = await objectScene({ stretchMeshes: true }); t.after(s.close);
  const parent = s.scene.add('sbox', { position: [5, 0, 0], scale: [2, 1, 3] });
  const child = s.scene.add('stri', { parent, position: [1, 1, 1] });
  // Before any frame: x 5 + 2 · 1, y 1, z 3 · 1.
  const w = [child.worldPosition.x, child.worldPosition.y, child.worldPosition.z];
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(w[k] - [7, 1, 3][k]) < 1e-5, `before any frame: ${w}`);
  s.frame();
  parent.position.y = 4;
  parent.scale.set(1, 2, 1);
  const before = [child.worldPosition.x, child.worldPosition.y, child.worldPosition.z];
  s.frame();
  const after = slotPose(s.scene, child).slice(0, 3);
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(before[k] - after[k]) < 1e-5, `axis ${k}: ${before[k]} read before the frame, ${after[k]} after`);
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(after[k] - [6, 6, 1][k]) < 1e-5, `after: ${after}`);
});

test('scale writes use the three validated components once on a root and a child', async (t) => {
  const s = await objectScene({ stretchMeshes: true }); t.after(s.close);
  const root = s.scene.add('sbox'), child = s.scene.add('stri', { parent: root });
  for (const o of [root, child]) {
    let reads = 0;
    o.scale = {
      length: 3,
      get 0() { reads++; return -0.5; },
      get 1() { reads++; return 2; },
      get 2() { reads++; return 1.25; },
    };
    assert.equal(reads, 3);
    throwsEngine(() => o.scale.set(1, 2 ** 128, 3), /finite float32/);
    assert.deepEqual([o.scale.x, o.scale.y, o.scale.z], [-0.5, 2, 1.25]);
  }
});

test('an array scale on a child whose mesh says stretch: true, and a refusal naming it on one that does not', async (t) => {
  const s = await objectScene({ stretchMeshes: true }); t.after(s.close);
  const parent = s.scene.add('box', { position: [0, 0, 0] });
  const child = s.scene.add('stri', { parent, position: [1, 0, 0] });
  child.scale = [1, -2, 3];
  assert.deepEqual([child.scale.x, child.scale.y, child.scale.z], [1, -2, 3]);
  s.frame();
  const r = s.scene.stretch, b = child.slot * 4;
  assert.equal(slotPose(s.scene, child)[3], 3);
  assert.deepEqual([r[b], r[b + 1], r[b + 2]].map((v) => v * 3), [f32(1 / 3) * 3, f32(-2 / 3) * 3, 3]);
  // A uniform scale afterwards drops the factors.
  child.scale = 2;
  assert.deepEqual([child.scale.x, child.scale.y, child.scale.z], [2, 2, 2]);
  const plain = s.scene.add('tri', { parent });
  throwsEngine(() => { plain.scale = [1, 2, 3]; }, /stretch/);
  throwsEngine(() => { plain.scale = -1; }, /stretch/);
  throwsEngine(() => s.scene.add('tri', { scale: [1, 2, 3] }), /stretch/);
});

test('frameViews routes pointer events through the displayed rectangle and mask', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const seen: string[] = [];
  s.scene.add('box', { visibility: 1 }).on('pointerdown', () => seen.push('back'));
  s.scene.add('box', { position: [0, 0, 3], visibility: 2 }).on('pointerdown', () => seen.push('front'));
  await s.listening();
  const views = await s.engine.prepareViews(s.scene, [
    { camera: s.camera, mask: 1, rect: { x: 0, y: 0, width: 32, height: 48 } },
    { camera: s.camera, mask: 2, rect: { x: 32, y: 0, width: 32, height: 48 } },
  ]);
  s.engine.frameViews(s.scene, views, 16);
  s.press('pointerdown', 16, 24); s.press('pointerup', 16, 24);
  s.press('pointerdown', 48, 24); s.press('pointerup', 48, 24);
  assert.deepEqual(seen, ['back', 'front']);
  views.release();
});

test('follow waits for an explicit detach when a parent is pending removal', async t => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('quad', { position: [10, 0, 0] });
  const b = s.scene.add('tri', { position: [2, 0, 0], parent: a, onParentRemoved: 'detach' });
  const body = new World().createBody({ position: [30, 0, 0] });
  a.remove();
  throwsEngine(() => b.follow(body), /parent = null/);
  b.parent = null;
  b.follow(body, { interpolate: false });
  s.frame();
  assert.equal(b.worldPosition.x, 30);
});

test('events: a canvas view replaces the previous scene for picking', async (t) => {
  const s = await objectScene(); t.after(s.close);
  let presses = 0;
  s.scene.add('box').on('pointerdown', () => { presses++; });
  await s.listening();
  const other = await s.engine.createScene({ meshes: meshes(false) });
  const list = await s.engine.prepareViews(other, [{ camera: s.camera }]);
  const back = await s.engine.prepareViews(s.scene, [{ camera: s.camera }]);
  s.frame();
  s.engine.frameViews(other, list, 1000);
  s.press('pointerdown');
  assert.equal(presses, 0);
  s.press('pointerup');
  s.engine.frameViews(s.scene, back, 1016);
  s.press('pointerdown');
  assert.equal(presses, 1);
});

test('events: over, down, up, click, move and out through the camera of the last frame; hit.object is the object', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const box = s.scene.add('box');
  const seen: string[] = [];
  let last: InstancePointerEvent | null = null;
  for (const type of ['pointerdown', 'pointerup', 'pointermove', 'pointerover', 'pointerout', 'click'] as const) {
    box.on(type, (e) => { seen.push(e.type); last = e; });
  }
  await s.listening();
  // No frame shown yet: no camera, nothing is hit.
  s.press('pointerdown');
  assert.deepEqual(seen, []);
  s.press('pointerup');
  s.frame();
  s.press('pointermove');
  s.press('pointerdown');
  s.press('pointerup');
  s.press('pointermove', 1, 1);
  assert.deepEqual(seen, ['pointerover', 'pointermove', 'pointerdown', 'pointerup', 'click', 'pointerout']);
  // pointerout off the box: nothing under the pointer.
  assert.ok(last !== null && Number.isNaN((last as InstancePointerEvent).point[0]) && (last as InstancePointerEvent).distance === Infinity);
  seen.length = 0;
  s.press('pointerdown');
  const e = last as unknown as InstancePointerEvent;
  assert.ok(e.object === box);
  assert.ok(Math.abs(e.point[2] - 1) < 1e-4 && Math.abs(e.normal[2] - 1) < 1e-4, `point ${e.point}, normal ${e.normal}`);
  assert.ok(Math.abs(e.distance - 9) < 0.5, `distance ${e.distance}`);
  assert.equal(e.x, 32); assert.equal(e.y, 24); assert.equal(e.button, 0);
  // Down on the box, up off it: no click.
  s.press('pointerup', 1, 1);
  assert.deepEqual(seen, ['pointerover', 'pointerdown', 'pointerout']);
  const hit = createMeshHit(), ray = new Float32Array([0, 0, 10, 0, 0, -1]);
  assert.ok(s.scene.pick(ray, hit) && hit.object === box);
  // off() stops one listener.
  seen.length = 0;
  let extra = 0;
  const fn = (): void => { extra++; };
  box.on('pointerdown', fn); box.off('pointerdown', fn);
  s.press('pointerdown');
  assert.equal(extra, 0);
});

test('events: a touch has no pointerover without a press, and leaves at its up', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const box = s.scene.add('box');
  const seen: string[] = [];
  for (const type of ['pointerover', 'pointerout', 'pointerdown', 'pointerup', 'click'] as const) box.on(type, (e) => seen.push(e.type));
  await s.listening();
  s.frame();
  const touch = { pointerType: 'touch', pointerId: 7 };
  s.press('pointermove', 32, 24, touch);
  assert.deepEqual(seen, []);
  s.press('pointerdown', 32, 24, touch);
  s.press('pointerup', 32, 24, touch);
  assert.deepEqual(seen, ['pointerover', 'pointerdown', 'pointerup', 'click', 'pointerout']);
});

test('events: a listener that removes its object or another one during the dispatch is safe [check: alive before each call]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const box = s.scene.add('box');
  const calls: string[] = [];
  box.on('pointerdown', () => { calls.push('first'); box.remove(); });
  box.on('pointerdown', () => { calls.push('second'); });
  box.on('click', () => { calls.push('click'); });
  await s.listening();
  s.frame();
  s.press('pointerdown');
  s.press('pointerup');
  assert.deepEqual(calls, ['first']);
  // Another object: the front one removes the one behind it, which never hears of it, then the scene goes.
  const front = s.scene.add('box', { position: [0, 0, 2] }), back = s.scene.add('box');
  let backCalls = 0;
  back.on('pointerover', () => { backCalls++; });
  front.on('pointerover', () => { back.remove(); s.scene.destroy(); });
  front.on('pointerdown', () => { calls.push('after destroy'); });
  s.frame();
  s.press('pointerdown');
  assert.equal(backCalls, 0);
  assert.ok(!calls.includes('after destroy'));
  // The listeners left the canvas with the scene.
  assert.equal((s.listeners.get('pointerdown') ?? []).length, 0);
});

test('objectAt rejects a dead handle before the flush and a stale handle after reuse [check: registry ownership]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const a = s.scene.add('box');
  const root = a._root, slot = a.slot, handle = a._handle;
  assert.ok(objectAt(root, handle) === a);

  // The renderer invalidates the handle immediately. The registry still holds the object until flushRemovals.
  assert.ok(despawnDynamic(s.scene.internal.dynamic, handle));
  assert.ok(root.objects[slot] === a);
  assert.ok(objectAt(root, handle) === null, 'the registered object is no longer alive');

  s.frame();
  assert.ok(root.objects[slot] === undefined);
  const b = s.scene.add('box');
  assert.equal(b.slot, slot);
  assert.notEqual(b._handle, handle);
  assert.ok(objectAt(root, b._handle) === b);
  assert.ok(objectAt(root, handle) === null, 'the live object owns a different handle');
});

test('a listener of a removed object never reaches the next owner of its slot [check: the registry entry owns the slot]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  let calls = 0;
  const a = s.scene.add('box');
  a.on('click', () => { calls++; });
  await s.listening();
  s.frame();
  s.press('pointerdown'); s.press('pointerup');
  assert.equal(calls, 1);
  const slot = a.slot;
  const parent = s.scene.add('tri');
  a.parent = parent;
  parent.remove();
  s.frame();
  const core = s.scene.internal;
  assert.equal(spawnDynamic(core.dynamic, core.arena, core.materials, core.arena.names.get('box')!), slot);
  s.frame();
  s.press('pointerdown'); s.press('pointerup');
  assert.equal(calls, 1);
  const hit = createMeshHit();
  assert.ok(s.scene.pick(new Float32Array([0, 0, 10, 0, 0, -1]), hit) && hit.object === null);
});

test('on() needs pick: true on the mesh and names it; Scene.pick reaches statics and objects of pick: true meshes', async (t) => {
  const s = await objectScene(); t.after(s.close);
  throwsEngine(() => s.scene.add('tri').on('click', () => {}), /mesh 'tri'.*pick: true/);
  throwsEngine(() => s.scene.add('box').on('tap' as 'click', () => {}), /no event tap/);
  const hit = createMeshHit();
  // In front of the box at the origin that the line above left, so the ray meets this one first.
  const made = s.scene.add('box', { position: [0, 0, 3] });
  assert.ok(s.scene.pick(new Float32Array([0, 0, 10, 0, 0, -1]), hit) && hit.object === made);
  // A bulk instance blocks the ray but has no object.
  made.remove(); s.frame();
  const bulk = addMany(s.scene, 'box', 1);
  bulk.transforms[2] = 3; bulk.changed();
  assert.ok(s.scene.pick(new Float32Array([0, 0, 10, 0, 0, -1]), hit) && hit.object === null && hit.staticIndex === -1);
});

test('two distant single-slot edits in a block leave the middle untouched', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const block = addMany(s.scene, 'quad', 1024);
  s.frame();
  block.transforms[0] = 1;
  block.changed(0, 1);
  block.transforms[1023 * 8] = 2;
  block.changed(1023, 1);
  s.frame();
  assert.equal(s.scene.internal.dynamic.transformsUploaded, 2);
});

test('distant block and scene edits write only the two runs in either order', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const block = addMany(s.scene, 'quad', 1024);
  s.frame();
  const dyn = s.scene.internal.dynamic, first = block._first;
  const writes: number[][] = [], stores = dyn.stores, write = stores.write.bind(stores);
  stores.write = (kind, offset, data, at, size) => {
    if (kind === STORE_TRANSFORMS) writes.push([offset - first * 32, at - first * 32, size]);
    write(kind, offset, data, at, size);
  };
  for (const [a, b] of [[2, 2], [1, 4], [4, 1], [70, 80]]) {
    for (const reverse of [false, true]) {
      writes.length = 0;
      const last = 1024 - b;
      for (let i = 0; i < a; i++) block.transforms[i * 8] += 0.1;
      for (let i = last; i < 1024; i++) block.transforms[i * 8] -= 0.1;
      if (reverse) s.scene.markMoved(first + last, b);
      block.changed(0, a);
      if (!reverse) block.changed(last, b);
      // Repeating a slot must not double-count an edit outside the bulk run.
      block.changed(last, 1);
      s.frame();
      assert.equal(dyn.transformsUploaded, a + b);
      assert.deepEqual(writes, [[0, 0, a * 32], [last * 32, last * 32, b * 32]]);
    }
  }
});

test('a block: fresh slots in a row, storage, removal and count', async (t) => {
  const s = await objectScene(); t.after(s.close);
  s.scene.add('tri'); s.scene.add('tri').remove(); s.frame();
  // A free slot exists; the block still takes slots in a row.
  const block = addMany(s.scene, 'quad', 100);
  assert.equal(block.count, 100);
  for (let i = 0; i < 100; i++) assert.equal(s.scene.internal.dynamic.mesh[block._first + i], s.scene.internal.arena.names.get('quad'));
  block.count = 10;
  assert.equal(s.scene.internal.dynamic.visible[block._first + 10], 0);
  throwsEngine(() => block.changed(95, 10), /outside the block/);
  block.remove();
  throwsEngine(() => block.transforms, /removed/);
  throwsEngine(() => block.changed(0, 1), /removed/);
  throwsEngine(() => addMany(s.scene, 'quad', 0), /whole number/);
  throwsEngine(() => addMany(s.scene, 'nothing', 3), /nothing/);
});

test('look and the rest: tint by text and numbers, visible, material, uv, user, params, slot', async (t) => {
  const s = await objectScene({ instanceFields: { glow: 'f32', wind: 'vec2f' } }); t.after(s.close);
  const a = s.scene.add('quad', { tint: '#ff8000', params: { glow: 2 } });
  assert.ok(a.tint.r === 1 && Math.abs(a.tint.g - 0.2158605) < 1e-6 && a.tint.b === 0 && a.tint.a === 1, `${a.tint.g}`);
  a.tint = '#fff';
  assert.equal(a.tint.g, 1);
  a.tint = [2, 0.5, 0.25, 0.5];
  assert.deepEqual([a.tint.r, a.tint.a], [2, 0.5]);
  throwsEngine(() => { a.tint = 'gold'; }, /not a colour/);
  throwsEngine(() => { a.tint = '#12345'; }, /not a colour/);
  a.visible = false;
  assert.equal(a.visible, false);
  assert.equal(a.material, 0);
  a.uvOffset.set(0.5, 0.25);
  a.uvScale.x = 2;
  assert.deepEqual([a.uvScale.x, a.uvScale.y, a.uvOffset.x, a.uvOffset.y], [2, 1, 0.5, 0.25]);
  a.user.set(1, 2, 3);
  assert.deepEqual([a.user.x, a.user.y, a.user.z], [1, 2, 3]);
  assert.equal(a.params.glow, 2);
  a.params.wind = [0.5, -1];
  assert.deepEqual(a.params.wind, [0.5, -1]);
  assert.throws(() => { a.params.wind = [1, 2, 3]; }, /wind/);
  assert.throws(() => { a.params.glow = [1]; }, /glow/);
  assert.deepEqual(a.params.wind, [0.5, -1]);
  assert.throws(() => { (a.params as Record<string, number>).glwo = 1; }, TypeError);
  assert.ok(a.slot >= 0);
});

test('visible takes the truth value, from add and from the setter [check: no === true]', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const vis = () => s.scene.internal.dynamic.visible;
  // What plain JavaScript passes: numbers and text, not only booleans.
  const hidden = s.scene.add('tri', { visible: 0 as unknown as boolean });
  assert.equal(hidden.visible, false);
  assert.equal(vis()[hidden.slot], 0);
  const o = s.scene.add('tri');
  o.visible = 0 as unknown as boolean;
  assert.equal(o.visible, false);
  o.visible = 1 as unknown as boolean;
  assert.equal(o.visible, true);
  assert.equal(vis()[o.slot], 1);
  o.visible = '' as unknown as boolean;
  assert.equal(o.visible, false);
});

test('follow copies a body before children resolve and leaves its last pose on removal', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const world = new World();
  const body = world.createBody({ position: [3, 4, 5], quaternion: [0, 0, 1, 0] });
  const a = s.scene.add('box', { scale: 2 });
  const child = s.scene.add('tri', { parent: a, position: [1, 0, 0] });
  a.follow(body, { interpolate: false, offset: [1, 0, 0] });
  throwsEngine(() => { a.position.x = 2; }, /follow\(null\)/);
  throwsEngine(() => a.rotation.set(0, 0, 1), /follow/);
  s.frame();
  assert.deepEqual(slotPose(s.scene, a).slice(0, 4), [2, 4, 5, 2]);
  assert.equal(slotPose(s.scene, child)[0], 0);
  body.remove(); s.frame();
  assert.equal(a.position.x, 2);
  a.position.x = 7; s.frame();
  assert.equal(a.position.x, 7);
});

test('frameViews copies a body after the update and before resolving children', async (t) => {
  const s = await objectScene(); t.after(s.close);
  const body = new World().createBody({ position: [1, 0, 0] });
  const parent = s.scene.add('box');
  const child = s.scene.add('tri', { parent, position: [1, 0, 0] });
  parent.follow(body, { interpolate: false });
  const views = await s.engine.prepareViews(s.scene, [{ camera: s.camera }]);
  s.engine.frameViews(s.scene, views, 16, () => body.position.set(6, 2, 1));
  assert.deepEqual(slotPose(s.scene, parent).slice(0, 3), [6, 2, 1]);
  assert.deepEqual(slotPose(s.scene, child).slice(0, 3), [7, 2, 1]);
});

test('refused additions leave room for a full block', async (t) => {
  const s = await objectScene({ dynamicCapacity: 2, maxInstances: 2, instanceFields: { glow: 'f32' } });
  t.after(s.close);
  const scene = s.scene;
  throwsEngine(() => scene.add('tri', { tint: 'gold' }), /not a colour/);
  throwsEngine(() => scene.add('tri', { params: { missing: 1 } }), /missing/);
  throwsEngine(() => scene.add('tri', { morphWeights: [1] }), /morph/);
  throwsEngine(() => addMany(scene, 'tri', 3), /maxInstances/);
  assert.equal(scene.instancesAlive, 0);
  assert.equal(addMany(scene, 'tri', 2).count, 2);
});

test('events: on a scaled or a turned canvas x and y are its own CSS pixels and the object under the pointer is hit', async (t) => {
  const s = await objectScene(); t.after(s.close);
  // To the right of the middle, so a place taken in client pixels misses it or names it by the wrong numbers.
  const box = s.scene.add('box', { position: [3, 0, 0] });
  let last: InstancePointerEvent | null = null;
  box.on('pointerdown', (e) => { last = e; });
  await s.listening();
  s.frame();
  const m = s.camera.viewProj, w = m[3] * 3 + m[15];
  const x = (((m[0] * 3 + m[12]) / w + 1) / 2) * 64, y = 24;
  assert.ok(x > 40 && x < 64, `${x}`);
  const views = await s.engine.prepareViews(s.scene, [{ camera: s.camera }]);
  const pages: [string, number, number, (x: number, y: number) => [number, number]][] = [
    ['half size', 32, 24, (px, py) => [px / 2, py / 2]],
    // A quarter turn, as a game held sideways on a phone is shown.
    ['turned', 48, 64, (px, py) => [48 - py, px]],
  ];
  for (const list of [false, true]) {
    if (list) s.engine.frameViews(s.scene, views, 32);
    for (const [name, width, height, client] of pages) {
      s.show(width, height, client);
      last = null;
      s.press('pointerdown', x, y);
      s.press('pointerup', x, y);
      const e = last as unknown as InstancePointerEvent | null;
      assert.ok(e !== null && e.object === box, `${name}, view list ${list}`);
      assert.deepEqual([e.x, e.y], [x, y], name);
    }
  }
  views.release();
});
