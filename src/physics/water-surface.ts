// Deterministic water-surface sampling in world axes. The surface point
// includes the fluid velocity at its material coordinate.

import { assertFiniteArray, fail } from '../core/assert.ts';
import type { HeightfieldData } from './heightfield.ts';
import { sinCosInto } from './math.ts';

/** One wave of a `waves` water volume. */
export interface GerstnerWave {
  /** Direction of travel on the XZ plane, as [x, z]; normalised. */
  direction: ArrayLike<number>;
  /** Crest height above the mean surface, m, 0 or more. */
  amplitude: number;
  /** Distance from crest to crest, m, above 0. */
  wavelength: number;
  /** Seconds per cycle, above 0. @default the deep-water period, √(2π · wavelength / 9.81) */
  period?: number;
  /** Phase at time 0, rad. @default 0 */
  phase?: number;
  /** Horizontal travel of the surface as a fraction of `amplitude`, 0 or more. @default 0.6 */
  steepness?: number;
}

export const MAX_WAVES = 8, WAVE_STRIDE = 7;
const DIR_X = 0, DIR_Z = 1, AMP = 2, K = 3, FREQ = 4, PHASE = 5, CHOP = 6;

/** Compiles wave parameters before a volume is made live. */
export function compileWaves(waves: readonly GerstnerWave[]): { data: Float64Array; amplitude: number; chop: number } {
  if (waves.length > MAX_WAVES) fail(`physics water: at most ${MAX_WAVES} waves per volume`);
  const data = new Float64Array(WAVE_STRIDE * waves.length);
  let amplitude = 0, slope = 0, chop = 0;
  for (let i = 0; i < waves.length; i++) {
    const w = waves[i], o = i * WAVE_STRIDE;
    assertFiniteArray(w.direction, 2, 'physics water wave direction');
    const x = w.direction[0], z = w.direction[1], length = Math.sqrt(x * x + z * z);
    if (!(length > 0) || !Number.isFinite(length)) fail('physics water: invalid wave direction');
    if (!Number.isFinite(w.amplitude) || w.amplitude < 0) fail('physics water: wave amplitude must be finite and nonnegative');
    if (!(w.wavelength > 0) || !Number.isFinite(w.wavelength)) fail('physics water: wavelength must be finite and positive');
    if (w.period !== undefined && (!(w.period > 0) || !Number.isFinite(w.period))) fail('physics water: wave period must be finite and positive');
    const phase = w.phase ?? 0, steepness = w.steepness ?? 0.6;
    if (!Number.isFinite(phase)) fail('physics water: wave phase must be finite');
    if (!Number.isFinite(steepness) || steepness < 0) fail('physics water: wave steepness must be finite and nonnegative');
    const k = 2 * Math.PI / w.wavelength;
    const omega = w.period === undefined ? Math.sqrt(9.81 * k) : 2 * Math.PI / w.period;
    const horizontal = steepness * w.amplitude;
    if (!Number.isFinite(k) || !Number.isFinite(omega) || !Number.isFinite(horizontal * k)) fail('physics water: wave parameters overflow');
    data[o + DIR_X] = x / length; data[o + DIR_Z] = z / length;
    data[o + AMP] = w.amplitude; data[o + K] = k; data[o + FREQ] = omega;
    data[o + PHASE] = phase; data[o + CHOP] = horizontal;
    amplitude += w.amplitude;
    slope += horizontal * k;
    chop += horizontal;
  }
  if (!Number.isFinite(amplitude) || !Number.isFinite(slope) || !Number.isFinite(chop)) fail('physics water: wave sums overflow');
  // Keep the parametric surface single-valued in world XZ.
  const scale = slope > 0.8 ? 0.8 / slope : 1;
  for (let i = CHOP; i < data.length; i += WAVE_STRIDE) data[i] *= scale;
  return { data, amplitude, chop: chop * scale };
}

/** Query [world x, world z, time, base height, max XZ displacement]. */
export const SURFACE_Y = 0, SURFACE_VX = 1, SURFACE_VY = 2, SURFACE_VZ = 3;
const trig = new Float64Array(2);

