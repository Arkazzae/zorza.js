// Particle motion (ARCHITECTURE §18): the closed form of the CPU mirror (src/fx/particle-motion.ts) against a
// numerical integration of the same physics (gravity and linear drag by RK4, bounces simulated hop by hop), and the
// shader's own text (shaders/particles.wgsl.ts PARTICLE_MOTION_WGSL, interpreted in float32) against the mirror; the
// seed's hash chain bit for bit; the velocity the billboards align to against the derivative of the position.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GROUND_BOUNCE, GROUND_KILL, GROUND_NONE, MOTION_IO, particleMotion, pcg, unit, type MotionParams } from '../../src/fx/particle-motion.ts';
import { PARTICLE_MOTION_WGSL } from '../../shaders/particles.wgsl.ts';
import { interpretWgsl, u32, type Value } from './wgsl-eval.ts';

let seed = 20261201;
const rand = (lo: number, hi: number): number => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return lo + ((seed + 0.5) / 2 ** 32) * (hi - lo);
};

function params(p: Partial<MotionParams>): MotionParams {
  return { gx: 0, gy: 0, gz: 0, drag: 0, ground: GROUND_NONE, height: 0, restitution: 0, friction: 0, turbulence: 0, turbulenceFrequency: 0, ...p };
}

/** RK4 of v' = g − k·v, x' = v from (p, v) over t in steps of at most h. */
function integrate(m: MotionParams, p: number[], v: number[], t: number, h = 1e-4): { pos: number[]; vel: number[] } {
  const g = [m.gx, m.gy, m.gz], k = m.drag;
  const x = p.slice(), u = v.slice();
  const n = Math.max(1, Math.ceil(t / h)), dt = t / n;
  const acc = (w: number[]): number[] => w.map((wi, i) => g[i] - k * wi);
  for (let s = 0; s < n; s++) {
    const a1 = acc(u), v1 = u.slice();
    const u2 = u.map((ui, i) => ui + 0.5 * dt * a1[i]), a2 = acc(u2);
    const u3 = u.map((ui, i) => ui + 0.5 * dt * a2[i]), a3 = acc(u3);
    const u4 = u.map((ui, i) => ui + dt * a3[i]), a4 = acc(u4);
    for (let i = 0; i < 3; i++) {
      x[i] += (dt / 6) * (v1[i] + 2 * u2[i] + 2 * u3[i] + u4[i]);
      u[i] += (dt / 6) * (a1[i] + 2 * a2[i] + 2 * a3[i] + a4[i]);
    }
  }
  return { pos: x, vel: u };
}

/** Bounces simulated one hop at a time (drag 0: each hop is a parabola), until the hops are shorter than 1e-12 s. */
function simulateBounces(m: MotionParams, p: number[], v: number[], t: number): { pos: number[]; vel: number[] } {
  const g = [m.gx, m.gy, m.gz];
  let x = p.slice(), u = v.slice(), left = t, first = true;
  for (let hop = 0; hop < 10000; hop++) {
    // Time to the next landing on y = height from (x, u).
    const y0 = x[1] - m.height, G = -g[1];
    let land: number;
    if (G > 0) land = (u[1] + Math.sqrt(Math.max(0, u[1] * u[1] + 2 * G * y0))) / G;
    else land = u[1] < 0 ? y0 / -u[1] : Infinity;
    if (!first && land < 1e-12) return { pos: [x[0], m.height, x[2]], vel: [0, 0, 0] };
    if (left < land) {
      // Between bounces the horizontal acceleration is the closed form's only before the first landing (documented).
      const gh = first ? g : [0, g[1], 0];
      return {
        pos: x.map((xi, i) => xi + u[i] * left + 0.5 * gh[i] * left * left),
        vel: u.map((ui, i) => ui + gh[i] * left),
      };
    }
    const gh = first ? g : [0, g[1], 0];
    x = x.map((xi, i) => xi + u[i] * land + 0.5 * gh[i] * land * land);
    u = u.map((ui, i) => ui + gh[i] * land);
    x[1] = m.height;
    u = [u[0] * m.friction, -u[1] * m.restitution, u[2] * m.friction];
    left -= land;
    first = false;
    if (m.restitution < 1e-3) return { pos: [x[0], m.height, x[2]], vel: [0, 0, 0] };
  }
  return { pos: [x[0], m.height, x[2]], vel: [0, 0, 0] };
}

