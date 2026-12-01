// The CPU mirror of the particle shader's arithmetic (shaders/particles.wgsl.ts, PARTICLE_MOTION_WGSL): the seed's
// random chain and the closed-form motion, in double precision. The sorted kinds use it to find where their
// particles are (ARCHITECTURE §18: the CPU sorts only emitters that ask), the live count uses the lifetime, and the
// tests compare it with the WGSL translated to JavaScript and with a numerical integration of the same physics.

/** PCG hash (Jarcho, Olano 2020), as the shader's pcg(): exact in u32 arithmetic. */
export function pcg(v: number): number {
  const state = (Math.imul(v >>> 0, 747796405) + 2891336453) >>> 0;
  const word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
  return ((word >>> 22) ^ word) >>> 0;
}

/** A uniform number in [0, 1) from the top 24 bits of a hash, as the shader's unit(): exact in f32. */
export function unit(h: number): number {
  return (h >>> 8) / 16777216;
}

/** Ground handling, the shader's GROUND constant. */
export const GROUND_NONE = 0;
export const GROUND_KILL = 1;
export const GROUND_BOUNCE = 2;

/** What the motion of a kind depends on (src/fx/particle-kinds.ts fills it from the description). */
export interface MotionParams {
  /** Acceleration (m/s²). */
  readonly gx: number;
  readonly gy: number;
  readonly gz: number;
  /** Linear drag (1/s); 0: none. */
  readonly drag: number;
  /** GROUND_NONE, GROUND_KILL or GROUND_BOUNCE. */
  readonly ground: number;
  readonly height: number;
  /** Bounce: share of the vertical speed kept (≤ 0.95) and of the horizontal speed kept per bounce (≤ 1). */
  readonly restitution: number;
  readonly friction: number;
  /** Turbulence amplitude (m) and angular frequency (rad/s); amplitude 0: none. */
  readonly turbulence: number;
  readonly turbulenceFrequency: number;
}

/**
 * The scratch particleMotionIo reads and writes (MOTION_IO floats): in [7] the age, [8] the sixth hash of the seed
 * (turbulence phases), [9–11] the start position, [12–14] the start velocity; out [0–2] the position, [3–5] the
 * velocity, [6] 1 when alive. [15] is its own. Everything goes through the array, so a call passes no number that V8
 * would box when it does not inline the call (the sorted kinds call it per particle per frame).
 */
export const MOTION_IO = 16;
/** Output floats of particleMotion: position, velocity, alive. */
export const MOTION_FLOATS = 7;

/** Free flight from io[9–14] at the age io[ti] into io[0–5] (the shader's flight with dragShares). */
function flightIo(io: Float64Array, m: MotionParams, ti: number): void {
  const t = io[ti], px = io[9], py = io[10], pz = io[11], vx = io[12], vy = io[13], vz = io[14];
  const k = m.drag;
  if (k > 0) {
    const x = k * t;
    let s: number, r: number;
    if (x < 0.5) {
      r = 0.5 - x * (1 / 6 - x * (1 / 24 - x * (1 / 120 - x * (1 / 720 - x * (1 / 5040 - x * (1 / 40320
        - x * (1 / 362880 - x * (1 / 3628800 - x * (1 / 39916800 - x * (1 / 479001600 - x * (1 / 6227020800)))))))))));
      s = 1 - x * r;
    } else {
      s = (1 - Math.exp(-x)) / x;
      r = (1 - s) / x;
    }
    const ts = t * s, ttr = t * t * r, e = Math.exp(-x);
    io[0] = px + vx * ts + m.gx * ttr; io[1] = py + vy * ts + m.gy * ttr; io[2] = pz + vz * ts + m.gz * ttr;
    io[3] = vx * e + m.gx * ts; io[4] = vy * e + m.gy * ts; io[5] = vz * e + m.gz * ts;
  } else {
    const h = 0.5 * t * t;
    io[0] = px + vx * t + m.gx * h; io[1] = py + vy * t + m.gy * h; io[2] = pz + vz * t + m.gz * h;
    io[3] = vx + m.gx * t; io[4] = vy + m.gy * t; io[5] = vz + m.gz * t;
  }
}

