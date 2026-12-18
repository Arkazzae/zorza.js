// Replay scenes for zorzajs/physics and zorzajs/physics2d: fixed inputs, hashed while they run,
// so that runs in different JavaScript engines can be compared step by step.
//
// tools/replay-browsers.ts serves this module to browsers and runs it in Node; the Node test
// test/physics/replay.test.ts compares Node's hashes with test/physics/replay-hashes.json.
// The module runs in browsers too: no Node or browser globals.
//
// Inputs come from integer arithmetic, + − × ÷, Math.sqrt and the physics module's own
// trigonometry (axisAngle; 2D angles go straight to the world), never from Math.sin, Math.cos or
// another function ECMA-262 lets engines approximate: test/physics/engine-independence.test.ts
// checks this module with the physics code. Each step folds everything a game reads (the world
// hash of all body state, events, query results, controller and stepper outputs) into a running
// 32-bit FNV-1a digest, and a scene reports the digest every `every` steps.
import {
  LOCK_TX, LOCK_TZ, LOCK_RY, LOCK_RZ, World, type Body, RayHit, ShapeHit, PointHit, CharacterController, axisAngle, boxShape, capsuleShape, chain, compound, convexHull,
  cylinderShape, halfSpace, heightfield, pyramid, ragdoll, sphereShape, stack, triangleMesh, type Shape, createJoint, createWaterVolume,
} from '../../src/physics/index.ts';
import { World2D, RayHit2D, boxShape2D, circleShape2D, convexShape2D, type Shape2D } from '../../src/physics2d/index.ts';
import { Stepper } from '../../src/core/stepper.ts';

/** Steps between two reported digests. */
export const REPLAY_EVERY = 10;

const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);

/** Running FNV-1a over 32-bit words; numbers enter as the two words of their IEEE 754 bits (little-endian). */
class Digest {
  h = 0x811c9dc5;
  word(x: number): void { this.h = Math.imul(this.h ^ x, 0x01000193) >>> 0; }
  num(x: number): void { F64[0] = x; this.word(U32[0]); this.word(U32[1]); }
  nums(a: ArrayLike<number>): void { for (let i = 0; i < a.length; i++) this.num(a[i]); }
  bytes(b: Uint8Array): void { for (let i = 0; i < b.length; i++) this.h = Math.imul(this.h ^ b[i], 0x01000193) >>> 0; }
}

/** mulberry32: integer operations and one exact division. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A rotation by a random angle about a random axis, through the module's deterministic sine and cosine. */
function randomRotation(r: () => number): number[] {
  const x = r() - 0.5, y = r() - 0.5, z = r() - 0.5;
  const l = Math.sqrt(x * x + y * y + z * z) || 1;
  return axisAngle(x / l, y / l, z / l, r() * 6.2);
}

/** One running scene: `step(i)` advances to step i and folds the state into the digest. */
interface Run {
  readonly worlds: readonly World[];
  readonly worlds2d: readonly { world: World2D; bodies: number[] }[];
  step(i: number, d: Digest): void;
}

interface Scene {
  readonly name: string;
  readonly steps: number;
  start(): Run;
}

// ---- 3D helpers -----------------------------------------------------------------------

function world3d(maxBodies = 128): World {
  return new World({ maxBodies, maxJoints: 64, maxEvents: 512 });
}

function floor(w: World): Body {
  return w.createBody({ type: 'static', shape: halfSpace(0, 1, 0, 0), friction: 0.6 });
}

function wall(w: World, hx: number, hy: number, hz: number, x: number, y: number, z: number, rotation?: number[]): Body {
  return w.createBody({ type: 'static', shape: boxShape(2 * hx, 2 * hy, 2 * hz), position: [x, y, z], quaternion: rotation });
}

/** The world hash and this step's events, then the queue is emptied (fixedStep keeps them). */
function mixWorld(w: World, d: Digest): void {
  d.word(w.hash());
  const e = w.events;
  d.word(e.count);
  d.word(e.dropped);
  for (let i = 0; i < e.count; i++) {
    d.word(e.type[i]); d.word(e.colliderA[i]); d.word(e.colliderB[i]); d.word(e.bodyA[i]); d.word(e.bodyB[i]); d.word(e.water[i]);
    d.num(e.point[3 * i]); d.num(e.point[3 * i + 1]); d.num(e.point[3 * i + 2]);
    d.num(e.normal[3 * i]); d.num(e.normal[3 * i + 1]); d.num(e.normal[3 * i + 2]);
    d.num(e.impulse[i]); d.num(e.speed[i]);
  }
  e.clear();
}

function step3d(w: World, d: Digest): void {
  w.fixedStep();
  mixWorld(w, d);
}

function mixRay(h: RayHit, hit: boolean, d: Digest): void {
  d.word(hit ? 1 : 0);
  if (!hit) return;
  d.word(h.collider); d.word(h.body?.id ?? 0); d.word(h.triangle); d.num(h.distance); d.nums(h.point); d.nums(h.normal);
}