const io = new Float64Array(MOTION_IO);
const at = (m: MotionParams, p: number[], v: number[], t: number, h5 = 0): { pos: number[]; vel: number[]; alive: boolean } => {
  particleMotion(io, m, p[0], p[1], p[2], v[0], v[1], v[2], t, h5);
  return { pos: [io[0], io[1], io[2]], vel: [io[3], io[4], io[5]], alive: io[6] === 1 };
};
const distance = (a: number[], b: number[]): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

test('free flight and linear drag: the closed form against RK4', () => {
  let worst = 0, worstVel = 0;
  for (let c = 0; c < 200; c++) {
    const m = params({ gx: rand(-2, 2), gy: rand(-12, 3), gz: rand(-2, 2), drag: c % 4 === 0 ? 0 : rand(0, 4) });
    const p = [rand(-5, 5), rand(0, 5), rand(-5, 5)], v = [rand(-8, 8), rand(-3, 12), rand(-8, 8)], t = rand(0, 4);
    const ref = integrate(m, p, v, t), got = at(m, p, v, t);
    worst = Math.max(worst, distance(ref.pos, got.pos));
    worstVel = Math.max(worstVel, distance(ref.vel, got.vel));
    assert.ok(got.alive);
  }
  assert.ok(worst < 1e-9, `position ${worst} m from RK4`);
  assert.ok(worstVel < 1e-9, `velocity ${worstVel} m/s from RK4`);
});

test('drag near 0: the series branch meets the exact form and the drag-free parabola', () => {
  const p = [0, 1, 0], v = [3, 5, -2];
  for (const x of [1e-6, 0.3, 0.499999, 0.5, 0.500001, 2]) {
    // k·t on either side of the branch at 0.5.
    const k = 2, t = x / k;
    const m = params({ gy: -9.81, drag: k });
    const exact = integrate(m, p, v, t, 1e-6);
    const d = distance(at(m, p, v, t).pos, exact.pos);
    assert.ok(d < 1e-11, `k·t = ${x}: ${d} m`);
  }
  // A drag of 1e-9 is the parabola to within its effect (the form never divides by the drag).
  const free = at(params({ gy: -9.81 }), p, v, 2), tiny = at(params({ gy: -9.81, drag: 1e-9 }), p, v, 2);
  assert.ok(distance(free.pos, tiny.pos) < 1e-7);
});

test('bounces on the ground: the geometric series of hops against hop-by-hop simulation, and the rest after them', () => {
  let worst = 0, rested = 0, hopsSeen = 0;
  for (let c = 0; c < 400; c++) {
    const m = params({
      gx: c % 3 === 0 ? rand(-1, 1) : 0, gy: rand(-15, -2), gz: 0, ground: GROUND_BOUNCE, height: rand(-1, 1),
      restitution: c % 10 === 0 ? 0 : rand(0.05, 0.95), friction: c % 7 === 0 ? 0 : rand(0, 1),
    });
    const p = [rand(-3, 3), m.height + rand(0, 4), rand(-3, 3)], v = [rand(-6, 6), rand(-4, 8), rand(-6, 6)];
    for (const t of [rand(0, 1), rand(0, 3), rand(2, 10), 40]) {
      const ref = simulateBounces(m, p, v, t), got = at(m, p, v, t);
      const d = distance(ref.pos, got.pos);
      worst = Math.max(worst, d);
      assert.ok(d < 1e-6, `case ${c} t ${t}: ${got.pos} vs ${ref.pos}`);
      assert.ok(distance(ref.vel, got.vel) < 1e-5, `case ${c} t ${t}: velocity ${got.vel} vs ${ref.vel}`);
      assert.ok(got.pos[1] >= m.height - 1e-12, 'never below the ground');
      if (Math.hypot(...ref.vel) === 0) { rested++; assert.ok(Math.hypot(...got.vel) < 1e-9); }
      if (got.pos[1] > m.height + 1e-3 && t > 1) hopsSeen++;
    }
  }
  assert.ok(rested > 0 && hopsSeen > 20);
  assert.ok(worst < 1e-6, `worst ${worst} m`);
});