/** The bounce of the shader's bounce(): io[0–5] hold the free flight at io[7] on entry. */
function bounceIo(io: Float64Array, m: MotionParams): void {
  const t = io[7], py = io[10], vy = io[13];
  const h = m.height, e = m.restitution, mu = m.friction, G = -m.gy;
  const y0 = py - h;
  if (y0 < 0) return;
  let t1 = Infinity;
  if (G > 0) t1 = (vy + Math.sqrt(Math.max(vy * vy + 2 * G * y0, 0))) / G;
  else if (vy < 0) t1 = y0 / -vy;
  if (t < t1) return;
  io[15] = t1;
  flightIo(io, m, 15);
  const u0 = -io[4], hx = io[3], hz = io[5];
  const tau = t - t1;
  let x = io[0], z = io[2], y = h, ux = 0, uy = 0, uz = 0;
  if (G <= 0) {
    x += hx * mu * tau; z += hz * mu * tau;
    y = h + e * u0 * tau;
    ux = hx * mu; uy = e * u0; uz = hz * mu;
  } else {
    const T1 = 2 * e * u0 / G;
    const q = 1 - tau * (1 - e) / Math.max(T1, 1e-30);
    const me = mu * e;
    if (e < 1e-3 || T1 < 1e-6) {
      // It stays where it landed.
    } else if (q <= 0) {
      const d = mu * T1 / (1 - me);
      x += hx * d; z += hz * d;
    } else {
      const n = Math.floor(Math.log(q) / Math.log(e));
      const en = Math.pow(e, n);
      const s = tau - T1 * (1 - en) / (1 - e);
      const u = u0 * e * en;
      const done = (1 - Math.pow(me, n)) / (1 - me);
      const mun1 = Math.pow(mu, n + 1);
      const d = mu * T1 * done + mun1 * s;
      x += hx * d; z += hz * d;
      y = h + u * s - 0.5 * G * s * s;
      ux = hx * mun1; uy = u - G * s; uz = hz * mun1;
    }
  }
  io[0] = x; io[1] = Math.max(y, h); io[2] = z;
  io[3] = ux; io[4] = uy; io[5] = uz;
}

/** The shader's particleMotion on the scratch `io` (MOTION_IO). Allocation-free. */
export function particleMotionIo(io: Float64Array, m: MotionParams): Float64Array {
  flightIo(io, m, 7);
  io[6] = 1;
  if (m.ground === GROUND_BOUNCE) bounceIo(io, m);
  if (m.ground === GROUND_KILL && io[1] < m.height) io[6] = 0;
  if (m.turbulence > 0) {
    // h6 = pcg(h5), h7 = pcg(h6), written out: a call V8 does not inline would box the u32 it is passed.
    const t = io[7], h5 = io[8] >>> 0;
    let state = (Math.imul(h5, 747796405) + 2891336453) >>> 0;
    let word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
    const h6 = ((word >>> 22) ^ word) >>> 0;
    state = (Math.imul(h6, 747796405) + 2891336453) >>> 0;
    word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
    const h7 = ((word >>> 22) ^ word) >>> 0;
    const a = m.turbulence, w = m.turbulenceFrequency, tau = 6.2831853;
    const p0 = tau * ((h5 >>> 8) / 16777216), p1 = tau * ((h6 >>> 8) / 16777216), p2 = tau * ((h7 >>> 8) / 16777216);
    io[0] += a * (Math.sin(w * t + p0) - Math.sin(p0));
    io[1] += a * (Math.sin(w * t + p1) - Math.sin(p1));
    io[2] += a * (Math.sin(w * t + p2) - Math.sin(p2));
    io[3] += a * w * Math.cos(w * t + p0);
    io[4] += a * w * Math.cos(w * t + p1);
    io[5] += a * w * Math.cos(w * t + p2);
  }
  return io;
}

/**
 * Where a particle spawned at p with velocity v is at age t (the shader's particleMotion): `out` (MOTION_IO floats)
 * gets position, velocity and whether it is alive in its first MOTION_FLOATS. h5 is the sixth hash of its seed.
 */
export function particleMotion(
  out: Float64Array, m: MotionParams, px: number, py: number, pz: number, vx: number, vy: number, vz: number, t: number, h5: number,
): Float64Array {
  out[7] = t; out[8] = h5;
  out[9] = px; out[10] = py; out[11] = pz; out[12] = vx; out[13] = vy; out[14] = vz;
  return particleMotionIo(out, m);
}

/** The seed's hashes h0 … h5, as the vertex shader chains them (h0 lifetime, h1 size, h2 rotation, h3 spin, h4 first frame, h5 turbulence). */
export function seedHashes(out: Uint32Array, seed: number): Uint32Array {
  let h = seed >>> 0;
  for (let i = 0; i < 6; i++) { h = pcg(h); out[i] = h; }
  return out;
}

/** A particle's lifetime from its seed: lifeMin + range × unit(h0). */
export function lifeOf(seed: number, lifeMin: number, lifeRange: number): number {
  return lifeMin + lifeRange * unit(pcg(seed));
}
