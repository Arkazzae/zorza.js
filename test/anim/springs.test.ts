import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton, type Skeleton } from '../../src/anim/skeleton.ts';
import { createAnimWorld, type AnimInstance, type AnimWorld } from '../../src/anim/world.ts';
import type { SpringChain, SpringChainDesc } from '../../src/anim/springs.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { angle, testSink } from './fixtures.ts';

/** An anchor joint and a five-joint chain hanging along −Y (dir = 'down') or sticking out along +X. */
function chainSkeleton(dir: 'down' | 'side'): Skeleton {
  const off = dir === 'down' ? [0, -0.1, 0] : [0.1, 0, 0];
  return createSkeleton({
    names: ['anchor', 'c0', 'c1', 'c2', 'c3', 'c4'], parents: [-1, 0, 1, 2, 3, 4],
    restTranslation: [0, 0, 0, ...off, ...off, ...off, ...off, ...off],
    restRotation: Array.from({ length: 24 }, (_, i) => (i % 4 === 3 ? 1 : 0)),
    restScale: new Array(18).fill(1),
  });
}

function rig(skel: Skeleton, desc: Partial<SpringChainDesc> = {}): { world: AnimWorld; inst: AnimInstance; sc: SpringChain } {
  const world = createAnimWorld();
  const inst = world.add(skel, { sink: testSink(16) });
  const sc = world.addSpringChain(inst, { joints: ['c0', 'c1', 'c2', 'c3', 'c4'], ...desc });
  return { world, inst, sc };
}

function checkLengths(sc: SpringChain, inst: AnimInstance): void {
  const w = inst.world;
  let hx = 0, hy = 0, hz = 0;
  // Head of the first segment: c0's world position (anchor at the instance origin, c0 offset 0.1).
  const m = inst.model;
  hx = m[1 * 12 + 3] * w[3] + w[0]; hy = m[1 * 12 + 7] * w[3] + w[1]; hz = m[1 * 12 + 11] * w[3] + w[2];
  for (let i = 0; i < sc.count; i++) {
    const x = sc.pos[i * 3], y = sc.pos[i * 3 + 1], z = sc.pos[i * 3 + 2];
    assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), 'finite');
    if (i > 0) assert.ok(Math.abs(Math.hypot(x - hx, y - hy, z - hz) - sc.length[i]) < 1e-6, `segment ${i} length`);
    hx = x; hy = y; hz = z;
  }
}

test('without gravity or motion the chain keeps the animated shape', () => {
  const skel = chainSkeleton('side');
  const { world, inst } = rig(skel, { gravity: [0, 0, 0] });
  for (let f = 0; f < 300; f++) world.update(1 / 60);
  for (let j = 1; j < 6; j++) assert.ok(angle(inst.pose.r, j * 4, [0, 0, 0, 1], 0) < 1e-5, `joint ${j} moved`);
});

test('long runs at variable frame rates stay finite, keep segment lengths and settle', () => {
  const skel = chainSkeleton('side');
  const { world, inst, sc } = rig(skel, { stiffness: 40, damping: 3 });
  const rng = createRng(2);
  let t = 0;
  for (let f = 0; f < 6000; f++) {
    const dt = 1 / 144 + rng() * (1 / 25 - 1 / 144);
    t += dt;
    // Anchor whipped around for 50 s, then held still.
    const k = t < 50 ? 1 : 0;
    world.setWorldTransform(inst, k * 0.4 * Math.cos(3 * t), k * 0.2 * Math.sin(7 * t), k * 0.4 * Math.sin(3 * t), 0, Math.sin(k * t), 0, Math.cos(k * t), 1);
    world.update(dt);
    if (f % 50 === 0) checkLengths(sc, inst);
  }
  assert.ok(t > 60, `${t}`);
  // Settled: velocity (pos − prev per substep) is tiny.
  let v = 0;
  for (let i = 0; i < sc.pos.length; i++) v = Math.max(v, Math.abs(sc.pos[i] - sc.prev[i]));
  assert.ok(v < 1e-5, `still moving ${v}`);
  // Under gravity the horizontal chain droops below the anchor height.
  assert.ok(sc.pos[sc.count * 3 - 2] < -0.02, `tip y ${sc.pos[sc.count * 3 - 2]}`);
});

test('the same motion gives the same result at 30, 60, 144 Hz and at a random frame rate', () => {
  const skel = chainSkeleton('down');
  const finals: number[][] = [];
  for (const mode of [30, 60, 144, 0]) {
    const { world, inst, sc } = rig(skel, { stiffness: 30, damping: 2 });
    const rng = createRng(9);
    let t = 0;
    const end = 3;
    // Every run starts from the same state at t = 0 (the first update only places the particles).
    world.setWorldTransform(inst, 0.3, 0, 0, 0, 0, 0, 1, 1);
    world.update(0);
    while (t < end - 1e-9) {
      const dt = Math.min(end - t, mode > 0 ? 1 / mode : 1 / 144 + rng() * (1 / 30 - 1 / 144));
      t += dt;
      world.setWorldTransform(inst, 0.3 * Math.cos(2.5 * t), 0, 0.3 * Math.sin(2.5 * t), 0, 0, 0, 1, 1);
      world.update(dt);
    }
    finals.push(Array.from(sc.pos));
  }
  for (let k = 1; k < finals.length; k++) {
    let d = 0;
    for (let i = 0; i < finals[0].length; i += 3) d = Math.max(d, Math.hypot(finals[k][i] - finals[0][i], finals[k][i + 1] - finals[0][i + 1], finals[k][i + 2] - finals[0][i + 2]));
    assert.ok(d < 0.01, `run ${k}: tip differs by ${d} m from the 30 Hz run`);
  }
});