test('without gravity a particle bounces once and leaves the ground in a straight line', () => {
  const m = params({ ground: GROUND_BOUNCE, height: 0, restitution: 0.5, friction: 0.5 });
  const got = at(m, [0, 1, 0], [2, -1, 0], 3);
  // Lands at t = 1 at x = 2, then leaves at (1, 0.5) for 2 s.
  assert.ok(distance(got.pos, [4, 1, 0]) < 1e-12);
  assert.ok(distance(got.vel, [1, 0.5, 0]) < 1e-12);
});

test('a killing ground: alive above it, dead once below', () => {
  const m = params({ gy: -9.81, drag: 0.5, ground: GROUND_KILL, height: 0.2 });
  for (let t = 0; t < 3; t += 0.01) {
    const got = at(m, [0, 1, 0], [0, 2, 0], t);
    assert.equal(got.alive, got.pos[1] >= 0.2);
  }
  assert.equal(at(m, [0, 1, 0], [0, 2, 0], 3).alive, false);
});

test('the velocity is the derivative of the position, so velocity-aligned billboards follow the path', () => {
  const cases: MotionParams[] = [
    params({ gy: -9.81 }), params({ gx: 1, gy: 2, drag: 1.3 }),
    params({ gy: -9.81, ground: GROUND_BOUNCE, restitution: 0.6, friction: 0.8 }),
    params({ gy: 1, drag: 0.4, turbulence: 0.3, turbulenceFrequency: 2 * Math.PI * 0.7 }),
  ];
  for (const m of cases) {
    for (let c = 0; c < 50; c++) {
      const p = [rand(-1, 1), rand(0.5, 3), rand(-1, 1)], v = [rand(-3, 3), rand(-1, 5), rand(-3, 3)], t = rand(0.01, 3), h5 = pcg(c);
      const e = 1e-6;
      const a = at(m, p, v, t - e, h5), b = at(m, p, v, t + e, h5), here = at(m, p, v, t, h5);
      // Skip the instants of a bounce, where the velocity jumps.
      if (Math.abs(a.vel[1] - b.vel[1]) > 0.1) continue;
      const d = [0, 1, 2].map(i => (b.pos[i] - a.pos[i]) / (2 * e));
      assert.ok(distance(d, here.vel) < 1e-4, `${JSON.stringify(m)} t ${t}: ${d} vs ${here.vel}`);
    }
  }
});

test('the seed hashes: the shader text\'s pcg and unit, interpreted in u32, equal the CPU\'s bit for bit', () => {
  const w = interpretWgsl(PARTICLE_MOTION_WGSL, ['pcg', 'unit'], {});
  for (let i = 0; i < 2000; i++) {
    const x = i < 1000 ? i * 2654435761 >>> 0 : (rand(0, 2 ** 32) >>> 0);
    assert.equal((w.pcg(u32(x)) as { u: number }).u, pcg(x));
    assert.equal(w.unit(u32(pcg(x))), unit(pcg(x)));
  }
  // Published PCG-hash outputs (Jarcho, Olano 2020, the RXS-M-XS variant): pcg(0) and pcg(1).
  assert.equal(pcg(0), 129708002);
  assert.equal(pcg(1), 2831084092);
});

