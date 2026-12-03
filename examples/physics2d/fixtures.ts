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
  const floor = world.createBody({ type: 'static', position: [1, -0.5] });
  world.createCollider(floor, { shape: boxShape2D(16, 1) });
  const stop = world.createBody({ type: 'static', position: [4, 2], angle: 0.13 });
  world.createCollider(stop, { shape: boxShape2D(0.01, 4) });
  world.createCollider(world.createBody({ type: 'static', position: [0, 1.1] }), { shape: boxShape2D(0.25, 2), sensor: true });
  const crate = boxShape2D(0.5, 0.5), triangle = convexShape2D([-0.25, -0.25, 0.25, -0.25, 0.04, 0.35]);
  for (let i = 0; i < 10; i++) {
    const body = world.createBody({ position: [0.42 * (i % 3 - 1), 0.8 + (i / 3) * 1.2], angle: 0.02 * i });
    world.createCollider(body, { shape: i % 4 === 3 ? triangle : crate });
  }
  const ball = world.createBody({ position: [-3, 1.1], ccd: true });
  world.createCollider(ball, { shape: circleShape2D(0.06), restitution: 0.35 });
  const platform = world.createBody({ type: 'kinematic', position: [2, 0.3] });
  world.createCollider(platform, { shape: boxShape2D(1.2, 0.2) });

  function command(target: World2D, i: number): void {
    if (i % 181 === 0) {
      target.setPose(ball, 2.8, 1.1 + (i % 7) * 0.09, 0);
      target.setVelocity(ball, 100, -0.6);
    }
    if (i % 60 === 0) target.setVelocity(platform, i % 120 === 0 ? 0.7 : -0.7, 0);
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