const SHAPES_3D: readonly (() => Shape)[] = [
  () => sphereShape(0.15),
  () => boxShape(0.3, 0.2, 0.25),
  () => capsuleShape(0.1, 0.2),
  () => cylinderShape(0.12, 0.2),
  () => convexHull([0.15, 0, 0, -0.15, 0, 0, 0, 0.18, 0, 0, -0.12, 0, 0, 0, 0.15, 0, 0.07, -0.15, 0.1, 0.1, 0.1, -0.08, -0.06, 0.09]),
  () => boxShape(0.25, 0.25, 0.25, 0.03),
  () => compound([{ shape: boxShape(0.3, 0.1, 0.1) }, { shape: sphereShape(0.08), position: [0.15, 0.08, 0] }]),
];

/** A walled bin of mixed shapes thrown in with random poses and velocities. */
function fillBin(w: World, seed: number, count: number, half: number): void {
  floor(w);
  wall(w, 0.05, 0.6, half, half + 0.05, 0.6, 0); wall(w, 0.05, 0.6, half, -half - 0.05, 0.6, 0);
  wall(w, half, 0.6, 0.05, 0, 0.6, half + 0.05); wall(w, half, 0.6, 0.05, 0, 0.6, -half - 0.05);
  const r = rng(seed);
  const shapes = SHAPES_3D.map(s => s());
  for (let i = 0; i < count; i++) {
    w.createBody({
      shape: shapes[i % shapes.length],
      position: [(r() - 0.5) * 1.6 * half, 0.4 + i * 0.12, (r() - 0.5) * 1.6 * half],
      quaternion: randomRotation(r),
      velocity: [(r() - 0.5) * 2, -r(), (r() - 0.5) * 2],
      angularVelocity: [r() * 6 - 3, r() * 6 - 3, r() * 6 - 3],
      friction: 0.3 + 0.5 * r(), restitution: 0.3 * r(),
    });
  }
}

// ---- 3D scenes ----------------------------------------------------------------------------

const stackScene: Scene = {
  name: 'stack', steps: 300,
  start() {
    const w = world3d();
    floor(w);
    pyramid(w, 7, 0.2, [0, 0, 0]);
    stack(w, cylinderShape(0.3, 0.2), 6, [3, 0, 0], 0.1);
    const ball = w.createBody({ shape: sphereShape(0.25), position: [-4, 0.25, 0], density: 4000 });
    return {
      worlds: [w], worlds2d: [],
      step(i, d) {
        if (i === 90) ball.velocity.set(9, 0.5, 0.2);
        step3d(w, d);
      },
    };
  },
};

const pileScene: Scene = {
  name: 'pile', steps: 300,
  start() {
    const w = world3d();
    fillBin(w, 11, 40, 1);
    const paddle = w.createBody({ type: 'kinematic', shape: boxShape(1.2, 0.08, 0.2), position: [0, 0.1, 0] });
    paddle.angularVelocity.set(0, 1.5, 0);
    return { worlds: [w], worlds2d: [], step(i, d) { step3d(w, d); } };
  },
};

const ccdScene: Scene = {
  name: 'ccd', steps: 240,
  start() {
    const w = world3d();
    floor(w);
    wall(w, 0.01, 1.5, 1.5, 0, 1.5, 0);
    // A thin triangle-mesh pane further on, for the sweep against meshes.
    w.createBody({ type: 'static', shape: triangleMesh([4, 0, -2, 4, 3, -2, 4, 0, 2, 4, 3, 2], [0, 1, 2, 2, 1, 3]) });
    const bullets: Body[] = [];
    for (let k = 0; k < 4; k++) bullets.push(w.createBody({ shape: sphereShape(0.03), position: [-3, 0.5 + 0.6 * k, 0], ccd: true, density: 7800 }));
    const plank = w.createBody({ shape: boxShape(0.3, 0.02, 0.3), position: [-3, 2.8, 0.5] });
    plank.ccd = true;
    const r = rng(5);
    return {
      worlds: [w], worlds2d: [],
      step(i, d) {
        if (i % 30 === 1) {
          for (let k = 0; k < bullets.length; k++) {
            const side = k % 2 === 0 ? -3 : 7;
            bullets[k].position.set(side, 0.4 + 0.6 * k + 0.2 * r(), (r() - 0.5) * 2);
            bullets[k].velocity.set(side < 0 ? 90 + 60 * r() : -(90 + 60 * r()), 2 * r() - 1, 4 * r() - 2);
          }
          plank.position.set(-3, 2.8, 0.5);
          plank.velocity.set(140, 0, 0);
          plank.angularVelocity.set(0, 0, 30);
        }
        step3d(w, d);
      },
    };
  },
};

const chainScene: Scene = {
  name: 'joint-chain', steps: 300,
  start() {
    const w = world3d();
    floor(w);
    const { bodies } = chain(w, { start: [0, 4, 0], direction: [1, 0, 0.2], links: 12, linkRadius: 0.05, linkHalfLength: 0.15 });
    const last = bodies[bodies.length - 1];
    const weight = w.createBody({ shape: sphereShape(0.2), position: [4.3, 4.6, 0.86], density: 3000 });
    createJoint(w, { type: 'ball', bodyA: last, bodyB: weight, anchor: [4.0, 4.6, 0.8] });
    return { worlds: [w], worlds2d: [], step(i, d) { step3d(w, d); } };
  },
};

