// Zorza.js's own rigid-body module (src/physics) through its public entry
// point, src/physics/index.ts. Settings: substeps, iterations (WorldOptions);
// defaults are the module's own. Native cylinder; continuous collision per
// body (BodyDef.ccd); ball joints (createJoint type 'ball'); ray casts =
// world.rayCast into a reused RayHit; bodies with a spawn step are created
// when the runner adds them (spawn()). `ids` maps a scene body index to its
// body handle (slot and generation, ARCHITECTURE §15); 0, never a live
// handle, until the body is created.

import * as P from '../../../src/physics/index.ts';
import type { PhysicsAdapter, Settings, StepDiagnostics } from '../runner.ts';
import type { PBody, PScene, PShape } from '../scenes.ts';
import { trackPairMotion } from '../pair-motion.ts';

export function createAdapter(): PhysicsAdapter {
  let world: P.World | null = null;
  let character: P.CharacterController | undefined;
  let current: PScene | null = null;
  let ids: number[] = [];
  const hit = new P.RayHit();
  const p = [0, 0, 0], q = [0, 0, 0, 1];
  const shapes = new Map<string, P.Shape>();
  const sweepOptions = [
    'substeps', 'iterations', 'contactSlop', 'blockSweeps', 'maxRelaxIterations', 'relaxBudget',
    'collisionSubsteps', 'jointPasses', 'jointSubstepProjection', 'timeToSleep', 'sleepThreshold',
  ] as const;
  const shapeOf = (s: PShape): P.Shape => {
    const key = JSON.stringify(s);
    let sh = shapes.get(key);
    if (!sh) {
      switch (s.kind) {
        case 'box': sh = P.boxShape(2 * s.hx, 2 * s.hy, 2 * s.hz); break;
        case 'sphere': sh = P.sphereShape(s.r); break;
        case 'cylinder': sh = P.cylinderShape(s.r, 2 * s.hh); break;
        case 'capsule': sh = P.capsuleShape(s.r, 2 * s.hh); break;
        case 'hull': sh = P.convexHull(s.points); break;
        case 'heightfield': sh = P.heightfield(s.cols, s.rows, s.heights, s.cell, s.cell); break;
        case 'mesh': sh = P.triangleMesh(s.vertices, s.indices); break;
        case 'compound': sh = P.compound(s.children.map(c => ({ shape: shapeOf(c.shape), position: c.p, quaternion: c.q }))); break;
      }
      shapes.set(key, sh);
    }
    return sh;
  };
  const make = (b: PBody): number => world!._createBody({
    type: b.dynamic ? 'dynamic' : 'static', shape: shapeOf(b.shape), position: b.p, quaternion: b.q,
    mass: b.dynamic ? b.mass : undefined, friction: current!.friction, restitution: current!.restitution,
    velocity: b.v, ccd: b.ccd,
  });
  return {
    id: 'engine', version: 'working tree',
    supports: { rays: true, ccd: true, joints: true, cylinder: 'native cylinder' },
    async init() {},
    build(scene: PScene, settings: Settings) {
      const opts: P.WorldOptions = { gravity: [0, -9.81, 0], timestep: 1 / 60, maxBodies: scene.bodies.length + 8, maxJoints: Math.max(16, scene.joints.length + 1) };
      for (const key of sweepOptions) if (settings[key] !== undefined) opts[key] = settings[key];
      if (settings.supportPass !== undefined) opts.supportPass = settings.supportPass !== 0;
      if (scene.bodies.some(b => b.shape.kind === 'compound')) {
        opts.maxColliders = scene.bodies.reduce((sum, b) => sum + (b.shape.kind === 'compound' ? b.shape.children.length : 1), 8);
      }
      world = new P.World(opts);
      current = scene;
      shapes.clear();
      // Bodies with a spawn step join the world later (spawn()).
      ids = scene.bodies.map(b => (b.spawnStep ? 0 : make(b)));
      for (const j of scene.joints) P.createJoint(world, {
        type: j.type ?? 'ball', bodyA: world.body(ids[j.a])!, bodyB: world.body(ids[j.b])!, anchor: j.anchor, axis: j.axis,
        lower: j.lower, upper: j.upper, coneAngle: j.cone, twistLower: j.twist === undefined ? undefined : -j.twist, twistUpper: j.twist,
      });
      character = scene.character && new P.CharacterController(world, scene.character);
    },
    moveCharacter(dx, dy, dz) { character!.move(dx, dy, dz, 1 / 60); },
    characterState(out) { character!.position.toArray(out); out[3] = character!.grounded ? 1 : 0; },
    spawn(i) { ids[i] = make(current!.bodies[i]); },
    step() { world!.fixedStep(); },
    castRays(rays, count, maxDist, hits) {
      const w = world!;
      for (let i = 0; i < count; i++) {
        const o = i * 6;
        hits[i] = w.rayCast(rays[o], rays[o + 1], rays[o + 2], rays[o + 3], rays[o + 4], rays[o + 5], maxDist, hit) ? hit.distance : -1;
      }
    },
    pose(i, out) {
      const b = world!.body(ids[i]);
      if (b !== null) { b.position.toArray(p); b.quaternion.toArray(q); }
      out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; out[3] = q[0]; out[4] = q[1]; out[5] = q[2]; out[6] = q[3];
    },
    awake(i) { return world!.body(ids[i])?.awake ?? false; },
    instrument(pairs) {
      const w = world!;
      w.setClock(() => performance.now());
      const samplePairs = pairs ? trackPairMotion(w) : undefined;
      const before = new Float64Array(P.COUNT_SIZE);
      const beforeMs = new Float64Array(P.PHASE_COUNT);
      return (): StepDiagnostics => {
        const c = w.counters;
        const parts = Object.fromEntries(P.PHASE_NAMES.map((name, i) => [name, w.timings[i] - beforeMs[i]]));
        const sample = {
          narrow: c[P.COUNT_NARROW] - before[P.COUNT_NARROW],
          constraints: c[P.COUNT_CONSTRAINTS] - before[P.COUNT_CONSTRAINTS],
          visits: c[P.COUNT_VISITS] - before[P.COUNT_VISITS],
          passes: c[P.COUNT_PASSES] - before[P.COUNT_PASSES],
          manifolds: w.stats.manifolds,
          phasesMs: parts,
          pairMotion: samplePairs?.(),
        };
        before.set(c);
        beforeMs.set(w.timings);
        return sample;
      };
    },
    describe() {
      const c = world!.config;
      return { ...Object.fromEntries(sweepOptions.map(key => [key, c[key]])),
        relaxIterations: c.relaxIterations, contactMode: c.contactMode, supportPass: c.supportPass, sleep: c.enableSleep };
    },
    dispose() { world = null; current = null; character = undefined; },
  };
}
