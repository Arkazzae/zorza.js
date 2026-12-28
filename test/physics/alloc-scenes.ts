// Run under `node --expose-gc` (alloc.test.ts does). Builds scenes that stay
// active (sleeping off, a kinematic paddle stirring), warms them up so the
// JIT has optimised the step code, then measures bytes allocated across many
// steps, and the heap retained after collecting.
// Prints one JSON object: { scene: { windows: bytes per window, stepsPerWindow, discarded, retained } }.
import { GCProfiler } from 'node:v8';
import { createJoint } from '../../src/physics/joints.ts';
import { heightfield, triangleMesh } from '../../src/physics/mesh-builder.ts';
import { createWaterVolume } from '../../src/physics/water.ts';
import { LOCK_RX, LOCK_RY, LOCK_RZ, LOCK_TX, LOCK_TY, LOCK_TZ } from '../../src/physics/store.ts';
import { World, H, S, obj, ground, table, discStack, axisAngle, rng } from './helpers.ts';
import { reportProbeProgress } from '../support/probe-process.ts';

declare const gc: () => void;

interface Scene { name: string; world: World; tick?: (w: World, i: number) => void }

export function scenes(): Scene[] {
  const out: Scene[] = [];
  {
    const w = new World({ maxBodies: 512, enableSleep: false });
    ground(w);
    const r = rng(1);
    const shapes = [S.boxShape(0.4, 0.4, 0.4), S.sphereShape(0.15), S.capsuleShape(0.1, 0.3), S.cylinderShape(0.2, 0.2), S.boxShape(0.4, 0.2, 0.4, 0.03),
      S.convexHull([0.2, 0, 0, -0.2, 0, 0, 0, 0.2, 0, 0, -0.2, 0, 0, 0, 0.2, 0, 0, -0.2, 0.1, 0.1, 0.1])];
    for (let i = 0; i < 150; i++) w._createBody({ shape: shapes[i % shapes.length], position: [(r() - 0.5) * 3, 0.5 + i * 0.25, (r() - 0.5) * 3], quaternion: axisAngle(0, 1, 0, r() * 6) });
    const paddle = w._createBody({ type: 'kinematic', shape: S.boxShape(3, 0.3, 0.2), position: [0, 0.3, 0] });
    H(w).setAngularVelocity(paddle, 0, 1.5, 0);
    out.push({ name: 'mixed pile', world: w });
  }
  {
    const w = new World({ enableSleep: false });
    table(w);
    for (let k = 0; k < 6; k++) discStack(w, 12, (k % 3) * 0.06 - 0.06, Math.floor(k / 3) * 0.06);
    const pusher = w._createBody({ type: 'kinematic', shape: S.boxShape(0.02, 0.04, 0.4), position: [-0.3, 0.02, 0] });
    out.push({ name: 'discs', world: w, tick: (ww, i) => { H(ww).setLinearVelocity(pusher, (i % 600) < 300 ? 0.05 : -0.05, 0, 0); } });
  }
  for (const kind of ['plane', 'waves', 'box'] as const) {
    const w = new World({ maxBodies: 256, enableSleep: false });
    const bounded = kind === 'box';
    const count = bounded ? 24 : 200;
    if (kind === 'waves') createWaterVolume(w, { kind, waves: [{ direction: [1, 0], amplitude: 0.08, wavelength: 6, period: 2 }] });
    else if (bounded) createWaterVolume(w, { kind, min: [-10, -20, -2], max: [0, 0, count + 1] });
    else createWaterVolume(w, { kind });
    const floating = [
      S.sphereShape(0.18), S.boxFromHalfExtents(0.16, 0.06, 0.18),
      S.cylinderShape(0.14, 0.24), S.capsuleFromHalfHeight(0.13, 0.1),
    ];
    for (let i = 0; i < count; i++) {
      const shape = floating[i % floating.length];
      w._createBody({
        shape, mass: shape.volume * 500,
        position: [bounded ? -0.06 : i % 20, 0.1 - 0.03 * (i % 7), bounded ? i : Math.floor(i / 20)],
        quaternion: axisAngle(1, 0, 0, 0.05 + 0.2 * (i % 5)),
        locks: i % 2 === 0 ? 0 : LOCK_RX | LOCK_RY | LOCK_RZ,
      });
    }
    out.push({ name: `floating bodies (${kind})`, world: w });
  }
  {
    // Joints on locked bodies take the singular-block solves (zero rows, rank 2 and rank 1).
    const w = new World({ enableSleep: false });
    const kinds = ['ball', 'fixed', 'cone', 'hinge', 'slider', 'distance', 'spring'] as const;
    for (let k = 0; k < kinds.length; k++) {
      const x = 5 * k;
      let prev = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: [x, 4, 0] });
      for (let i = 0; i < 4; i++) {
        const b = w._createBody({ shape: S.boxShape(0.5, 0.1, 0.1), position: [x + 0.5 * i + 0.25, 4 - 0.1 * i, 0], planar: 'xy', angularVelocity: [0, 0, 1] });
        const type = kinds[k], anchor = [x + 0.5 * i, 4 - 0.1 * i, 0];
        if (type === 'distance' || type === 'spring') {
          createJoint(w, { type, bodyA: obj(w, prev), bodyB: obj(w, b), anchorA: anchor, anchorB: [anchor[0] + 0.5, anchor[1], 0] });
        } else if (type === 'slider' || type === 'hinge') {
          createJoint(w, { type, bodyA: obj(w, prev), bodyB: obj(w, b), anchor, axis: type === 'hinge' ? [0, 0, 1] : [1, -0.2, 0],
            lower: -0.3, upper: 0.3, enableMotor: true, motorSpeed: 0.5, maxMotorForce: 5 });
        } else if (type === 'cone') {
          // A planar body can swing about Z or twist about Z depending on the joint axis.
          createJoint(w, { type, bodyA: obj(w, prev), bodyB: obj(w, b), anchor, axis: i % 2 ? [1, 0, 0] : [0, 0, 1],
            coneAngle: 0.4, twistLower: -0.2, twistUpper: 0.3 });
        } else createJoint(w, { type, bodyA: obj(w, prev), bodyB: obj(w, b), anchor, axis: [0, 0, 1] });
        prev = b;
      }
    }
    const held = w._createBody({ type: 'static', shape: S.sphereShape(0.05), position: [-2.6, 4.5, 0.35] });
    const spinner = w._createBody({ shape: S.boxShape(0.3, 0.2, 0.25), position: [-2, 4, 0], locks: LOCK_TX | LOCK_TY | LOCK_TZ, angularVelocity: [1, 2, 3] });
    createJoint(w, { type: 'ball', bodyA: obj(w, held), bodyB: obj(w, spinner), anchor: [-2.6, 4.5, 0.35] });
    const upright = w._createBody({ shape: S.boxShape(0.3, 0.2, 0.25), position: [-4, 4, 0], locks: LOCK_RX | LOCK_RY });
    createJoint(w, { type: 'fixed', bodyA: obj(w, held), bodyB: obj(w, upright), anchor: [-3.5, 4, 0] });
    out.push({ name: 'joints on locked bodies', world: w });
  }
  {
    // Bodies kept awake on a bumpy triangle mesh and a bumpy heightfield: the box queries, the triangle contacts and their reduction.
    const w = new World({ enableSleep: false });
    const n = 20, cell = 0.4;
    const heights: number[] = [], vertices: number[] = [], triangles: number[] = [];
    for (let k = 0; k <= n; k++) for (let i = 0; i <= n; i++) {
      heights.push(((i * 3 + k * 5) % 7) * 0.0007);
      vertices.push(i * cell - 4, heights[heights.length - 1], k * cell - 4);
    }
    for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) {
      const a = k * (n + 1) + i;
      triangles.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
    }
    w._createBody({ type: 'static', shape: triangleMesh(vertices, triangles) });
    w._createBody({ type: 'static', shape: heightfield(n + 1, n + 1, heights, cell, cell), position: [6, 0, -4] });
    const block: number[] = [];
    for (const x of [-0.3, 0.3]) for (const y of [-0.1, 0.5]) for (const z of [-0.3, 0.3]) block.push(x, y, z);
    const shapes = [S.convexHull(block), S.boxShape(0.9, 0.3, 0.9), S.cylinderShape(0.45, 0.2), S.sphereShape(0.3)];
    for (let i = 0; i < 32; i++) w._createBody({ shape: shapes[i % 4], position: [(i % 2 ? 8 : -2) + ((i >> 1) % 4), 0.6, ((i >> 3) % 4) - 2] });
    out.push({ name: 'mesh and heightfield', world: w });
  }
  return out;
}

