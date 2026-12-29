// A procedural layer that was off starts from the pose it finds: a look-at eases from the animated head, not from the
// direction it had, and a spring chain does not swing in from where it was left.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createAnimWorld, type AnimInstance, type AnimWorld } from '../../src/anim/world.ts';
import type { LookAt } from '../../src/anim/look-at.ts';
import { humanoid40, skeletonData } from './fixtures.ts';

const DEG = Math.PI / 180;
const spec = humanoid40();
for (let i = 0; i < 3; i++) {
  spec.names.push(`Hair${i}`);
  spec.parents.push(spec.names.indexOf(i === 0 ? 'Head' : `Hair${i - 1}`));
  spec.offsets.push(i === 0 ? [0, 0.1, -0.1] : [0, -0.12, 0]);
}
const skel = createSkeleton(skeletonData(spec));

const run = (world: AnimWorld, frames: number): void => { for (let i = 0; i < frames; i++) world.update(1 / 60); };

/** Yaw of the head's +Z axis; rest rotations are identity, so it is the model matrix's third column. */
function headYaw(inst: AnimInstance): number {
  const o = skel.index.get('Head')! * 12;
  return Math.atan2(inst.model[o + 2], inst.model[o + 10]);
}

const ways: [string, (w: AnimWorld, a: AnimInstance, l: LookAt, on: boolean) => void][] = [
  ['enabled', (_w, _a, l, on) => { l.enabled = on; }],
  ['weight 0', (_w, _a, l, on) => { l.weight = on ? 1 : 0; }],
  ['a hidden instance', (w, a, _l, on) => { w.setVisible(a, on); }],
];

for (const [name, set] of ways) {
  test(`a look-at that was off through ${name} eases from the animated pose`, () => {
    const world = createAnimWorld({ timings: false }), inst = world.add(skel, {});
    const look = world.addLookAt(inst, { chain: [{ joint: 'Neck' }, { joint: 'Head' }] });
    look.target.set([2, 1.6, 1]);
    run(world, 120);
    assert.ok(headYaw(inst) > 50 * DEG, 'looks left');
    set(world, inst, look, false);
    look.target.set([-2, 1.6, 1]);
    run(world, 30);
    set(world, inst, look, true);
    run(world, 1);
    // From straight ahead, one step of 1 - exp(-8/60) towards about -64 degrees is about -7 degrees.
    assert.ok(headYaw(inst) < -4 * DEG && headYaw(inst) > -10 * DEG, `${headYaw(inst) / DEG}`);
    run(world, 120);
    assert.ok(headYaw(inst) < -50 * DEG, 'arrives on the right');
  });
}

test('a look-at added off eases from the pose it finds when it first comes on', () => {
  const world = createAnimWorld({ timings: false }), inst = world.add(skel, {});
  const look = world.addLookAt(inst, { chain: [{ joint: 'Neck' }, { joint: 'Head' }] });
  look.enabled = false;
  look.target.set([-2, 1.6, 1]);
  run(world, 30);
  look.enabled = true;
  run(world, 1);
  assert.ok(headYaw(inst) < -4 * DEG && headYaw(inst) > -10 * DEG, `${headYaw(inst) / DEG}`);
});

test('a spring chain that was off while its character moved starts on the animated pose', () => {
  const world = createAnimWorld({ timings: false }), inst = world.add(skel, {});
  const chain = world.addSpringChain(inst, { joints: ['Hair0', 'Hair1', 'Hair2'], stiffness: 60, damping: 4 });
  /** The first hair segment against straight down, in model space. */
  const lean = (): number => {
    const a = skel.index.get('Hair0')! * 12, b = skel.index.get('Hair1')! * 12, m = inst.model;
    const x = m[b + 3] - m[a + 3], y = m[b + 7] - m[a + 7], z = m[b + 11] - m[a + 11];
    return Math.acos(-y / Math.hypot(x, y, z));
  };
  run(world, 240);
  chain.enabled = false;
  for (let i = 0; i < 60; i++) { world.setWorldTransform(inst, i / 3, 0, 0, 0, 0, 0, 1, 1); world.update(1 / 60); }
  chain.enabled = true;
  for (let i = 0; i < 10; i++) {
    world.update(1 / 60);
    assert.ok(lean() < 1 * DEG, `frame ${i}: ${lean() / DEG}`);
  }
});