test('sphere and capsule colliders keep particles outside', () => {
  const skel = chainSkeleton('down');
  for (const collider of [
    { joint: 'anchor', offset: [0.02, -0.25, 0], radius: 0.08 },
    { joint: 'anchor', offset: [-0.2, -0.3, 0.01], end: [0.2, -0.3, 0.01], radius: 0.05 },
  ]) {
    const { world, inst, sc } = rig(skel, { radius: 0.01, colliders: [collider], stiffness: 20 });
    for (let f = 0; f < 600; f++) { world.setWorldTransform(inst, 0.05 * Math.sin(f / 20), 0, 0, 0, 0, 0, 1, 1); world.update(1 / 60); }
    const w = inst.world, a = collider.offset, b = collider.end ?? collider.offset;
    for (let i = 0; i < sc.count; i++) {
      const p = [sc.pos[i * 3] - w[0], sc.pos[i * 3 + 1] - w[1], sc.pos[i * 3 + 2] - w[2]];
      const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ll = e[0] ** 2 + e[1] ** 2 + e[2] ** 2;
      const t = ll > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * e[0] + (p[1] - a[1]) * e[1] + (p[2] - a[2]) * e[2]) / ll)) : 0;
      const d = Math.hypot(p[0] - a[0] - e[0] * t, p[1] - a[1] - e[1] * t, p[2] - a[2] - e[2] * t);
      // The segment length is restored after the push, so allow a little sink.
      assert.ok(d >= collider.radius + 0.01 - 0.01, `particle ${i} inside: ${d}`);
    }
    checkLengths(sc, inst);
  }
});

test('world-space spring lengths and contacts follow instance scale', () => {
  const skel = chainSkeleton('side');
  for (const scale of [3, 0.5]) {
    const { world, inst, sc } = rig(skel, { gravity: [0, 0, 0] });
    world.setWorldTransform(inst, 1, 2, 3, 0, 0, 0, 1, scale);
    for (let frame = 0; frame < 3; frame++) {
      world.update(1 / 60);
      for (let i = 0; i < sc.count; i++) {
        assert.ok(angle(inst.pose.r, (i + 1) * 4, [0, 0, 0, 1], 0) < 1e-5, 'rest rotation');
        assert.ok(Math.abs(sc.pos[3 * i] - (1 + scale * 0.1 * (i + 2))) < 1e-6, 'tail position');
      }
    }
  }
  for (const end of [undefined, [0.2, 0.03, 0.05]]) {
    const positions = [1, 3, 0.5].map(scale => {
      const { world, inst, sc } = rig(skel, {
        gravity: [0, 0, 0], radius: 0.02,
        colliders: [{ joint: 'anchor', offset: [0.2, 0.03, end ? -0.05 : 0], end, radius: 0.03 }],
      });
      world.setWorldTransform(inst, 0, 0, 0, 0, 0, 0, 1, scale);
      world.update(1 / 120);
      world.update(1 / 120);
      return sc.pos[1] / scale;
    });
    assert.ok(positions[0] < -0.01);
    for (const y of positions) assert.ok(Math.abs(y - positions[0]) < 1e-6);
  }
});

test('resizing a resting chain keeps both particle histories aligned before and after a substep', () => {
  for (const dt of [1 / 240, 1 / 60]) {
    const { world, inst, sc } = rig(chainSkeleton('side'), { gravity: [0, 0, 0] });
    for (let frame = 0; frame < 5; frame++) world.update(1 / 60);
    for (const scale of [3, 0.5, 1]) {
      world.setWorldTransform(inst, 0, 0, 0, 0, 0, 0, 1, scale);
      world.update(dt);
      for (let i = 0; i < sc.count; i++) {
        const tail = scale * 0.1 * (i + 2);
        assert.ok(angle(inst.pose.r, (i + 1) * 4, [0, 0, 0, 1], 0) < 1e-5, 'joint ' + i + ' flipped');
        assert.ok(Math.abs(sc.pos[3 * i] - tail) < 1e-6);
        assert.ok(Math.abs(sc.prev[3 * i] - tail) < 1e-6);
      }
    }
  }
});

test('resizing preserves spring motion around the previous instance origin', () => {
  const { world, inst, sc } = rig(chainSkeleton('side'));
  world.setWorldTransform(inst, 2, 1, 0, 0, 0, 0, 1, 1);
  for (let frame = 0; frame < 5; frame++) world.update(1 / 60);
  const y = sc.pos[1], prev = sc.prev[1];
  assert.ok(y !== prev);
  world.setWorldTransform(inst, 2, 1.5, 0, 0, 0, 0, 1, 3);
  world.update(1 / 240);
  assert.ok(Math.abs(sc.pos[1] - (1 + 3 * (y - 1))) < 1e-8);
  assert.ok(Math.abs(sc.prev[1] - (1 + 3 * (prev - 1))) < 1e-8);
});
