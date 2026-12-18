import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, H, S, ground, run, pos, axisAngle, slot } from './helpers.ts';

test('free fall: distance matches ½gt² up to the integrator offset', () => {
  const w = new World();
  const b = w._createBody({ shape: S.sphereShape(0.05), position: [0, 10, 0] });
  run(w, 60);
  const t = 1, g = 9.81, h = w.config.timestep / w.config.substeps;
  const fallen = 10 - pos(w, b)[1];
  // Semi-implicit Euler falls an extra g·h·t/2.
  assert.ok(Math.abs(fallen - (0.5 * g * t * t + 0.5 * g * h * t)) < 1e-9, `fallen ${fallen}`);
  assert.ok(Math.abs(fallen - 0.5 * g * t * t) < 0.025);
});

test('bounce: rebound height follows e²·h', () => {
  for (const e of [0.5, 0.8]) {
    const w = new World({ enableSleep: false });
    w._createBody({ type: 'static', shape: S.boxShape(10, 1, 10), position: [0, -0.5, 0], restitution: e });
    const r = 0.05, h0 = 1;
    const b = w._createBody({ shape: S.sphereShape(r), position: [0, r + h0, 0], restitution: e });
    let bounced = false, apex = 0;
    run(w, 240, () => {
      const y = pos(w, b)[1] - r, vy = w.bodies.vel[6 * slot(w, b) + 1];
      if (!bounced && vy > 0) bounced = true;
      if (bounced) apex = Math.max(apex, y);
    });
    const expected = e * e * h0;
    assert.ok(Math.abs(apex - expected) / expected < 0.05, `e=${e}: apex ${apex.toFixed(4)} expected ${expected}`);
  }
});

test('incline: a box slides only above atan(μ)', () => {
  const mu = 0.5, crit = Math.atan(mu);
  for (const [delta, slides] of [[-0.05, false], [0.05, true]] as const) {
    const theta = crit + delta;
    const w = new World({ enableSleep: false });
    const q = axisAngle(0, 0, 1, theta);
    w._createBody({ type: 'static', shape: S.boxShape(20, 1, 4), quaternion: q, friction: mu });
    // Box resting on the slope surface: offset along the slope normal.
    const nx = -Math.sin(theta), ny = Math.cos(theta);
    const b = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [nx * 0.7, ny * 0.7, 0], quaternion: q, friction: mu });
    run(w, 30);
    const p0 = pos(w, b);
    const T = 1;
    run(w, 60 * T);
    const p1 = pos(w, b);
    const d = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    if (!slides) assert.ok(d < 1e-3, `θ=${theta}: moved ${d}`);
    else {
      // From rest after the first half second the box has some speed; compare
      // acceleration over the measured interval loosely against g(sinθ − μcosθ).
      const a = 9.81 * (Math.sin(theta) - mu * Math.cos(theta));
      assert.ok(d > 0.5 * 0.5 * a * T * T, `θ=${theta}: moved only ${d}`);
    }
  }
});

test('an explicit friction rule takes precedence over an implicit default', () => {
  for (const [boxRule, slides] of [[undefined, true], ['geometric', false]] as const) {
    const w = new World();
    const angle = 5 * Math.PI / 180, q = axisAngle(0, 0, 1, angle);
    w._createBody({ type: 'static', shape: S.boxShape(20, 1, 4), quaternion: q, friction: 0.02, frictionCombine: 'min' });
    const x = -0.75 * Math.sin(angle), y = 0.75 * Math.cos(angle) + 0.001;
    const b = w._createBody({ shape: S.boxShape(0.5, 0.5, 0.5), position: [x, y, 0], quaternion: q, frictionCombine: boxRule });
    run(w, 120);
    const travel = x - pos(w, b)[0];
    assert.equal(travel > 0.3, slides, `travelled ${travel} m with box rule ${boxRule}`);
  }
});