const hingeScene: Scene = {
  name: 'joint-hinge', steps: 300,
  start() {
    const w = world3d();
    floor(w);
    const ground = w.staticBody();
    // A motor-driven wheel.
    const wheel = w.createBody({ shape: cylinderShape(0.4, 0.1), position: [0, 1, 0], quaternion: axisAngle(1, 0, 0, 1.5707963267948966) });
    const motor = createJoint(w, { type: 'hinge', bodyA: ground, bodyB: wheel, anchor: [0, 1, 0], axis: [0, 0, 1], enableMotor: true, motorSpeed: 3, maxMotorForce: 40 });
    // A door between limits, struck by a ball.
    const door = w.createBody({ shape: boxShape(1, 1.6, 0.06), position: [2.5, 0.85, 0] });
    createJoint(w, { type: 'hinge', bodyA: ground, bodyB: door, anchor: [2, 0.85, 0], axis: [0, 1, 0], lower: -1.2, upper: 1.2, enableLimit: true });
    const ball = w.createBody({ shape: sphereShape(0.15), position: [2.8, 1, 2], density: 3000, velocity: [0, 1, -6] });
    // A tilted pair that exercises the coupled hinge solve and the
    // restricted inertia of bodies locked about different world axes.
    const a = w.createBody({ shape: boxShape(0.99, 0.17, 0.6), mass: 8.33, position: [6, 4, 0], quaternion: axisAngle(1, 2, 1, 0.9),
      locks: LOCK_TX | LOCK_TZ | LOCK_RZ, angularVelocity: [0.57, -1.23, 0] });
    const b = w.createBody({ shape: boxShape(0.5, 0.46, 0.2), mass: 8.14, position: [5.92, 3.66, -1.32], quaternion: axisAngle(1, -1, 2, 1.2),
      locks: LOCK_TZ | LOCK_RY, angularVelocity: [-0.32, 0, -0.45] });
    createJoint(w, { type: 'hinge', bodyA: a, bodyB: b, anchor: [5.94, 3.54, -0.42], axis: [0.25, -0.97, -0.03] });
    // A pendulum that breaks off when it swings hard.
    const bob = w.createBody({ shape: boxShape(0.2, 0.8, 0.2), position: [-2, 2.4, 0.4], quaternion: axisAngle(0, 0, 1, 0.9) });
    createJoint(w, { type: 'hinge', bodyA: ground, bodyB: bob, anchor: [-2, 2.8, 0.4], axis: [0, 0, 1], breakForce: 120 });
    return {
      worlds: [w], worlds2d: [],
      step(i, d) {
        if (i === 150) motor.setMotor(-5, 60);
        if (i === 200) motor.setLimits(-0.5, 0.5);
        step3d(w, d);
        d.num(motor.value); d.word(ball.alive ? 1 : 0);
      },
    };
  },
};

const mechanismScene: Scene = {
  name: 'joint-mechanisms', steps: 300,
  start() {
    const w = world3d();
    floor(w);
    const ground = w.staticBody();
    const sled = w.createBody({ shape: boxShape(0.3, 0.3, 0.3), position: [0, 1, -2] });
    const slider = createJoint(w, { type: 'slider', bodyA: ground, bodyB: sled, anchor: [0, 1, -2], axis: [1, 0.2, 0], lower: -1, upper: 1.5, enableLimit: true, enableMotor: true, motorSpeed: 1, maxMotorForce: 30 });
    const a = w.createBody({ shape: boxShape(0.4, 0.2, 0.2), position: [-2, 2, 0] });
    const b = w.createBody({ shape: sphereShape(0.15), position: [-1.7, 2.2, 0] });
    createJoint(w, { type: 'fixed', bodyA: a, bodyB: b, anchor: [-1.8, 2.1, 0] });
    const hung = w.createBody({ shape: capsuleShape(0.08, 0.3), position: [2, 2, 0.3], quaternion: axisAngle(0, 0, 1, 0.7) });
    createJoint(w, { type: 'distance', bodyA: ground, bodyB: hung, anchorA: [2, 3, 0], anchorB: [2, 2.2, 0.3], lower: 0.6, upper: 0.9, enableLimit: true });
    const bouncer = w.createBody({ shape: boxShape(0.2, 0.2, 0.2), position: [0, 2.5, 1.5] });
    const spring = createJoint(w, { type: 'spring', bodyA: ground, bodyB: bouncer, anchorA: [0, 3.5, 1.5], anchorB: [0, 2.6, 1.5], length: 0.6, hertz: 2, dampingRatio: 0.2 });
    const arm = w.createBody({ shape: capsuleShape(0.06, 0.5), position: [-1, 3, 2], quaternion: axisAngle(0, 0, 1, 1.2), angularVelocity: [2, 0, 1] });
    createJoint(w, { type: 'cone', bodyA: ground, bodyB: arm, anchor: [-1, 3.3, 2], axis: [0, -1, 0], coneAngle: 0.6, twistLower: -0.3, twistUpper: 0.3 });
    return {
      worlds: [w], worlds2d: [],
      step(i, d) {
        if (i === 120) slider.setMotor(-2, 30);
        if (i === 200) spring.setSpring(3, 0.5);
        step3d(w, d);
        d.num(slider.value); d.num(slider.force);
      },
    };
  },
};

