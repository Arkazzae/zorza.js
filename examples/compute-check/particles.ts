// A particle update written twice over the same bytes: WGSL for the compute pass, and f32 arithmetic in JavaScript
// (every operation rounded with Math.fround) as its deterministic CPU counterpart. Gravity, a bounce off y = 0 with
// restitution, and a lifetime after which a particle starts again with values from its own xorshift32 state (Marsaglia,
// "Xorshift RNGs", 2003: shifts 13, 17, 5), so both sides draw the same numbers.

import type { ComputeCpuIn, ComputeFields, ComputeView } from '../../src/compute/index.ts';

export const PARTICLE: ComputeFields = { position: 'vec3f', life: 'f32', velocity: 'vec3f', seed: 'u32' };

export const UPDATE_WGSL: string = /* wgsl */ `
fn next(x: u32) -> u32 {
  var s = x;
  s ^= s << 13u;
  s ^= s >> 17u;
  s ^= s << 5u;
  return s;
}
// 24 bits as a float in [0, 1): exact.
fn unit(x: u32) -> f32 { return f32(x >> 8u) * (1.0 / 16777216.0); }
fn compute(c: ComputeIn) {
  var p = particles[c.index];
  let dt = c.params.dt;
  p.velocity.y = p.velocity.y + c.params.gravity * dt;
  p.position = p.position + p.velocity * dt;
  if (p.position.y < 0.0) {
    p.position.y = -p.position.y;
    p.velocity.y = -p.velocity.y * c.params.restitution;
  }
  p.life = p.life - dt;
  if (p.life <= 0.0) {
    let a = next(p.seed);
    let b = next(a);
    let d = next(b);
    p.seed = d;
    p.position = vec3f(0.0, 1.0, 0.0);
    p.velocity = vec3f(unit(a) * 2.0 - 1.0, unit(b) * 2.0 + 2.0, unit(d) * 2.0 - 1.0);
    p.life = unit(a ^ d) * 2.0 + 0.5;
  }
  particles[c.index] = p;
}
`;

const f = Math.fround;

function next(x: number): number {
  let s = x;
  s = (s ^ (s << 13)) >>> 0;
  s = (s ^ (s >>> 17)) >>> 0;
  return (s ^ (s << 5)) >>> 0;
}

const unit = (x: number): number => (x >>> 8) * (1 / 16777216);

/**
 * One step in place. `contract` leaves a product unrounded until the addition that follows it, as a GPU that fuses the
 * two does (a double holds the product of two f32 exactly): it shows where the GPU's results differ from the CPU's.
 */
export function updateCpu(
  particles: ComputeView, count: number, dt: number, gravity: number, restitution: number, contract = false,
): void {
  const product = (a: number, b: number): number => contract ? a * b : f(a * b);
  const { f32, u32, stride, offsets } = particles;
  const at = offsets.position, v = offsets.velocity, l = offsets.life, s = offsets.seed;
  const fall = product(gravity, dt);
  for (let i = 0; i < count; i++) {
    const o = i * stride;
    const vx = f32[o + v], vz = f32[o + v + 2];
    let vy = f(f32[o + v + 1] + fall);
    const x = f(f32[o + at] + product(vx, dt));
    let y = f(f32[o + at + 1] + product(vy, dt));
    const z = f(f32[o + at + 2] + product(vz, dt));
    if (y < 0) {
      y = -y;
      vy = f(-vy * restitution);
    }
    const life = f(f32[o + l] - dt);
    if (life <= 0) {
      const a = next(u32[o + s]), b = next(a), d = next(b);
      u32[o + s] = d;
      f32[o + at] = 0; f32[o + at + 1] = 1; f32[o + at + 2] = 0;
      f32[o + v] = f(product(unit(a), 2) - 1); f32[o + v + 1] = f(product(unit(b), 2) + 2); f32[o + v + 2] = f(product(unit(d), 2) - 1);
      f32[o + l] = f(product(unit((a ^ d) >>> 0), 2) + 0.5);
    } else {
      f32[o + at] = x; f32[o + at + 1] = y; f32[o + at + 2] = z;
      f32[o + v + 1] = vy;
      f32[o + l] = life;
    }
  }
}

/** The compat function of the update pass. */
export function updatePass(c: ComputeCpuIn): void {
  updateCpu(c.buffers.particles, c.count, c.params.dt[0], c.params.gravity[0], c.params.restitution[0]);
}

/** Seeded initial particles: field values for ComputeBufferDesc.data. */
export function initialParticles(count: number): Record<string, number[]> {
  const position: number[] = [], life: number[] = [], velocity: number[] = [], seed: number[] = [];
  let s = 0x2545f491;
  const draw = (): number => unit(s = next(s));
  for (let i = 0; i < count; i++) {
    position.push(f(draw() * 2 - 1), f(draw() * 2), f(draw() * 2 - 1));
    velocity.push(f(draw() * 2 - 1), f(draw() * 3), f(draw() * 2 - 1));
    life.push(f(draw() * 3 + 0.25));
    seed.push(s = next(s));
  }
  return { position, life, velocity, seed };
}