if (typeof gc === 'function') {
  // Each window starts after a full collection and is discarded if V8
  // collected garbage inside it (a collection would hide allocation from the
  // heap-size difference). A window in which V8 re-optimises a function (it
  // runs unoptimised for a while and boxes doubles) shows up as one outlier.
  const results: Record<string, { windows: number[]; stepsPerWindow: number; discarded: number; retained: number }> = {};
  const warm = Number(process.env.WARMUP ?? 3000), windows = Number(process.env.WINDOWS ?? 6), per = Number(process.env.STEPS_PER_WINDOW ?? 250);
  for (const sc of scenes()) {
    const w = sc.world;
    let i = 0;
    for (; i < warm; i++) { sc.tick?.(w, i); w.step(1 / 60); }
    reportProbeProgress(`${sc.name}: warmed up on ${warm} steps`);
    gc(); gc();
    const start = process.memoryUsage().heapUsed;
    const out: number[] = [];
    let discarded = 0;
    for (let k = 0; out.length < windows && k < 3 * windows; k++) {
      gc();
      const profiler = new GCProfiler();
      profiler.start();
      const h0 = process.memoryUsage().heapUsed;
      for (let j = 0; j < per; j++, i++) { sc.tick?.(w, i); w.step(1 / 60); }
      const h1 = process.memoryUsage().heapUsed;
      const collections = profiler.stop()?.statistics.length ?? 0;
      if (collections > 0) discarded++;
      else out.push(h1 - h0);
      reportProbeProgress(`${sc.name}: window ${k + 1}, ${h1 - h0} B${collections > 0 ? ', discarded' : ''}`);
    }
    gc(); gc();
    results[sc.name] = { windows: out, stepsPerWindow: per, discarded, retained: process.memoryUsage().heapUsed - start };
  }
  console.log(JSON.stringify(results));
}