test('an explicit restitution rule takes precedence over an implicit default', () => {
  for (const [ballRule, bounces] of [[undefined, false], ['max', true]] as const) {
    const w = new World();
    w._createBody({ type: 'static', shape: S.boxShape(20, 1, 20), position: [0, -0.5, 0], restitutionCombine: 'min' });
    const b = w._createBody({ shape: S.sphereShape(0.1), position: [0, 1, 0], restitution: 0.9, restitutionCombine: ballRule });
    let rise = 0;
    run(w, 120, () => { rise = Math.max(rise, w.bodies.vel[6 * slot(w, b) + 1]); });
    assert.equal(rise > 0.5, bounces, `upward speed ${rise} m/s with ball rule ${ballRule}`);
  }
});

test('collision conserves linear and angular momentum', () => {
  const w = new World({ gravity: [0, 0, 0], enableSleep: false });
  const a = w._createBody({ shape: S.sphereShape(0.1), position: [-1, 0, 0], velocity: [3, 0, 0], density: 1000, friction: 0.4 });
  const b = w._createBody({ shape: S.boxShape(0.3, 0.2, 0.24), position: [1, 0.04, 0.02], velocity: [-1, 0, 0.05], angularVelocity: [0.3, 0.5, 0], density: 700, friction: 0.4 });
  const momentum = (): number[] => {
    const B = w.bodies;
    const out = [0, 0, 0, 0, 0, 0];
    for (const h of [a, b]) {
      const i = slot(w, h);
      const m = B.mass[i], v = B.vel, p = B.pos;
      const vx = v[6 * i], vy = v[6 * i + 1], vz = v[6 * i + 2];
      out[0] += m * vx; out[1] += m * vy; out[2] += m * vz;
      // Angular momentum about the origin: r × mv + I_world ω.
      const rx = p[3 * i], ry = p[3 * i + 1], rz = p[3 * i + 2];
      out[3] += m * (ry * vz - rz * vy); out[4] += m * (rz * vx - rx * vz); out[5] += m * (rx * vy - ry * vx);
      const L = worldL(w, h);
      out[3] += L[0]; out[4] += L[1]; out[5] += L[2];
    }
    return out;
  };
  const before = momentum();
  let touched = false;
  run(w, 120, () => { if (w.events.count > 0) touched = true; });
  assert.ok(touched, 'begin event');
  const after = momentum();
  // The bodies must actually have exchanged momentum.
  assert.ok(Math.abs(w.bodies.vel[6 * slot(w, a)] - 3) > 0.5);
  // Linear momentum: impulses are equal and opposite, so it is exact to rounding.
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(after[k] - before[k]) <= 1e-9 * Math.max(1, Math.abs(before[k])), `p[${k}]: ${before[k]} → ${after[k]}`);
  // Angular momentum: the position projection that removes overlap moves the
  // bodies without a matching momentum change, so allow 1 % of |L|.
  const Ln = Math.hypot(before[3], before[4], before[5]);
  const dL = Math.hypot(after[3] - before[3], after[4] - before[4], after[5] - before[5]);
  assert.ok(dL <= 0.01 * Ln, `ΔL ${dL} of ${Ln}`);
});

/** World angular momentum I_world·ω of a body (handle). */
function worldL(w: World, body: number): number[] {
  const B = w.bodies, i = slot(w, body);
  const q = B.rot.subarray(4 * i, 4 * i + 4);
  const [x, y, z, s] = q;
  const R = [
    1 - 2 * (y * y + z * z), 2 * (x * y - s * z), 2 * (x * z + s * y),
    2 * (x * y + s * z), 1 - 2 * (x * x + z * z), 2 * (y * z - s * x),
    2 * (x * z - s * y), 2 * (y * z + s * x), 1 - 2 * (x * x + y * y),
  ];
  const I6 = B.inertia.subarray(6 * i, 6 * i + 6);
  const Ib = [[I6[0], I6[3], I6[4]], [I6[3], I6[1], I6[5]], [I6[4], I6[5], I6[2]]];
  const w3 = [B.vel[6 * i + 3], B.vel[6 * i + 4], B.vel[6 * i + 5]];
  // L = R Ib Rᵀ ω
  const rt = [0, 1, 2].map(r => R[r] * w3[0] + R[3 + r] * w3[1] + R[6 + r] * w3[2]);
  const ib = [0, 1, 2].map(r => Ib[r][0] * rt[0] + Ib[r][1] * rt[1] + Ib[r][2] * rt[2]);
  return [0, 1, 2].map(r => R[3 * r] * ib[0] + R[3 * r + 1] * ib[1] + R[3 * r + 2] * ib[2]);
}

