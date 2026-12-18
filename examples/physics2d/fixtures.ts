import { World2D, boxShape2D, circleShape2D, convexShape2D } from '../../src/physics2d/index.ts';

const replayConfig = { maxBodies: 20, maxColliders: 24, maxContacts: 64, maxEvents: 64 };

function mix(hash: number, value: number): number {
  return Math.imul(hash ^ value, 0x01000193) >>> 0;
}

function sample(world: World2D, hash: number): number {
  const events = world.events;
  hash = mix(hash, world.hash());
  hash = mix(hash, events.count);
  for (let i = 0; i < events.count; i++) {
    hash = mix(hash, events.type[i]);
    hash = mix(hash, events.colliderA[i]);
    hash = mix(hash, events.colliderB[i]);
  }
  return hash;
}

/** Replays 900 ticks in both runtimes and resumes the same sequence from two saved states. */
export function replayPhysics2D(): { digest: number; resumed: number; eventCount: number; ccdHits: number } {
  const world = new World2D(replayConfig), restored = new World2D(replayConfig);
  world.createBody({ type: 'static', x: 1, y: -0.5, shape: boxShape2D(16, 1) });
  world.createBody({ type: 'static', x: 4, y: 2, rotation: 0.13, shape: boxShape2D(0.01, 4) });
  world.createBody({ type: 'static', y: 1.1, shape: boxShape2D(0.25, 2), sensor: true });
  const crate = boxShape2D(0.5, 0.5), triangle = convexShape2D([-0.25, -0.25, 0.25, -0.25, 0.04, 0.35]);
  for (let i = 0; i < 10; i++) {
    world.createBody({ x: 0.42 * (i % 3 - 1), y: 0.8 + (i / 3) * 1.2, rotation: 0.02 * i, shape: i % 4 === 3 ? triangle : crate });
  }
  const ball = world.createBody({ x: -3, y: 1.1, ccd: true, shape: circleShape2D(0.06), restitution: 0.35 }).id;
  const platform = world.createBody({ type: 'kinematic', x: 2, y: 0.3, shape: boxShape2D(1.2, 0.2) }).id;

  // The restored world has the same bodies under the same ids, each with its own object.
  function command(target: World2D, i: number): void {
    if (i % 181 === 0) {
      const b = target.body(ball)!;
      b.setPose(2.8, 1.1 + (i % 7) * 0.09, 0);
      b.velocity.set(100, -0.6);
      b.angularVelocity = 0;
    }
    if (i % 60 === 0) target.body(platform)!.velocity.set(i % 120 === 0 ? 0.7 : -0.7, 0);
    target.stepFixed();
  }

  const snapshot = new Uint8Array(world.snapshotBytes);
  let digest = 0x811c9dc5, resumed = 0, eventCount = 0, ccdHits = 0;
  for (let i = 0; i < 900; i++) {
    if (i === 300 || i === 600) {
      restored.restore(world.snapshot(snapshot));
      resumed = digest;
    }
    command(world, i);
    digest = sample(world, digest);
    eventCount += world.events.count;
    ccdHits += world.stats.ccdHits;
    if (i >= 300) {
      command(restored, i);
      resumed = sample(restored, resumed);
      if (resumed !== digest) throw new Error(`2D replay diverged at tick ${i + 1}`);
    }
  }
  return { digest, resumed, eventCount, ccdHits };
}
