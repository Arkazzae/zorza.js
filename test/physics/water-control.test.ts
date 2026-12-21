// Live control of a water volume and the hold that keeps a floating body awake until it is on its float line. The
// expected depths come from Archimedes' law: a floating body displaces its own mass of fluid, so a box of density ρ and
// height H sinks ρ/1000 · H, and a sphere sinks the depth h of the cap with π h² (r − h/3) = V·ρ/1000.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWaterVolume, EVENT_WATER_EXIT, World, type Body, type WaterSample } from '../../src/physics/index.ts';
import { boxShape, sphereShape } from '../../src/physics/shapes.ts';
import { heightfield } from '../../src/physics/mesh-builder.ts';

function run(w: World, seconds: number): void {
  for (let i = 0; i < seconds * 60; i++) w.fixedStep();
}

/** Steps until every listed body sleeps; fails after `seconds`. */
function settle(w: World, bodies: Body[], seconds = 120): void {
  for (let i = 0; i < seconds * 60; i++) {
    w.fixedStep();
    if (bodies.every(b => !b.awake)) return;
  }
  assert.fail(`still awake after ${seconds} s`);
}

function close(actual: number, expected: number, tolerance: number): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≠ ${expected} (±${tolerance})`);
}

/** Height of a sphere's centre above the surface when it displaces `share` of its volume, by bisection on the cap. */
function sphereHeight(r: number, share: number): number {
  const target = share * 4 / 3 * Math.PI * r ** 3;
  let lo = 0, hi = 2 * r;
  for (let i = 0; i < 60; i++) {
    const h = (lo + hi) / 2;
    if (Math.PI * h * h * (r - h / 3) < target) lo = h; else hi = h;
  }
  return r - lo;
}

test('boxes and spheres of any drag and gravity scale fall asleep within half a millimetre of their float line', () => {
  // Without the hold the module's sleep damping froze the sphere of radius 0.5 m up to 13 mm off its line.
  for (const drag of [0.3, 1, 3]) {
    for (const gravityScale of [1, 0.5]) {
      for (const [density, from] of [[900, 0.3], [900, -0.3], [500, 0.05]]) {
        const w = new World();
        createWaterVolume(w, { kind: 'plane', linearDrag: drag });
        const share = gravityScale * density / 1000;
        const ball = w.createBody({ shape: sphereShape(0.5), density, gravityScale, position: [-3, from, 0] });
        const box = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), density, gravityScale, position: [3, from, 0] });
        settle(w, [ball, box], 200);
        const what = `drag ${drag}, gravity scale ${gravityScale}, density ${density}, from ${from}`;
        assert.ok(Math.abs(ball.position.y - sphereHeight(0.5, share)) <= 0.0006, `sphere, ${what}: ${ball.position.y} ≠ ${sphereHeight(0.5, share)}`);
        assert.ok(Math.abs(box.position.y - (0.2 - share * 0.4)) <= 0.0006, `box, ${what}: ${box.position.y}`);
      }
    }
  }
});

test('bodies the hold does not concern still fall asleep: on the floor, under water, without gravity', () => {
  const w = new World();
  createWaterVolume(w, { kind: 'plane' });
  w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.6, 0] });
  // In 10 cm of water: too heavy to float there, resting on the floor, far from its float line.
  const aground = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), density: 900, position: [0, 0.11, 0] });
  const sunk = w.createBody({ shape: boxShape(0.05, 0.05, 0.05), density: 2000, position: [2, -0.07, 0] });
  settle(w, [aground, sunk], 20);
  const space = new World({ gravity: [0, 0, 0] });
  createWaterVolume(space, { kind: 'plane' });
  settle(space, [space.createBody({ shape: sphereShape(0.2), density: 500 })], 5);
});

test('a flow carries a sleeping body at the flow speed, however slow', () => {
  for (const speed of [0.005, 0.04, 0.5]) {
    const w = new World();
    const water = createWaterVolume(w, { kind: 'plane' });
    const ball = w.createBody({ shape: sphereShape(0.2), density: 500 });
    settle(w, [ball], 10);
    water.setFlow(speed, 0, 0);
    assert.ok(ball.awake);
    run(w, 20);
    // Half under, the body gets half of the drag rate of 1/s, r = 0.5: v = u(1 − e^−rt) and x = u(t − (1 − e^−rt)/r).
    close(ball.velocity.x, speed * (1 - Math.exp(-10)), speed * 1e-3);
    close(ball.position.x, speed * (20 - 2 * (1 - Math.exp(-10))), speed * 0.05);
  }
});

test('a rising level lifts a sleeping body and a falling one lets it down', () => {
  const w = new World();
  w.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
  const water = createWaterVolume(w, { kind: 'box', min: [-5, 0, -5], max: [5, 0.05, 5], linearDrag: 3 });
  // 0.4 m cube of 500 kg/m³ floats 0.2 m deep, so 5 cm of water leaves it on the floor.
  const box = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), density: 500, position: [0, 0.2, 0] });
  settle(w, [box]);
  close(box.position.y, 0.2, 0.001);
  water.setLevel(1);
  assert.ok(box.awake);
  settle(w, [box]);
  close(box.position.y, 1, 0.001);
  water.setLevel(0.6);
  settle(w, [box]);
  close(box.position.y, 0.6, 0.001);
});

test('setLevel moves a plane, waves and a heightfield surface', () => {
  const field = heightfield(2, 2, new Float32Array(4), 10, 10);
  for (const def of [
    { kind: 'plane' } as const,
    { kind: 'waves', waves: [{ direction: [1, 0], amplitude: 0, wavelength: 4 }] } as const,
    { kind: 'heightfield', field: field.heightfield!, origin: [-5, 0, -5] } as const,
  ]) {
    const w = new World();
    const water = createWaterVolume(w, { ...def, linearDrag: 3 });
    const box = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), density: 250, position: [0, 0.1, 0] });
    settle(w, [box]);
    close(box.position.y, 0.1, 0.001);
    water.setLevel(0.7);
    settle(w, [box]);
    close(box.position.y, 0.8, 0.001);
    assert.equal(water.sample([1, 0.5, 1]).depth.toFixed(6), '0.200000', def.kind);
  }
});

test('a change wakes exactly the sleeping bodies whose water it changes', () => {
  const w = new World();
  w.createBody({ type: 'static', shape: boxShape(40, 1, 40), position: [0, -2.5, 0] });
  const water = createWaterVolume(w, { kind: 'box', min: [-5, -2, -5], max: [5, 0, 5], linearDrag: 3 });
  const floating = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), density: 500, position: [0, 0, 0] });
  const sunk = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), density: 3000, position: [2, -1.8, 0] });
  const outside = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), density: 500, position: [8, -1.8, 0] });
  const above = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), position: [0, 3, 0], type: 'dynamic', gravityScale: 0 });
  const all = [floating, sunk, outside, above];
  const awake = (): boolean[] => all.map(b => b.awake);
  settle(w, all);
  water.setLevel(0);
  water.setFlow(0, 0, 0);
  water.setDrag(3, 1);
  assert.deepEqual(awake(), [false, false, false, false], 'the same values change nothing');
  // The sunk box is as deep in the water as before, so a higher level changes nothing for it.
  water.setLevel(0.3);
  assert.deepEqual(awake(), [true, false, false, false]);
  settle(w, all);
  water.setDrag(2, 1);
  assert.deepEqual(awake(), [true, true, false, false]);
  settle(w, all);
  water.setFlow(0, 0, 0.1);
  assert.deepEqual(awake(), [true, true, false, false]);
  water.setFlow(0, 0, 0);
  settle(w, all);
  water.setLevel(4);
  assert.deepEqual(awake(), [true, false, false, true], 'a level that reaches a body wakes it');
});

test('a level that leaves a body dry raises its exit event', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const water = createWaterVolume(w, { kind: 'plane' });
  const body = w.createBody({ shape: sphereShape(0.2), density: 500 });
  settle(w, [body], 10);
  w.events.clear();
  water.setLevel(-1);
  w.fixedStep();
  assert.deepEqual(Array.from({ length: w.events.count }, (_, i) => [w.events.type[i], w.events.bodyA[i], w.events.water[i]]), [[EVENT_WATER_EXIT, body.id, water.id]]);
});

test('sample reports inside, depth, normal and flow for each kind', () => {
  const w = new World();
  const n = Math.SQRT1_2;
  const plane = createWaterVolume(w, { kind: 'plane', normal: [1, 1, 0], offset: 1, velocity: [1, 2, 3] });
  const out = plane.sample([0, 0, 0]);
  close(out.depth, 1, 1e-12);
  assert.ok(out.inside);
  close(out.normal[0], n, 1e-12);
  assert.deepEqual([...out.flow], [1, 2, 3]);
  assert.equal(plane.sample([2, 2, 0], out), out, 'the given object is filled');
  close(out.depth, 1 - 4 * n, 1e-12);
  assert.ok(!out.inside);

  const box = createWaterVolume(w, { kind: 'box', min: [0, -1, 0], max: [2, 3, 2] });
  const at = (p: number[]): [boolean, number] => { const s = box.sample(p, out); return [s.inside, s.depth]; };
  assert.deepEqual(at([1, 1, 1]), [true, 2]);
  assert.deepEqual(at([1, 4, 1]), [false, -1]);
  assert.deepEqual(at([1, -2, 1]), [false, 5]);
  assert.deepEqual(at([3, 1, 1]), [false, 0]);

  // A ramp rising 1 m over 4 m of x: at x = 1 the surface is at 0.25 and its normal is (−0.25, 1, 0) normalised.
  const ramp = createWaterVolume(w, { kind: 'heightfield', field: heightfield(2, 2, new Float32Array([0, 1, 0, 1]), 4, 4).heightfield! });
  const s = ramp.sample([1, 0, 1], out);
  close(s.depth, 0.25, 1e-6);
  close(s.normal[0], -0.25 / Math.hypot(0.25, 1), 1e-6);
  close(s.normal[1], 1 / Math.hypot(0.25, 1), 1e-6);
  close(ramp.sample([0, 0, 1], out).normal[0], -0.25 / Math.hypot(0.25, 1), 1e-6);
  assert.ok(!ramp.sample([5, -1, 1], out).inside);

  // One wave with no sideways travel, so with θ = kx − ωt + φ the height is a sin θ, the slope
  // a k cos θ and the vertical speed −a ω cos θ.
  const a = 0.2, k = 2 * Math.PI / 4, omega = 2 * Math.PI / 2;
  const sea = createWaterVolume(w, { kind: 'waves', height: 1, waves: [{ direction: [1, 0], amplitude: a, wavelength: 4, period: 2, steepness: 0 }] });
  run(w, 0.25);
  const angle = k * 0.8 - omega * w.time, v: WaterSample = sea.sample([0.8, 0, 0]);
  close(v.depth, 1 + a * Math.sin(angle), 1e-9);
  close(v.flow[1], -a * omega * Math.cos(angle), 1e-9);
  const slope = a * k * Math.cos(angle);
  close(v.normal[0], -slope / Math.hypot(slope, 1), 1e-6);
});

test('submergedOf gives the share of a body that one volume holds', () => {
  const w = new World();
  const low = createWaterVolume(w, { kind: 'plane', offset: -0.1 }), high = createWaterVolume(w, { kind: 'plane', offset: 0.1 });
  const box = w.createBody({ shape: boxShape(0.4, 0.4, 0.4), position: [0, 0, 0] });
  close(low.submergedOf(box), 0.25, 1e-12);
  close(high.submergedOf(box), 0.75, 1e-12);
  // The cap of a quarter radius: h²(3r − h) / 4r³.
  const ball = w.createBody({ shape: sphereShape(1), position: [5, 0.65, 0] });
  close(low.submergedOf(ball), 0.25 ** 2 * 2.75 / 4, 1e-12);
  const floor = w.createBody({ type: 'static', shape: boxShape(1, 1, 1), position: [9, -3, 0] });
  assert.equal(low.submergedOf(floor), 1);
  assert.equal(low.submergedOf(new World().createBody({ shape: sphereShape(1), position: [0, -5, 0] })), 0);
  floor.remove();
  assert.equal(low.submergedOf(floor), 0);
});

test('bad values throw and leave the volume as it was; a removed volume ignores calls', () => {
  const w = new World();
  const water = createWaterVolume(w, { kind: 'box', min: [0, 0, 0], max: [1, 1, 1] });
  const hash = w.hash();
  assert.throws(() => water.setLevel(NaN), /finite/);
  assert.throws(() => water.setLevel(0), /above its min y/);
  assert.throws(() => water.setFlow(0, Infinity, 0), /finite/);
  assert.throws(() => water.setDrag(-1, 1), /linearDrag/);
  assert.throws(() => water.setDrag(1, NaN), /angularDrag/);
  assert.throws(() => water.sample([0, 0]), /sample point/);
  assert.equal(w.hash(), hash);
  water.setLevel(2);
  assert.notEqual(w.hash(), hash, 'the level is world state');
  water.remove();
  const after = w.hash();
  water.setLevel(3);
  water.setFlow(1, 0, 0);
  water.setDrag(2, 2);
  assert.equal(w.hash(), after);
  assert.deepEqual([water.sample([0.5, 0.5, 0.5]).inside, water.sample([0.5, 0.5, 0.5]).depth], [false, 0]);
});

test('snapshots restore a changed level, flow and drag, and the run replays', () => {
  const w = new World();
  const water = createWaterVolume(w, { kind: 'plane' });
  const body = w.createBody({ shape: sphereShape(0.2), density: 500 });
  settle(w, [body], 10);
  const start = w.snapshot();
  const play = (): number[] => {
    water.setLevel(0.5);
    water.setFlow(0.3, 0, 0);
    water.setDrag(2, 2);
    return Array.from({ length: 90 }, () => { w.fixedStep(); return w.hash(); });
  };
  const first = play();
  w.restore(start);
  assert.equal(water.sample([0, 0, 0]).depth, 0);
  assert.deepEqual(play(), first);
});
