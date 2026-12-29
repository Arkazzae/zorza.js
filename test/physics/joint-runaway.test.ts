// Joints that the solver cannot hold (a light body on long levers) may throw their bodies about, but the state must
// stay finite: a carried impulse far past the world's speed limits is dropped instead of growing from step to step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { boxShape, capsuleShape, convexHull, createJoint, cylinderShape, halfSpace, sphereShape, World, type Body, type JointType } from '../../src/physics/index.ts';
import { rng } from './helpers.ts';

/** Steps the world and fails at the first number of a body or a joint that is not finite. */
function stepsFinite(world: World, bodies: readonly Body[], steps: number, what: string): void {
  for (let s = 0; s < steps; s++) {
    world.step(1 / 60);
    for (const [i, b] of bodies.entries()) {
      if (!b.alive) continue;
      const { position: p, quaternion: q, velocity: v, angularVelocity: w } = b;
      for (const x of [p.x, p.y, p.z, q.x, q.y, q.z, q.w, v.x, v.y, v.z, w.x, w.y, w.z]) assert.ok(Number.isFinite(x), `${what}: body ${i} at step ${s}`);
    }
    for (const x of world.joints!.impulse) assert.ok(Number.isFinite(x), `${what}: a joint impulse at step ${s}`);
    for (const x of world.joints!.force) assert.ok(Number.isFinite(x), `${what}: a joint force at step ${s}`);
  }
}

for (const arm of [0.5, 1, 2, 4]) {
  test(`a light body held by two hard joints ${arm} m away stays finite`, () => {
    const world = new World({ gravity: [0, 0, 0] });
    const make = (x: number, h: number): Body => world.createBody({ position: [x, 0, 0], shape: boxShape(h, h, h) });
    const a = make(0, 0.5), mid = make(3, 0.1), c = make(6, 0.5);
    createJoint(world, { type: 'fixed', bodyA: a, bodyB: mid, anchor: [3 - arm, arm, 0], axis: [0.5, 1, 0.3], collideConnected: true });
    createJoint(world, { type: 'slider', bodyA: mid, bodyB: c, anchor: [3 + arm, arm, 0], axis: [-0.5, 1, 0.3], collideConnected: true });
    a.angularVelocity.set(3, 0.9, 0);
    c.angularVelocity.set(0, -3, 1.5);
    c.velocity.set(0, 0, 3);
    stepsFinite(world, [a, mid, c], 1000, `arm ${arm}`);
  });
}

type ShapeData = [string, ...unknown[]];
interface SceneData {
  options: ConstructorParameters<typeof World>[0];
  bodies: (NonNullable<Parameters<World['createBody']>[0]> & { velocity?: number[] })[];
  colliders: { shape: ShapeData }[][];
  joints: { a: number; b: number; def: { type: JointType; anchor: number[]; axis: number[] } }[];
  state?: { p: number[]; q: number[]; v: number[] }[];
  impulse?: number[][];
}

function shapeOf(d: ShapeData): ReturnType<typeof boxShape> {
  const [kind, x, y, z] = d as [string, number, number, number];
  switch (kind) {
    case 'sphere': return sphereShape(x);
    case 'capsule': return capsuleShape(x, y);
    case 'cylinder': return cylinderShape(x, y);
    case 'hull': return convexHull(new Float64Array((d[1] as number[][]).flat()));
    case 'plane': return halfSpace(0, 1, 0, 0);
    default: return boxShape(x, y, z);
  }
}

/** A scene that a random run of bodies, joints and removals ran into, as data. */
function load(scene: SceneData): { world: World; bodies: Body[] } {
  const world = new World(scene.options);
  const bodies = scene.bodies.map((def, i) => {
    const body = world.createBody(def);
    for (const c of scene.colliders[i]) body.addCollider({ ...c, shape: shapeOf(c.shape) });
    if (def.velocity) body.velocity.set(def.velocity[0], def.velocity[1], def.velocity[2]);
    return body;
  });
  for (const j of scene.joints) createJoint(world, { ...j.def, bodyA: bodies[j.a], bodyB: bodies[j.b] });
  for (const [i, s] of (scene.state ?? []).entries()) {
    const b = bodies[i];
    b.position.set(s.p[0], s.p[1], s.p[2]);
    b.quaternion.set(s.q[0], s.q[1], s.q[2], s.q[3]);
    b.velocity.set(s.v[0], s.v[1], s.v[2]);
    b.angularVelocity.set(s.v[3], s.v[4], s.v[5]);
  }
  for (const [j, values] of (scene.impulse ?? []).entries()) world.joints!.impulse.set(values, j * values.length);
  return { world, bodies };
}

const scenes = JSON.parse(readFileSync(new URL('./joint-runaway-scenes.json', import.meta.url), 'utf8')) as { [name: string]: SceneData };

for (const [name, scene] of Object.entries(scenes)) {
  test(`${name} stays finite`, () => {
    const { world, bodies } = load(scene);
    stepsFinite(world, bodies, name.startsWith('seed 8') ? 3000 : 1000, name);
  });
}

// Chains of four boxes with the anchors anywhere near them, spinning. Seeds 1 to 10, and five that a search of
// such chains found to reach a state that is not finite.
test('random chains of hard joints with long levers stay finite', () => {
  const types: JointType[] = ['ball', 'hinge', 'slider', 'fixed', 'distance', 'cone'];
  for (const seed of [...Array.from({ length: 10 }, (_, i) => i + 1), 52, 376, 1114, 1587, 1671]) {
    const random = rng(seed);
    const between = (lo: number, hi: number): number => lo + (hi - lo) * random();
    const world = new World({ gravity: [0, 0, 0] });
    const bodies: Body[] = [];
    for (let i = 0; i < 4; i++) {
      const h = between(0.05, 0.6);
      const body = world.createBody({ position: [3 * i, 0, 0], shape: boxShape(h, h, h) });
      body.angularVelocity.set(between(-3, 3), between(-3, 3), between(-3, 3));
      bodies.push(body);
      if (i === 0) continue;
      const anchor = [3 * i - 1.5 + between(-4, 4), between(-4, 4), between(-1, 1)];
      createJoint(world, { type: types[Math.floor(random() * types.length)], bodyA: bodies[i - 1], bodyB: body, anchor, axis: [between(-1, 1), 1, between(-1, 1)], collideConnected: true });
    }
    stepsFinite(world, bodies, 800, `chain ${seed}`);
  }
});