export function sampleWaves(
  waves: Float64Array, start: number, end: number, at: Float64Array, out: Float64Array,
): void {
  const x = at[0], z = at[1], t = at[2], maxChop = at[4];
  let px = x, pz = z;
  if (maxChop > 0) {
    // Invert the horizontal displacement with a fixed number of Newton
    // iterations. The undeformed coordinate lies within maxChop of (x, z).
    for (let it = 0; it < 4; it++) {
      let rx = px - x, rz = pz - z, xx = 1, xz = 0, zz = 1;
      for (let o = start; o < end; o += WAVE_STRIDE) {
        const dx = waves[o + DIR_X], dz = waves[o + DIR_Z], k = waves[o + K];
        const chop = waves[o + CHOP];
        if (chop === 0) continue;
        trig[0] = k * (dx * px + dz * pz) - waves[o + FREQ] * t + waves[o + PHASE];
        sinCosInto(trig, 0);
        const horizontal = chop * trig[1], d = -chop * k * trig[0];
        rx += dx * horizontal; rz += dz * horizontal;
        xx += d * dx * dx; xz += d * dx * dz; zz += d * dz * dz;
      }
      if (rx * rx + rz * rz <= 1e-20 * maxChop * maxChop) break;
      const inv = 1 / (xx * zz - xz * xz);
      px = Math.max(x - maxChop, Math.min(x + maxChop, px - (zz * rx - xz * rz) * inv));
      pz = Math.max(z - maxChop, Math.min(z + maxChop, pz - (xx * rz - xz * rx) * inv));
    }
  }
  let height = at[3], u = 0, v = 0, w = 0;
  for (let o = start; o < end; o += WAVE_STRIDE) {
    const dx = waves[o + DIR_X], dz = waves[o + DIR_Z], freq = waves[o + FREQ];
    trig[0] = waves[o + K] * (dx * px + dz * pz) - freq * t + waves[o + PHASE];
    sinCosInto(trig, 0);
    height += waves[o + AMP] * trig[0];
    const horizontal = waves[o + CHOP] * freq * trig[0];
    u += dx * horizontal; w += dz * horizontal;
    v -= waves[o + AMP] * freq * trig[1];
  }
  out[SURFACE_Y] = height;
  out[SURFACE_VX] = u; out[SURFACE_VY] = v; out[SURFACE_VZ] = w;
}

/** Height on the same triangles used by a terrain heightfield. */
export function sampleWaterField(field: HeightfieldData, origin: Float64Array, o: number, at: Float64Array, out: Float64Array): void {
  const x = Math.max(0, Math.min(field.cols - 1, (at[0] - origin[o]) / field.cellX));
  const z = Math.max(0, Math.min(field.rows - 1, (at[1] - origin[o + 2]) / field.cellZ));
  const i = Math.min(field.cols - 2, Math.floor(x)), k = Math.min(field.rows - 2, Math.floor(z));
  const u = x - i, v = z - k, row = k * field.cols + i;
  const h = field.heights, a = h[row], d = h[row + field.cols + 1];
  const middle = u >= v ? h[row + 1] : h[row + field.cols];
  const first = Math.max(u, v), last = Math.min(u, v);
  out[SURFACE_Y] = origin[o + 1] + a + (middle - a) * first + (d - middle) * last;
  out[SURFACE_VX] = 0; out[SURFACE_VY] = 0; out[SURFACE_VZ] = 0;
}

export class SurfaceSampler {
  readonly at = new Float64Array(5);
  readonly result = new Float64Array(4);
  private field: HeightfieldData | null = null;
  private start = 0;
  private end = 0;
  private origin = 0;
  private readonly state: Float64Array;
  private readonly waves: Float64Array;

  constructor(state: Float64Array, waves: Float64Array) {
    this.state = state;
    this.waves = waves;
  }

  useWaves(slot: number, count: number): void {
    this.field = null;
    this.start = slot * MAX_WAVES * WAVE_STRIDE;
    this.end = this.start + count * WAVE_STRIDE;
  }

  useField(field: HeightfieldData, origin: number): void {
    this.field = field;
    this.origin = origin;
  }

  sample(): void {
    if (this.field) sampleWaterField(this.field, this.state, this.origin, this.at, this.result);
    else sampleWaves(this.waves, this.start, this.end, this.at, this.result);
  }
}