const ragdollScene: Scene = {
  name: 'joint-ragdoll', steps: 300,
  start() {
    const w = world3d();
    floor(w);
    wall(w, 0.5, 0.25, 1, 0.8, 0.25, 0);
    ragdoll(w, [0, 1.2, 0]);
    const second = ragdoll(w, [0.4, 2.6, 0.3], 0.8);
    second.bodies.torso.angularVelocity.set(1, 0, 2);
    return { worlds: [w], worlds2d: [], step(i, d) { step3d(w, d); } };
  },
};

const characterScene: Scene = {
  name: 'character', steps: 360,
  start() {
    const w = world3d();
    floor(w);
    wall(w, 0.5, 0.1, 1, 2, 0.1, 0); // a ledge to step onto
    wall(w, 1.5, 0.05, 1, 4.5, 0.55, 0, axisAngle(0, 0, 1, 0.35)); // a ramp
    wall(w, 0.1, 1, 2, 7.5, 1, 0); // a wall to slide along
    const crate = w.createBody({ shape: boxShape(0.5, 0.5, 0.5), position: [1, 0.25, 1.2], mass: 5 });
    const hero = new CharacterController(w, { radius: 0.3, halfHeight: 0.5, position: [-1, 0.81, 0] });
    const h = 1 / 60, v3 = new Float64Array(3);
    let vy = 0;
    return {
      worlds: [w], worlds2d: [],
      step(i, d) {
        // Walk +X, then along the wall, then back through the crate; jump now and then.
        const phase = (i / 90) | 0;
        const dx = phase === 0 ? 2 : phase === 1 ? 1 : phase === 2 ? -2 : -1;
        const dz = phase === 1 ? 1.5 : phase === 2 ? 0.4 : phase === 3 ? -1 : 0;
        vy = hero.grounded ? (i % 70 === 35 ? 4.5 : 0) : vy - 9.81 * h;
        d.num(hero.move(dx * h, vy * h, dz * h, h));
        step3d(w, d);
        d.word(hero.grounded ? 1 : 0); d.nums(hero.position.toArray(v3));
        v3[0] = hero.velocity.x; v3[1] = hero.velocity.y; v3[2] = hero.velocity.z; d.nums(v3);
        v3[0] = hero.groundNormal.x; v3[1] = hero.groundNormal.y; v3[2] = hero.groundNormal.z; d.nums(v3);
        d.word(crate.awake ? 1 : 0);
      },
    };
  },
};

const raysScene: Scene = {
  name: 'rays', steps: 300,
  start() {
    const w = world3d();
    const cols = 9, rows = 9, heights: number[] = [];
    for (let k = 0; k < rows; k++) for (let i = 0; i < cols; i++) heights.push(((i * 7 + k * 13) % 5) * 0.08);
    w.createBody({ type: 'static', shape: heightfield(cols, rows, heights, 0.5, 0.5), position: [-2, 0, -2] });
    // A bowl of eight triangles beside it.
    w.createBody({ type: 'static', shape: triangleMesh(
      [0, 0, 0, 1, 0.5, 0, 0, 0.5, 1, -1, 0.5, 0, 0, 0.5, -1, 1, 0.5, 1, -1, 0.5, 1, -1, 0.5, -1, 1, 0.5, -1],
      [0, 5, 1, 0, 2, 5, 0, 6, 2, 0, 3, 6, 0, 7, 3, 0, 4, 7, 0, 8, 4, 0, 1, 8],
    ), position: [3.5, 0, 0] });
    const r = rng(23);
    const shapes = SHAPES_3D.map(s => s());
    for (let i = 0; i < 24; i++) {
      w.createBody({ shape: shapes[i % shapes.length], position: [i % 2 === 0 ? (r() - 0.5) * 3 : 3.5 + (r() - 0.5), 1 + i * 0.15, (r() - 0.5) * 1.5], quaternion: randomRotation(r) });
    }
    const ray = new RayHit(), cast = new ShapeHit(), near = new PointHit();
    const probe = sphereShape(0.1), still = [0, 0, 0, 1], at = new Float64Array(3);
    const found = new Int32Array(64);
    return {
      worlds: [w], worlds2d: [],
      step(i, d) {
        step3d(w, d);
        for (let k = 0; k < 12; k++) {
          // Rays on a grid that sweeps with the step, slanted a little; unit directions by Math.sqrt.
          const ox = -2 + ((k * 5 + i) % 13) * 0.5, oz = -1.5 + ((k * 3 + 2 * i) % 7) * 0.5;
          const dx = ((k % 3) - 1) * 0.1, dz = (((k + i) % 5) - 2) * 0.05, l = Math.sqrt(dx * dx + 1 + dz * dz);
          mixRay(ray, w.rayCast(ox, 4, oz, dx / l, -1 / l, dz / l, 10, ray), d);
        }
        at[0] = -1 + (i % 50) * 0.1; at[1] = 3; at[2] = 0.3;
        const hit = w.shapeCast(probe, at, still, 0, -1, 0, 5, cast);
        d.word(hit ? 1 : 0);
        if (hit) { d.word(cast.body?.id ?? 0); d.num(cast.distance); d.nums(cast.point); d.nums(cast.normal); d.word(cast.startsOverlapping ? 1 : 0); }
        const n = w.overlapAabb(-1, 0, -1, 1 + (i % 30) * 0.1, 1.5, 1, found);
        d.word(n);
        for (let k = 0; k < n && k < found.length; k++) d.word(found[k]);
        if (w.closestPoint(3.5, 1.2, 0.1, 2, near)) { d.word(near.body?.id ?? 0); d.num(near.distance); d.nums(near.point); d.nums(near.normal); d.word(near.inside ? 1 : 0); }
      },
    };
  },
};

