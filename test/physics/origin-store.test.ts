// The body store keeps each body's origin (bodies.origin) so that a position read is one load. It must equal what
// the world computes from the centre of mass and the rotation, bit for bit, after anything that moves a body or its
// centre of mass: random operations here, each followed by a check of every live body, and a listener that checks
// while the world dispatches contacts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, S, rng } from './helpers.ts';
import type { Body } from '../../src/physics/world.ts';

const out = new Float64Array(3);
function check(w: World, bodies: Body[], what: string): void {
  for (const b of bodies) {
    if (!b.alive) continue;
    w.originInto(b.slot, out);
    const p = b.position;
    assert.ok(Object.is(p.x, out[0]) && Object.is(p.y, out[1]) && Object.is(p.z, out[2]),
      `${what}: body ${b.id} reads (${p.x}, ${p.y}, ${p.z}), its origin is (${out[0]}, ${out[1]}, ${out[2]})`);
  }
}

const offCentre = (): S.Shape => S.compound([{ shape: S.sphereShape(0.3), position: [0.5, 0.1, 0] }, { shape: S.boxShape(0.2, 0.2, 0.2), position: [-0.2, 0, 0.1] }]);

test('a body\'s position is its origin, bit for bit, after random operations', () => {
  const r = rng(7);
  const w = new World({ maxBodies: 64 });
  w.createBody({ type: 'static', shape: S.boxShape(40, 1, 40), position: [0, -0.5, 0] });
  const bodies: Body[] = [];
  let heard = 0;
  const listen = (b: Body): void => b.on('contact', () => { heard++; check(w, bodies, 'in a listener'); });
  const make = (): void => {
    const shape = r() < 0.5 ? offCentre() : r() < 0.5 ? S.capsuleShape(0.2, 0.6) : S.boxShape(0.3, 0.2, 0.4);
    const b = w.createBody({ shape, position: [8 * r() - 4, 0.5 + 3 * r(), 8 * r() - 4], rotation: [r() - 0.5, r() - 0.5, r() - 0.5], type: r() < 0.15 ? 'kinematic' : 'dynamic', velocity: [r() - 0.5, 0, r() - 0.5] });
    if (r() < 0.5) listen(b);
    bodies.push(b);
  };
  for (let i = 0; i < 12; i++) make();
  bodies.push(w.createBody({ type: 'kinematic', position: [1, 2, 3] }));
  check(w, bodies, 'after createBody');
  let snap: Uint8Array | null = null;
  const ops: [string, () => void][] = [
    ['createBody', make],
    ['addCollider', () => { const b = bodies[Math.floor(r() * bodies.length)]; if (b.alive) b.addCollider({ shape: S.sphereShape(0.15), position: [r() - 0.5, r() - 0.5, r() - 0.5] }); }],
    ['removeCollider', () => {
      const b = bodies[Math.floor(r() * bodies.length)];
      if (b.alive) { const id = b.addCollider({ shape: S.sphereShape(0.1), position: [0.4, 0, 0] }); w.step(1 / 60); check(w, bodies, 'between'); b.removeCollider(id); }
    }],
    ['position.set', () => { const b = bodies[Math.floor(r() * bodies.length)]; b.position.set(6 * r() - 3, 1 + 2 * r(), 6 * r() - 3); }],
    ['position.y', () => { const b = bodies[Math.floor(r() * bodies.length)]; b.position.y = 1 + 2 * r(); }],
    ['quaternion.set', () => { const b = bodies[Math.floor(r() * bodies.length)]; const x = r() - 0.5, y = r() - 0.5, z = r() - 0.5, l = Math.hypot(x, y, z, 1); b.quaternion.set(x / l, y / l, z / l, 1 / l); }],
    ['rotation.set', () => { const b = bodies[Math.floor(r() * bodies.length)]; b.rotation.set(r(), r(), r()); }],
    ['step', () => { for (let k = 0; k < 1 + Math.floor(r() * 20); k++) w.step(1 / 60); }],
    ['sleep', () => { const b = bodies[Math.floor(r() * bodies.length)]; b.awake = false; }],
    ['wake', () => { const b = bodies[Math.floor(r() * bodies.length)]; b.awake = true; }],
    ['snapshot', () => { snap = w.snapshot(); }],
    ['restore', () => { if (snap !== null) w.restore(snap); }],
    ['moveKinematic', () => { for (const b of bodies) if (b.alive && b.type === 'kinematic') b.moveKinematic([r(), 1 + r(), r()], null, 1 / 60); }],
    ['remove', () => { const b = bodies[Math.floor(r() * bodies.length)]; b.remove(); }],
  ];
  for (let i = 0; i < 400; i++) {
    const [name, op] = ops[Math.floor(r() * ops.length)];
    op();
    check(w, bodies, `after ${name} (operation ${i})`);
  }
  assert.ok(heard > 0, 'a listener ran');
});

test('a resting body off its centre of mass, put to sleep by the world, reads its final origin', () => {
  const w = new World();
  w.createBody({ type: 'static', shape: S.boxShape(20, 1, 20), position: [0, -0.5, 0] });
  const b = w.createBody({ shape: offCentre(), position: [0, 1, 0], rotation: [0.3, 0.2, 0.1] });
  let steps = 0;
  while (b.awake && steps < 2000) { w.step(1 / 60); steps++; }
  assert.ok(!b.awake, 'the body fell asleep');
  check(w, [b], 'asleep');
});