test('the shader\'s motion, interpreted in float32, is the mirror\'s within float32 rounding', () => {
  const vec = (a: number[]): Value => ({ x: Math.fround(a[0]), y: Math.fround(a[1]), z: Math.fround(a[2]) });
  let worst = 0, worstRel = 0;
  const modes: [number, boolean, boolean][] = [[GROUND_NONE, false, false], [GROUND_NONE, true, false], [GROUND_KILL, true, false], [GROUND_BOUNCE, false, false], [GROUND_NONE, true, true], [GROUND_BOUNCE, false, true]];
  // Drag over its whole range, the smallest included: the f32 shader must not lose the motion where k·t is small.
  for (const [ground, drag, turbulence] of modes) {
    for (let c = 0; c < 150; c++) {
      const m = params({
        gx: rand(-1, 1), gy: rand(-12, 2), gz: rand(-1, 1), drag: drag ? (c % 5 === 0 ? 10 ** rand(-9, -2) : rand(0.05, 3)) : 0, ground, height: rand(-0.5, 0.5),
        restitution: rand(0.1, 0.9), friction: rand(0, 1),
        turbulence: turbulence ? rand(0.01, 0.5) : 0, turbulenceFrequency: turbulence ? rand(0.5, 10) : 0,
      });
      const kind = {
        gravity: { x: Math.fround(m.gx), y: Math.fround(m.gy), z: Math.fround(m.gz), w: Math.fround(m.drag) },
        ground: { x: Math.fround(m.height), y: Math.fround(m.restitution), z: Math.fround(m.friction), w: 0 },
        turbulence: { x: Math.fround(m.turbulence), y: Math.fround(m.turbulenceFrequency), z: 0, w: 0 },
      };
      const w = interpretWgsl(PARTICLE_MOTION_WGSL, ['pcg', 'unit', 'dragShares', 'flight', 'bounce', 'particleMotion'], {
        kind: kind as unknown as Value, DRAG: drag, TURBULENCE: turbulence, GROUND: u32(ground),
      });
      const p = [rand(-3, 3), m.height + rand(0.01, 4), rand(-3, 3)].map(Math.fround), v = [rand(-6, 6), rand(-3, 9), rand(-6, 6)].map(Math.fround);
      const t = Math.fround(rand(0, 5)), h5 = pcg(c * 7919 + ground);
      const gpu = w.particleMotion(vec(p), vec(v), t, u32(h5)) as { pos: { x: number; y: number; z: number }; vel: { x: number; y: number; z: number }; alive: boolean };
      // The mirror with the f32 parameters the GPU sees.
      const m32 = params({ ...m, gx: kind.gravity.x, gy: kind.gravity.y, gz: kind.gravity.z, drag: kind.gravity.w, height: kind.ground.x, restitution: kind.ground.y, friction: kind.ground.z, turbulence: kind.turbulence.x, turbulenceFrequency: kind.turbulence.y });
      const cpu = at(m32, p, v, t, h5);
      assert.equal(gpu.alive, cpu.alive, `alive, mode ${ground}/${drag}/${turbulence} case ${c}`);
      const d = distance([gpu.pos.x, gpu.pos.y, gpu.pos.z], cpu.pos);
      const scale = 1 + Math.hypot(...cpu.pos);
      worst = Math.max(worst, d);
      worstRel = Math.max(worstRel, d / scale);
      assert.ok(d / scale < 2e-5, `mode ${ground}/${drag}/${turbulence} case ${c}: ${d} m (${[gpu.pos.x, gpu.pos.y, gpu.pos.z]} vs ${cpu.pos})`);
      const dv = distance([gpu.vel.x, gpu.vel.y, gpu.vel.z], cpu.vel);
      assert.ok(dv / (1 + Math.hypot(...cpu.vel)) < 1e-4, `velocity, mode ${ground}/${drag}/${turbulence} case ${c}: ${dv}`);
    }
  }
  assert.ok(worst > 0, 'float32 rounding is seen');
  // Recorded for the documentation (ARCHITECTURE §18).
  process.stdout.write(`# shader vs mirror: worst ${worst.toExponential(2)} m, ${worstRel.toExponential(2)} relative\n`);
});