const waterScene: Scene = {
  name: 'water', steps: 300,
  start() {
    const w = world3d();
    floor(w);
    createWaterVolume(w, { kind: 'waves', height: 1, density: 1000, linearDrag: 1, angularDrag: 1, waves: [
      { direction: [1, 0.3], amplitude: 0.12, wavelength: 4 },
      { direction: [-0.4, 1], amplitude: 0.05, wavelength: 1.5, phase: 0.7 },
    ] });
    createWaterVolume(w, { kind: 'box', min: [4, 0, -1], max: [6, 1.5, 1], density: 1200, velocity: [0.3, 0, 0] });
    const r = rng(31);
    const shapes = SHAPES_3D.map(s => s());
    for (let i = 0; i < 16; i++) {
      const inBox = i % 4 === 3;
      w.createBody({ shape: shapes[i % shapes.length], density: 300 + 600 * r(), buoyancySlices: 1 + (i % 4),
        position: [inBox ? 5 + (r() - 0.5) : (r() - 0.5) * 3, 1.5 + i * 0.2, (r() - 0.5) * 1.5], quaternion: randomRotation(r) });
    }
    return { worlds: [w], worlds2d: [], step(i, d) { step3d(w, d); } };
  },
};

/** Snapshot at step 120, run on, restore, and run the same steps again: both runs must agree. */
const snapshotScene: Scene = {
  name: 'snapshot', steps: 240,
  start() {
    const w = world3d();
    fillBin(w, 41, 30, 0.8);
    const g = w.staticBody();
    const swing = w.createBody({ shape: boxShape(0.5, 0.1, 0.1), position: [0, 2.5, 0] });
    createJoint(w, { type: 'hinge', bodyA: g, bodyB: swing, anchor: [0, 2.5, 0], axis: [0, 0, 1], enableMotor: true, motorSpeed: 2, maxMotorForce: 5 });
    let saved: Uint8Array | null = null;
    const after: number[] = [];
    return {
      worlds: [w], worlds2d: [],
      step(i, d) {
        if (i === 121) {
          saved = w.snapshot();
          d.bytes(saved);
        }
        step3d(w, d);
        if (i > 120) after.push(w.hash());
        if (i === 240 && saved) {
          const end = w.snapshot();
          w.restore(saved);
          for (let k = 0; k < after.length; k++) {
            w.fixedStep();
            w.events.clear();
            if (w.hash() !== after[k]) throw new Error(`snapshot: step ${121 + k} differs after restore`);
          }
          const again = w.snapshot();
          if (again.length !== end.length || again.some((b, k) => b !== end[k])) throw new Error('snapshot: the final snapshot differs after restore');
          d.bytes(end);
        }
      },
    };
  },
};

// ---- 2D ------------------------------------------------------------------------------------

/** Capacities near what each scene uses: the 2D hash reads every byte of the state. */
function world2d(maxBodies: number): World2D {
  return new World2D({ maxBodies, maxColliders: maxBodies + 8, maxContacts: 4 * maxBodies, maxEvents: 256 });
}

function body2d(w: World2D, bodies: number[], shape: Shape2D, x: number, y: number, angle = 0, extra: { ccd?: boolean; restitution?: number; friction?: number; sensor?: boolean; type?: 'static' | 'kinematic' } = {}): number {
  const b = w.createBody({ type: extra.type ?? 'dynamic', x, y, rotation: angle, ccd: extra.ccd, shape, restitution: extra.restitution, friction: extra.friction, sensor: extra.sensor }).id;
  if ((extra.type ?? 'dynamic') !== 'static') bodies.push(b);
  return b;
}

/** Sets the velocity of the body with id `h`, angular included (0 unless given), as one write did before bodies were objects. */
function velocity2d(w: World2D, h: number, x: number, y: number, angular = 0): void {
  const b = w.body(h)!;
  b.velocity.set(x, y);
  b.angularVelocity = angular;
}

function step2d(w: World2D, d: Digest): void {
  w.stepFixed();
  mix2d(w, d);
}

function mix2d(w: World2D, d: Digest): void {
  d.word(w.hash());
  const e = w.events;
  d.word(e.count); d.word(e.dropped);
  for (let i = 0; i < e.count; i++) { d.word(e.type[i]); d.word(e.colliderA[i]); d.word(e.colliderB[i]); d.word(e.bodyA[i]); d.word(e.bodyB[i]); }
  const s = w.stats;
  d.word(s.contacts); d.word(s.ccdHits); d.num(s.maxPenetration);
}

