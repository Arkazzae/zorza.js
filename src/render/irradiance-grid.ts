import { fail } from '../core/assert.ts';
import { IRRADIANCE_GRID_MAX_PROBES as MAX_PROBES } from '../core/shading-constants.ts';

type Triple = readonly [number, number, number];

/**
 * A regular grid of indirect irradiance at world-space probes.
 * @experimental
 */
export interface IrradianceGridDesc {
  readonly bounds: { readonly min: Triple; readonly max: Triple };
  /** Probe counts per axis. Probes include both ends of each axis. */
  readonly size: Triple;
  /** Linear RGB E/π. X changes fastest, with +X, −X, +Y, −Y, +Z, −Z RGB per probe. */
  readonly irradiance: Float32Array;
  /** Optional mean and second moment of first-hit distance, normalized by maxRayDistance, in the same lobe order. */
  readonly visibility?: Float32Array;
  readonly maxRayDistance?: number;
}

/** @experimental */
export interface IrradianceGridUpdate {
  readonly irradiance: Float32Array;
  readonly visibility?: Float32Array;
  /** Index of the first probe to replace. Without `probeCount`, payload arrays contain complete consecutive probes. */
  readonly firstProbe?: number;
  /**
   * Number of probes to replace. With it, `irradiance` and `visibility` hold the whole grid in grid order, such as a
   * producer's own arrays, and only the replaced range is read: a frame loop can then reuse one descriptor and change
   * its `firstProbe` and `probeCount` instead of making payload views.
   */
  readonly probeCount?: number;
}

/** @experimental */
export interface IrradianceGridCaps {
  readonly supported: boolean;
  readonly probes: number;
  readonly visibility: boolean;
  readonly residentBytes: number;
  readonly uploadBytes: number;
  readonly reason?: string;
}

export interface IrradianceGridResource {
  readonly caps: IrradianceGridCaps;
  update(desc: IrradianceGridUpdate): void;
}

const MAX_AXIS = 32;
const FLOAT32_OVERFLOW = 2 ** 128 - 2 ** 103;
const HEADER_FLOATS = 16;
const LOBES = 6;
const PROBE_FLOATS = 32;
const RGB_PER_PROBE = LOBES * 3;
const VIS_PER_PROBE = LOBES * 2;

export interface PackedIrradianceGrid {
  readonly probes: number;
  readonly visibility: boolean;
  readonly data: Float32Array<ArrayBuffer>;
  /** The most recent validated upload range in floats. */
  readonly first: number;
  readonly end: number;
  write(desc: IrradianceGridUpdate): void;
}

export function packIrradianceGrid(desc: IrradianceGridDesc): PackedIrradianceGrid {
  const size = desc.size;
  if (size.length !== 3 || !size.every(n => Number.isInteger(n) && n >= 2 && n <= MAX_AXIS)) {
    fail(`irradianceGrid.size: every axis must have 2–${MAX_AXIS} probes`);
  }
  const probes = size[0] * size[1] * size[2];
  if (probes > MAX_PROBES) fail(`irradianceGrid.size: at most ${MAX_PROBES} probes`);
  const min = desc.bounds.min.map(Math.fround), max = desc.bounds.max.map(Math.fround);
  const inverseSpan = min.map((v, i) => Math.fround((size[i] - 1) / Math.fround(max[i] - v)));
  if (min.length !== 3 || max.length !== 3 || !min.every(Number.isFinite) || !max.every(Number.isFinite)
    || !inverseSpan.every(n => Number.isFinite(n) && n > 0)) {
    fail('irradianceGrid.bounds: expected finite, increasing bounds on each axis in float32');
  }
  const visibility = desc.visibility !== undefined;
  const inverseDistance = Math.fround(1 / (desc.maxRayDistance ?? 0));
  if (visibility && !(Number.isFinite(inverseDistance) && inverseDistance > 0)) {
    fail('irradianceGrid.maxRayDistance: expected a finite positive distance with visibility moments');
  }
  if (desc.irradiance.length !== probes * RGB_PER_PROBE) {
    fail(`irradianceGrid.irradiance: expected ${probes * RGB_PER_PROBE} floats`);
  }
  const data = new Float32Array(HEADER_FLOATS + probes * PROBE_FLOATS);
  data.set(min, 0);
  data.set(inverseSpan, 4);
  data.set(size, 8);
  data[11] = visibility ? inverseDistance : 0;
  data.set(max, 12);
  function write(update: IrradianceGridUpdate): void {
    const first = update.firstProbe === undefined ? 0 : update.firstProbe;
    const irradiance = update.irradiance, ranged = update.probeCount !== undefined;
    const count = ranged ? update.probeCount : irradiance.length / RGB_PER_PROBE;
    if (!Number.isInteger(first) || first < 0 || !Number.isInteger(count) || count <= 0 || first + count > probes) {
      fail('irradianceGrid.update: expected a nonempty in-bounds range of complete probes');
    }
    // Probe index of the replaced range within the payload arrays.
    const source = ranged ? first : 0, sourceProbes = ranged ? probes : count;
    if (ranged && irradiance.length !== probes * RGB_PER_PROBE) {
      fail('irradianceGrid.update: with probeCount, irradiance must hold the whole grid');
    }
    const moments = update.visibility;
    if ((visibility && moments?.length !== sourceProbes * VIS_PER_PROBE) || (!visibility && moments !== undefined)) {
      fail('irradianceGrid.update: visibility must match the grid and probe range');
    }
    // The packed value must stay finite after conversion, including numbers supplied by untyped callers.
    for (let i = source * RGB_PER_PROBE; i < (source + count) * RGB_PER_PROBE; i++) {
      const value = irradiance[i];
      if (typeof value !== 'number' || !(value >= 0 && value < FLOAT32_OVERFLOW)) fail('irradianceGrid.irradiance: expected finite nonnegative radiance');
    }
    if (moments !== undefined) {
      for (let i = source * VIS_PER_PROBE; i < (source + count) * VIS_PER_PROBE; i += 2) {
        const mean = moments[i], second = moments[i + 1];
        if (typeof mean !== 'number' || typeof second !== 'number' || !(mean >= 0 && mean <= 1 && second >= 0 && second <= 1) || second > mean + 1e-6 || second < mean * mean - 1e-6) {
          fail('irradianceGrid.visibility: invalid normalized first-hit moments');
        }
      }
    }
    const start = HEADER_FLOATS + first * PROBE_FLOATS;
    for (let probe = 0; probe < count; probe++) {
      const o = start + probe * PROBE_FLOATS;
      for (let axis = 0; axis < LOBES; axis++) {
        const rgb = (source + probe) * RGB_PER_PROBE + axis * 3;
        const vis = (source + probe) * VIS_PER_PROBE + axis * 2;
        const lobe = o + axis * 4;
        data[lobe] = irradiance[rgb];
        data[lobe + 1] = irradiance[rgb + 1];
        data[lobe + 2] = irradiance[rgb + 2];
        data[lobe + 3] = moments?.[vis] ?? 1;
        data[o + 24 + axis] = moments?.[vis + 1] ?? 1;
      }
    }
    packed.first = start;
    packed.end = start + count * PROBE_FLOATS;
  }
  const packed = { probes, visibility, data, first: 0, end: 0, write };
  write(desc);
  return packed;
}

export function unsupportedIrradianceGrid(grid: PackedIrradianceGrid, reason: string): IrradianceGridResource {
  return {
    caps: { supported: false, probes: grid.probes, visibility: grid.visibility, residentBytes: 0, uploadBytes: 0, reason },
    update: () => fail(`irradianceGrid.update: ${reason}`),
  };
}
