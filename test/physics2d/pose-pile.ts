import { World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';

export function pile(count: number): { world: World2D; bodies: Uint32Array } {
  const world = new World2D({ maxBodies: count + 1, maxColliders: count + 1, maxContacts: count * 6, sleepDelay: 0 });
  world.createBody({ type: 'static', y: -0.5, shape: boxShape2D(200, 1) });
  const bodies = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    // Off-centre colliders give each body a centre of mass away from its origin, so the pose is not the stored centre.
    const body = world.createBody({ x: (i % 40) * 1.1 - 22, y: 0.6 + Math.floor(i / 40) * 1.05, rotation: i * 0.37 });
    body.addCollider({ shape: i % 3 ? boxShape2D(0.8, 0.5) : circleShape2D(0.4), x: 0.13 * (i % 5), y: -0.07 * (i % 4) });
    bodies[i] = body.id;
  }
  for (let i = 0; i < 30; i++) world.stepFixed();
  return { world, bodies };
}