const SHAPES_2D: readonly (() => Shape2D)[] = [
  () => circleShape2D(0.2),
  () => boxShape2D(0.4, 0.3),
  () => convexShape2D([-0.2, -0.15, 0.22, -0.15, 0.02, 0.25]),
  () => convexShape2D([0, -0.25, 0.22, -0.08, 0.14, 0.2, -0.14, 0.2, -0.22, -0.08]),
];

const stack2dScene: Scene = {
  name: 'stack-2d', steps: 300,
  start() {
    const w = world2d(64), bodies: number[] = [];
    body2d(w, bodies, boxShape2D(40, 1), 0, -0.5, 0, { type: 'static' });
    const box = boxShape2D(0.5, 0.5);
    for (let row = 0; row < 10; row++) for (let k = 0; k < 10 - row; k++) body2d(w, bodies, box, (k - (9 - row) / 2) * 0.52, 0.25 + row * 0.5);
    const ball = body2d(w, bodies, circleShape2D(0.3), -8, 0.3);
    return {
      worlds: [], worlds2d: [{ world: w, bodies }],
      step(i, d) {
        if (i === 120) velocity2d(w, ball, 14, 2);
        step2d(w, d);
      },
    };
  },
};

const pile2dScene: Scene = {
  name: 'pile-2d', steps: 300,
  start() {
    const w = world2d(64), bodies: number[] = [];
    body2d(w, bodies, boxShape2D(8, 0.5), 0, -0.25, 0, { type: 'static' });
    body2d(w, bodies, boxShape2D(0.3, 6), -4, 3, 0, { type: 'static' });
    body2d(w, bodies, boxShape2D(0.3, 6), 4, 3, 0.05, { type: 'static' });
    body2d(w, bodies, boxShape2D(2, 1), 0, 1, 0, { type: 'static', sensor: true });
    const paddle = body2d(w, bodies, boxShape2D(2, 0.2), 0, 0.5, 0, { type: 'kinematic' });
    const r = rng(53);
    const shapes = SHAPES_2D.map(s => s());
    for (let i = 0; i < 50; i++) {
      const b = body2d(w, bodies, shapes[i % shapes.length], (r() - 0.5) * 6, 1.5 + i * 0.12, r() * 6.2, { restitution: 0.3 * r(), friction: 0.2 + 0.6 * r() });
      velocity2d(w, b, (r() - 0.5) * 2, -r(), r() * 4 - 2);
    }
    return {
      worlds: [], worlds2d: [{ world: w, bodies }],
      step(i, d) {
        if (i % 60 === 0) velocity2d(w, paddle, i % 120 === 0 ? 1.2 : -1.2, 0, i % 120 === 0 ? 0.8 : -0.8);
        step2d(w, d);
      },
    };
  },
};

const ccd2dScene: Scene = {
  name: 'ccd-2d', steps: 240,
  start() {
    const w = world2d(12), bodies: number[] = [];
    body2d(w, bodies, boxShape2D(20, 1), 0, -0.5, 0, { type: 'static' });
    body2d(w, bodies, boxShape2D(0.02, 4), 0, 2, 0, { type: 'static' });
    body2d(w, bodies, boxShape2D(0.02, 4), 3, 2, 0.15, { type: 'static' });
    const bullets: number[] = [];
    for (let k = 0; k < 5; k++) bullets.push(body2d(w, bodies, circleShape2D(0.04), -3, 0.5 + 0.6 * k, 0, { ccd: true, restitution: 0.4 }));
    const r = rng(61);
    return {
      worlds: [], worlds2d: [{ world: w, bodies }],
      step(i, d) {
        if (i % 30 === 1) {
          for (let k = 0; k < bullets.length; k++) {
            const right = k % 2 === 0;
            w.body(bullets[k])!.setPose(right ? -3 : 6, 0.4 + 0.6 * k + 0.2 * r(), 0);
            velocity2d(w, bullets[k], right ? 80 + 60 * r() : -(80 + 60 * r()), 4 * r() - 2);
          }
        }
        step2d(w, d);
      },
    };
  },
};

const rays2dScene: Scene = {
  name: 'rays-2d', steps: 240,
  start() {
    const w = world2d(48), bodies: number[] = [];
    body2d(w, bodies, boxShape2D(12, 0.5), 0, -0.25, 0, { type: 'static' });
    body2d(w, bodies, boxShape2D(1, 1), 2, 2, 0, { type: 'static', sensor: true });
    const r = rng(71);
    const shapes = SHAPES_2D.map(s => s());
    for (let i = 0; i < 36; i++) body2d(w, bodies, shapes[i % shapes.length], (r() - 0.5) * 8, 0.5 + i * 0.15, r() * 6.2);
    const hit = new RayHit2D(), found = new Uint32Array(64);
    return {
      worlds: [], worlds2d: [{ world: w, bodies }],
      step(i, d) {
        step2d(w, d);
        for (let k = 0; k < 16; k++) {
          const x0 = -5 + ((k * 3 + i) % 21) * 0.5;
          const ok = w.rayCast(x0, 6, x0 + (((k + i) % 7) - 3) * 0.4, -0.2, hit);
          d.word(ok ? 1 : 0);
          if (ok) { d.word(hit.collider); d.word(hit.body!.id); d.num(hit.fraction); d.num(hit.x); d.num(hit.y); d.num(hit.normalX); d.num(hit.normalY); }
        }
        const n = w.overlapAabb(-1 - (i % 40) * 0.05, 0, 1, 2, found, { includeSensors: true });
        d.word(n);
        for (let k = 0; k < n && k < found.length; k++) d.word(found[k]);
        const m = w.overlapPoint(2, 1.6, found);
        d.word(m);
        for (let k = 0; k < m && k < found.length; k++) d.word(found[k]);
      },
    };
  },
};

