import { World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';
import { physicsScenes2D, type WorkScene2D } from './workload-scenes.ts';

type Advance = (frame: number) => void;
interface Fixture { world: World2D; advance: Advance }
export interface PhysicsSample2D {
  scene: string;
  medianMs: number;
  p95Ms: number;
  maxSweepChecks: number;
  maxPairs: number;
  maxContacts: number;
  dropped: number;
  ccdHits: number;
}

function build(scene: WorkScene2D): Fixture {
  const count = scene.bodies.length;
  const world = new World2D({ gravity: [0, scene.gravity], maxBodies: count, maxColliders: count, maxContacts: count * 8, sleepDelay: 0 });
  const handles = scene.bodies.map(def => {
    const body = world.createBody({ type: def.type, position: [def.x, def.y], angle: def.angle, ccd: def.ccd });
    const shape = def.shape.kind === 'box' ? boxShape2D(def.shape.width, def.shape.height) : circleShape2D(def.shape.radius);
    world.createCollider(body, { shape, sensor: def.sensor });
    return body;
  });
  const input = {
    move(index: number, x: number, y: number) { world.setPose(handles[index], x, y, 0); },
    velocity(index: number, x: number, y: number) { world.setVelocity(handles[index], x, y); },
  };
  return {
    world,
    advance(tick) {
      scene.input?.(tick, input);
      world.stepFixed();
    },
  };
}

export function measurePhysics2D(): PhysicsSample2D[] {
  const warm = 180, samples = 48, batch = 8;
  return physicsScenes2D().map(scene => {
    const { world, advance } = build(scene), trace = new Float64Array(samples);
    for (let i = 0; i < warm; i++) advance(i);
    let maxSweepChecks = 0, maxPairs = 0, maxContacts = 0, dropped = 0, ccdHits = 0;
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      for (let j = 0; j < batch; j++) {
        advance(warm + i * batch + j);
        const stats = world.stats;
        maxSweepChecks = Math.max(maxSweepChecks, stats.broadPhaseChecks);
        maxPairs = Math.max(maxPairs, stats.candidatePairs); maxContacts = Math.max(maxContacts, stats.contacts);
        dropped += stats.droppedContacts + world.events.dropped;
        ccdHits += stats.ccdHits;
      }
      trace[i] = (performance.now() - start) / batch;
    }
    trace.sort();
    return { scene: scene.name, medianMs: trace[Math.ceil(samples * 0.5) - 1], p95Ms: trace[Math.ceil(samples * 0.95) - 1],
      maxSweepChecks, maxPairs, maxContacts, dropped, ccdHits };
  });
}
