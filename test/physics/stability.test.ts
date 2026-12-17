import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, H, S, ground, table, run, pos, upY, speed, discStack, axisAngle, DISC_H, DISC_R } from './helpers.ts';

test('a resting box comes to zero velocity and sleeps', () => {
  const w = new World();
  ground(w);
  const b = w._createBody({ shape: S.boxShape(1, 1, 1), position: [0, 0.6, 0] });
  let slept = -1;
  run(w, 300, i => { if (slept < 0 && !H(w).isAwake(b)) slept = i; });
  assert.ok(slept > 0 && slept < 120, `slept at step ${slept}`);
  assert.equal(speed(w, b), 0);
  assert.ok(Math.abs(pos(w, b)[1] - 0.5) < 1e-3);
});

test('a stack of 10 boxes stays in place for 10 s', () => {
  const w = new World({ enableSleep: false });
  ground(w);
  const bs: number[] = [];
  for (let i = 0; i < 10; i++) bs.push(w._createBody({ shape: S.boxShape(1, 1, 1), position: [0, 0.5 + i, 0] }));
  run(w, 600);
  bs.forEach((b, i) => {
    const p = pos(w, b);
    assert.ok(Math.hypot(p[0], p[2]) < 0.005, `box ${i} drifted ${Math.hypot(p[0], p[2])}`);
    assert.ok(Math.abs(p[1] - (0.5 + i)) < 0.005, `box ${i} height ${p[1]}`);
    assert.ok(upY(w, b) > 0.9999);
  });
});

test('a stack of 20 discs (r 19.5 mm, h 3.3 mm, 11.5 g) stays standing and falls asleep', () => {
  const w = new World();
  table(w);
  const discs = discStack(w, 20);
  let slept = -1;
  run(w, 600, i => { if (slept < 0 && discs.every(c => !H(w).isAwake(c))) slept = i; });
  assert.ok(slept > 0, 'the stack never slept');
  const top = pos(w, discs[19]);
  assert.ok(Math.hypot(top[0], top[2]) < 0.5e-3, `top disc moved ${Math.hypot(top[0], top[2])} m sideways`);
  const nominal = DISC_H + 19 * 2 * DISC_H;
  assert.ok(nominal - top[1] < 3e-3, `stack sagged ${(nominal - top[1]) * 1e3} mm`);
  for (const c of discs) assert.ok(upY(w, c) > 0.9999, 'disc tilted');
});

test('discs poured on a stack keep it standing', () => {
  const w = new World();
  table(w);
  const discs = discStack(w, 10);
  run(w, 60);
  // Drop five more discs onto the stack, one every quarter second.
  const disc = S.cylinderShape(DISC_R, 2 * DISC_H);
  for (let i = 0; i < 5; i++) {
    discs.push(w._createBody({ shape: disc, mass: 0.0115, position: [0.002 * (i - 2), 0.05 + 0.01 * i, 0.001 * i], friction: 0.5 }));
    run(w, 15);
  }
  run(w, 300);
  for (const c of discs) {
    const p = pos(w, c);
    assert.ok(Math.hypot(p[0], p[2]) < 0.01, `disc at ${p}`);
  }
});

test('a coin dropped on its edge comes to rest', () => {
  for (const tilt of [0, 0.15]) {
    const w = new World();
    table(w, 0.01);
    const coin = S.cylinderShape(0.012, 0.002);
    const b = w._createBody({ shape: coin, density: 8900, position: [0, 0.03, 0], quaternion: axisAngle(1, 0, 0, Math.PI / 2 - tilt), rollingResistance: 0.0005 });
    let slept = -1;
    run(w, 900, i => { if (slept < 0 && !H(w).isAwake(b)) slept = i; });
    assert.ok(slept > 0, `tilt ${tilt}: coin never came to rest`);
    const p = pos(w, b);
    // Upright on its rim or flat on a face, above the table either way.
    assert.ok(p[1] > 0.0009 && p[1] < 0.0125, `tilt ${tilt}: height ${p[1]}`);
    if (tilt > 0) assert.ok(Math.abs(upY(w, b)) > 0.99, `tilted coin should fall flat, up·y = ${upY(w, b)}`);
  }
});

test('a pyramid of 55 boxes holds', () => {
  const w = new World();
  ground(w);
  const box = S.boxShape(1, 1, 1);
  const bs: number[] = [], start: number[][] = [];
  for (let row = 0; row < 10; row++) for (let i = 0; i < 10 - row; i++) {
    const p = [(i - (9 - row) / 2) * 1.0, 0.5 + row, 0];
    bs.push(w._createBody({ shape: box, position: p }));
    start.push(p);
  }
  assert.equal(bs.length, 55);
  let slept = -1;
  run(w, 600, i => { if (slept < 0 && bs.every(b => !H(w).isAwake(b))) slept = i; });
  let worst = 0;
  bs.forEach((b, i) => { const p = pos(w, b); worst = Math.max(worst, Math.hypot(p[0] - start[i][0], p[1] - start[i][1], p[2] - start[i][2])); });
  assert.ok(worst < 0.01, `a box moved ${worst} m`);
  assert.ok(slept > 0, 'pyramid never slept');
});

test('continuous collision: a 4 cm coin at 10 m/s does not pass a 2 cm table', () => {
  for (const tilt of [0, 0.6, Math.PI / 2]) {
    const w = new World();
    w._createBody({ type: 'static', shape: S.boxShape(6, 0.02, 6), position: [0, -0.01, 0] });
    const b = w._createBody({ shape: S.cylinderShape(0.02, 0.003), position: [0, 0.3, 0], quaternion: axisAngle(1, 0, 0, tilt), velocity: [0.5, -10, 0], angularVelocity: [3, 20, 1], ccd: true });
    let minY = Infinity;
    run(w, 180, () => { minY = Math.min(minY, pos(w, b)[1]); });
    // Lowest centre height is the half thickness (lying flat) minus slop.
    assert.ok(minY > 0.0015 - 0.0005, `tilt ${tilt}: coin reached y = ${minY}`);
    assert.ok(pos(w, b)[1] > 0, 'coin ends on top of the table');
  }
});

test('a fast small sphere stays above a thin static plate without ccd thanks to speculative contacts', () => {
  const w = new World();
  w._createBody({ type: 'static', shape: S.boxShape(1, 0.01, 1), position: [0, -0.005, 0] });
  const b = w._createBody({ shape: S.sphereShape(0.01), position: [0, 0.5, 0], velocity: [0, -20, 0] });
  let minY = Infinity;
  run(w, 120, () => { minY = Math.min(minY, pos(w, b)[1]); });
  assert.ok(minY > 0.005, `sphere reached ${minY}`);
});