/** Snapshot at step 150 into this world and into a second one built the same way; all three runs agree. */
const snapshot2dScene: Scene = {
  name: 'snapshot-2d', steps: 300,
  start() {
    const build = (): { w: World2D; bodies: number[] } => {
      const w = world2d(40), bodies: number[] = [];
      body2d(w, bodies, boxShape2D(10, 0.5), 0, -0.25, 0, { type: 'static' });
      const r = rng(83);
      const shapes = SHAPES_2D.map(s => s());
      for (let i = 0; i < 30; i++) body2d(w, bodies, shapes[i % shapes.length], (r() - 0.5) * 5, 0.5 + i * 0.2, r() * 6.2, { restitution: 0.2 });
      body2d(w, bodies, circleShape2D(0.05), -6, 0.5, 0, { ccd: true });
      return { w, bodies };
    };
    const main = build(), other = build();
    const w = main.w;
    const saved = new Uint8Array(w.snapshotBytes);
    const after: number[] = [];
    return {
      worlds: [], worlds2d: [{ world: w, bodies: main.bodies }],
      step(i, d) {
        if (i === 151) { w.snapshot(saved); d.bytes(saved); }
        if (i === 160) velocity2d(w, main.bodies[main.bodies.length - 1], 90, 1);
        step2d(w, d);
        if (i > 150) after.push(w.hash());
        if (i === 300) {
          const end = w.snapshot();
          for (const target of [w, other.w]) {
            target.restore(saved);
            for (let k = 0; k < after.length; k++) {
              if (151 + k === 160) velocity2d(target, main.bodies[main.bodies.length - 1], 90, 1);
              target.stepFixed();
              if (target.hash() !== after[k]) throw new Error(`snapshot-2d: step ${151 + k} differs after restore`);
            }
            const again = target.snapshot();
            if (again.some((b, k) => b !== end[k])) throw new Error('snapshot-2d: the final snapshot differs after restore');
          }
          d.bytes(end);
        }
      },
    };
  },
};

// ---- the fixed-rate stepper -----------------------------------------------------------------

/** Frame times in seconds: steady frames, short ones, a long stall. */
function frameTime(i: number): number {
  const k = i % 17;
  return k === 16 ? 0.25 : k % 4 === 0 ? 1 / 30 : k % 4 === 1 ? 1 / 144 : k % 4 === 2 ? 1 / 75 : 1 / 60;
}

/** A Stepper drives a 3D and a 2D world through irregular frames, tempo changes, pauses and a budget. */
const stepperScene: Scene = {
  name: 'stepper', steps: 600,
  start() {
    const w = world3d();
    fillBin(w, 97, 16, 0.8);
    const flat = world2d(16), bodies: number[] = [];
    body2d(flat, bodies, boxShape2D(10, 0.5), 0, -0.25, 0, { type: 'static' });
    for (let i = 0; i < 12; i++) body2d(flat, bodies, SHAPES_2D[i % SHAPES_2D.length](), (i % 5) * 0.5 - 1, 0.5 + i * 0.3, i * 0.4);
    const stepper = new Stepper({ rate: 60, maxSteps: 4 }, () => { w.fixedStep(); w.events.clear(); flat.stepFixed(); });
    // A budgeted stepper on a clock that advances by each step's cost.
    let ms = 0, cost = 1;
    const budgeted2d = world2d(12), budgetBodies: number[] = [];
    body2d(budgeted2d, budgetBodies, boxShape2D(10, 0.5), 0, -0.25, 0, { type: 'static' });
    for (let i = 0; i < 8; i++) body2d(budgeted2d, budgetBodies, SHAPES_2D[i % SHAPES_2D.length](), (i % 3) * 0.6 - 0.6, 0.5 + i * 0.4, i * 0.3);
    const budget = new Stepper({ rate: 60, maxSteps: 4, budgetMs: 5, now: () => ms }, () => { budgeted2d.stepFixed(); ms += cost; });
    // The worlds' own accumulators, fed the same frames.
    const direct = world3d();
    fillBin(direct, 97, 16, 0.8);
    const pose = new Float64Array(7);
    return {
      worlds: [w, direct], worlds2d: [{ world: flat, bodies }, { world: budgeted2d, bodies: budgetBodies }],
      step(i, d) {
        if (i === 100) stepper.tempo = 2;
        if (i === 200) stepper.tempo = 0.5;
        if (i === 300) stepper.tempo = 1;
        stepper.paused = i >= 400 && i < 430;
        const dt = frameTime(i);
        const n = stepper.paused && i % 5 === 0 ? stepper.singleStep() : stepper.advance(dt);
        d.word(n); d.word(stepper.steps); d.num(stepper.fraction); d.num(stepper.droppedTime);
        d.word(w.hash()); d.word(flat.hash());
        cost = i % 23 === 0 ? 7 : 1;
        d.word(budget.advance(dt)); d.num(budget.fraction); d.num(budget.droppedTime); d.word(budgeted2d.hash());
        direct.step(dt);
        d.word(direct.hash()); d.num(direct.alpha); d.word(direct.stepCount);
        direct.writePose(direct.bodies.handle[direct.bodies.high - 1], pose, true);
        d.nums(pose);
        direct.events.clear();
      },
    };
  },
};