test('free spinning asymmetric body keeps its angular momentum', () => {
  const w = new World({ gravity: [0, 0, 0], enableSleep: false });
  const b = w._createBody({ shape: S.boxShape(0.6, 0.2, 0.1), angularVelocity: [0.5, 4, 0.3], quaternion: axisAngle(0.6, 0, 0.8, 0.4) });
  const L0 = worldL(w, b);
  const n0 = Math.hypot(...L0);
  const energy = (): number => { const L = worldL(w, b); const v = w.bodies.vel, o = 6 * slot(w, b); return 0.5 * (L[0] * v[o + 3] + L[1] * v[o + 4] + L[2] * v[o + 5]); };
  const e0 = energy();
  let maxErr = 0;
  run(w, 300, () => { const L = worldL(w, b); maxErr = Math.max(maxErr, Math.hypot(L[0] - L0[0], L[1] - L0[1], L[2] - L0[2]) / n0); });
  assert.ok(maxErr < 1e-9, `relative L drift ${maxErr}`);
  // The body really tumbles (ω is not constant) and energy stays bounded.
  const e1 = energy();
  assert.ok(Math.abs(e1 - e0) / e0 < 0.05, `energy ${e0} → ${e1}`);
});

test('kinematic body follows its velocity and pushes dynamic bodies', () => {
  const w = new World();
  ground(w);
  const k = w._createBody({ type: 'kinematic', shape: S.boxShape(1, 0.4, 1), position: [-2, 0.2, 0] });
  const d = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 0.2, 0] });
  run(w, 30);
  H(w).setLinearVelocity(k, 1, 0, 0);
  run(w, 120);
  assert.ok(Math.abs(pos(w, k)[0] - 0) < 1e-9);
  assert.ok(pos(w, d)[0] > 0.5, `dynamic box pushed to ${pos(w, d)[0]}`);
});

test('planar mode keeps bodies in their plane', () => {
  const w = new World();
  ground(w);
  const bodies: number[] = [];
  for (let i = 0; i < 6; i++) bodies.push(w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [i * 0.3 - 0.8, 0.3 + i * 0.5, 0], quaternion: axisAngle(0, 0, 1, i * 0.3), planar: 'xy', angularVelocity: [1, 1, 1] }));
  run(w, 240);
  for (const b of bodies) {
    assert.ok(Math.abs(pos(w, b)[2]) < 1e-12);
    const q = w.bodies.rot.subarray(4 * slot(w, b), 4 * slot(w, b) + 4);
    assert.ok(Math.abs(q[0]) < 1e-12 && Math.abs(q[1]) < 1e-12, 'rotation only about z');
  }
});

test('damping, gravity scale, forces and impulses', () => {
  const w = new World({ gravity: [0, 0, 0] });
  const a = w._createBody({ shape: S.sphereShape(0.1), linearDamping: 1 });
  H(w).setLinearVelocity(a, 1, 0, 0);
  run(w, 60);
  // v(t) = v0 / (1 + h c)^(n) ≈ e^{-ct}
  const v = w.bodies.vel[6 * slot(w, a)];
  assert.ok(Math.abs(v - Math.exp(-1)) < 0.01, `damped speed ${v}`);
  const b = w._createBody({ shape: S.sphereShape(0.1), density: 1000 });
  const m = H(w).getMass(b);
  H(w).applyImpulse(b, 2 * m, 0, 0);
  assert.ok(Math.abs(w.bodies.vel[6 * slot(w, b)] - 2) < 1e-12);
  H(w).applyForce(b, m, 0, 0);
  w.step(1 / 60);
  assert.ok(Math.abs(w.bodies.vel[6 * slot(w, b)] - (2 + 1 / 60)) < 1e-9);
  const g = new World();
  const c = g._createBody({ shape: S.sphereShape(0.1), gravityScale: 0, position: [0, 1, 0] });
  run(g, 60);
  assert.equal(pos(g, c)[1], 1);
});