const SCENES: readonly Scene[] = [
  stackScene, pileScene, ccdScene, chainScene, hingeScene, mechanismScene, ragdollScene, characterScene, raysScene,
  waterScene, snapshotScene, stack2dScene, pile2dScene, ccd2dScene, rays2dScene, snapshot2dScene, stepperScene,
];

/** Scene names, in the order the record lists them. */
export const REPLAY_SCENES: readonly string[] = SCENES.map(s => s.name);

function sceneNamed(name: string): Scene {
  const scene = SCENES.find(s => s.name === name);
  if (!scene) throw new Error(`replay: no scene named ${name}`);
  return scene;
}

export function replaySteps(name: string): number { return sceneNamed(name).steps; }

/** Fails a run whose bodies hold a non-finite number: typed arrays store NaN with bits the engine chooses. */
function checkFinite(run: Run, name: string, step: number): void {
  const v = new Float64Array(4);
  for (const w of run.worlds) {
    const B = w.bodies;
    for (let s = 0; s < B.high; s++) {
      if (!B.live[s]) continue;
      let ok = true;
      for (let k = 0; k < 3; k++) ok &&= Number.isFinite(B.pos[3 * s + k]);
      for (let k = 0; k < 4; k++) ok &&= Number.isFinite(B.rot[4 * s + k]);
      for (let k = 0; k < 6; k++) ok &&= Number.isFinite(B.vel[6 * s + k]);
      if (!ok) throw new Error(`${name}: step ${step}: body ${B.handle[s]} holds a non-finite number`);
    }
  }
  for (const { world, bodies } of run.worlds2d) {
    for (const b of bodies) {
      world.writePose(b, v); if (!(Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]))) throw new Error(`${name}: step ${step}: 2D body ${b} holds a non-finite pose`);
      world.writeVelocity(b, v); if (!(Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]))) throw new Error(`${name}: step ${step}: 2D body ${b} holds a non-finite velocity`);
    }
  }
}

/**
 * Runs one scene and returns its running digest at step 0 and every `every` steps (and at the
 * last step), as 8-digit hexadecimal strings.
 */
export function replayScene(name: string, every = REPLAY_EVERY): string[] {
  const scene = sceneNamed(name);
  const d = new Digest();
  const run = scene.start();
  for (const w of run.worlds) mixWorld(w, d);
  for (const { world } of run.worlds2d) d.word(world.hash());
  const out = [hex(d.h)];
  for (let i = 1; i <= scene.steps; i++) {
    run.step(i, d);
    if (i % every === 0 || i === scene.steps) {
      checkFinite(run, name, i);
      out.push(hex(d.h));
    }
  }
  return out;
}

function hex(h: number): string { return h.toString(16).padStart(8, '0'); }

/**
 * The state behind a digest: every body's pose and velocities after `step` steps, as labels and the
 * hexadecimal bits of each number, to find which value two engines first disagree on.
 */
export function replayState(name: string, step: number): { labels: string[]; bits: string[] } {
  const scene = sceneNamed(name);
  const d = new Digest();
  const run = scene.start();
  for (let i = 1; i <= step; i++) run.step(i, d);
  const labels: string[] = [], bits: string[] = [];
  const v = new Float64Array(4);
  const push = (label: string, x: number): void => {
    F64[0] = x;
    labels.push(label);
    bits.push(hex(U32[1]) + hex(U32[0]));
  };
  run.worlds.forEach((w, k) => {
    const B = w.bodies;
    for (let s = 0; s < B.high; s++) {
      if (!B.live[s]) continue;
      const h = B.handle[s], body = w.body(h)!;
      const parts: [string, (o: Float64Array) => Float64Array, number][] = [
        ['position', o => body.position.toArray(o), 3], ['rotation', o => body.quaternion.toArray(o), 4],
        ['linear velocity', o => body.velocity.toArray(o), 3], ['angular velocity', o => body.angularVelocity.toArray(o), 3],
      ];
      for (const [what, read, n] of parts) {
        read(v);
        for (let c = 0; c < n; c++) push(`world ${k} body ${h} ${what} ${'xyzw'[c]}`, v[c]);
      }
    }
  });
  run.worlds2d.forEach(({ world, bodies }, k) => {
    for (const b of bodies) {
      world.writePose(b, v);
      for (let c = 0; c < 3; c++) push(`2D world ${k} body ${b} ${['x', 'y', 'angle'][c]}`, v[c]);
      world.writeVelocity(b, v);
      for (let c = 0; c < 3; c++) push(`2D world ${k} body ${b} ${['vx', 'vy', 'omega'][c]}`, v[c]);
    }
  });
  push('digest', d.h);
  return { labels, bits };
}
