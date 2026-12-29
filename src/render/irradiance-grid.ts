import { fail } from '../core/assert.ts';
import type { ProbeBoxChange, ProbeBoxesSource } from './probe-boxes.ts';
import { IRRADIANCE_GRID_MAX_PROBES as MAX_PROBES } from '../core/assert.ts';

type Triple = readonly [number, number, number];

/**
 * A regular grid of indirect irradiance at world-space probes.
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
  /**
   * The field already holds the light of the sky, as a producer given a sky radiance does. Inside the grid it then
   * replaces the scene's ambient diffuse (hemisphere and environment) instead of adding to it, so the sky counts once.
   * It replaces less where its probes are hidden, and past the bounds it fades out to the ambient over one probe
   * spacing. Default false: the grid adds to the ambient.
   */
  readonly includesSky?: boolean;
  /** Add a separate live indirect field to baked receivers, for example a moving flashlight.
   * Supply only lighting absent from the bake. In a set all members must use the same setting. */
  readonly addToLightmaps?: boolean;
  /**
   * Optional world-space offset of each probe from its lattice point, three floats per probe in grid order, at most
   * half a probe spacing on each axis, as a GI producer publishes for probes it moved out of geometry. The receiver
   * reads visibility from the moved position and keeps the trilinear weights of the lattice. Stored in steps of 1/254
   * of the spacing. Default: every probe at its lattice point.
   */
  readonly offsets?: Float32Array;
}

/** Multiple local grids share one GPU allocation. IDs remain stable across probe and weight updates.
 */
export interface IrradianceGridSetDesc {
  readonly grids: readonly (IrradianceGridDesc & {
    readonly id: string;
    /** Width of the smooth transition at each face in world units. */
    readonly fade: number;
    /** Relative importance in overlaps. Zero disables a grid without discarding its probes. Default 1. */
    readonly weight?: number;
  })[];
}

export interface IrradianceGridWeight {
  readonly gridId: string;
  readonly weight: number;
}

export type IrradianceGridSource = IrradianceGridDesc | IrradianceGridSetDesc | ProbeBoxesSource;
export type IrradianceGridChange = IrradianceGridUpdate | IrradianceGridWeight | ProbeBoxChange;

export interface IrradianceGridUpdate {
  /** Required for a set of grids. Omit for a single grid. */
  readonly gridId?: string;
  readonly irradiance: Float32Array;
  readonly visibility?: Float32Array;
  /** Probe offsets in the layout of `irradiance`'s probes (three floats each). Omitted, the stored offsets stay. */
  readonly offsets?: Float32Array;
  /** Index of the first probe to replace. Without `probeCount`, payload arrays contain complete consecutive probes. */
  readonly firstProbe?: number;
  /**
   * Number of probes to replace. With it, `irradiance` and `visibility` hold the whole grid in grid order, such as a
   * producer's own arrays, and only the replaced range is read: a frame loop can then reuse one descriptor and change
   * its `firstProbe` and `probeCount` instead of making payload views.
   */
  readonly probeCount?: number;
  /**
   * New world-space bounds: the grid moves there and keeps its probe counts, so a game can reuse it for the next zone.
   * The update must replace every probe, and probes without new `offsets` return to their lattice points. From 0.9.0.
   */
  readonly bounds?: IrradianceGridDesc['bounds'];
}

export interface IrradianceGridCaps {
  readonly supported: boolean;
  readonly probes: number;
  readonly visibility: boolean;
  readonly residentBytes: number;
  readonly uploadBytes: number;
  readonly reason?: string;
  /** Effective byte limit for the shared probe allocation. */
  readonly byteLimit?: number;
  readonly requestedGrids?: number;
  /** Number of consecutive grids from the start fitting the device's limits. A set is installed as a whole. */
  readonly supportedGrids?: number;
  readonly allocatedGrids?: number;
  /** Allocated grids with nonzero weight. */
  readonly activeGrids?: number;
  /** Probe boxes (`zorzajs/probe-boxes`): the resident boxes. */
  readonly boxes?: number;
  /** Probe boxes: cells of the lookup table that more than eight boxes cover. Those cells leave the largest out. */
  readonly crowdedCells?: number;
}

export interface IrradianceGridResource {
  readonly caps: IrradianceGridCaps;
  update(desc: IrradianceGridChange): void;
}

const MAX_AXIS = 32;
const FLOAT32_OVERFLOW = 2 ** 128 - 2 ** 103;
const HEADER_FLOATS = 16;
const LOBES = 6;
const PROBE_FLOATS = 32;
const RGB_PER_PROBE = LOBES * 3;
const VIS_PER_PROBE = LOBES * 2;
// A probe offset is stored in float 30 of its record as whole steps of 1/OFFSET_STEPS of the spacing per axis, each
// within ±OFFSET_LIMIT, packed exactly as x + 256y + 65536z (below 2^23, an integer every float32 holds).
const OFFSET_STEPS = 254, OFFSET_LIMIT = 127, OFFSET_FLOAT = 30;

export interface PackedIrradianceGrid {
  readonly probes: number;
  readonly visibility: boolean;
  readonly data: Float32Array<ArrayBuffer>;
  /** The most recent validated upload range in floats. */
  readonly first: number;
  readonly end: number;
  /** Cumulative byte ends for a grid set, absent on the original single-grid path. */
  readonly ends?: readonly number[];
  readonly active: number;
  write(desc: IrradianceGridChange): void;
  /** Upload what the last write touched; probe boxes touch several ranges and add their own figures to `caps`. */
  flush(upload: (first: number, end: number) => void, caps: IrradianceGridCaps): void;
}

function gridProbeCount(size: Triple): number {
  if (size.length !== 3 || !size.every(n => Number.isInteger(n) && n >= 2 && n <= MAX_AXIS)) {
    fail(`irradianceGrid.size: every axis must have 2–${MAX_AXIS} probes`);
  }
  const probes = size[0] * size[1] * size[2];
  if (probes > MAX_PROBES) fail(`irradianceGrid.size: at most ${MAX_PROBES} probes`);
  return probes;
}

/** Bounds as the receiver reads them, or a failure: the corners and the inverse probe spacing in float32. */
function checkedBounds(bounds: IrradianceGridDesc['bounds'], size: Triple) {
  const min = bounds.min.map(Math.fround), max = bounds.max.map(Math.fround);
  const inverseSpan = min.map((v, i) => Math.fround((size[i] - 1) / Math.fround(max[i] - v)));
  if (min.length !== 3 || max.length !== 3 || !min.every(Number.isFinite) || !max.every(Number.isFinite)
    || !inverseSpan.every(n => Number.isFinite(n) && n > 0)) {
    fail('irradianceGrid.bounds: expected finite, increasing bounds on each axis in float32');
  }
  return { min, max, inverseSpan };
}

export function packIrradianceGrid(desc: IrradianceGridDesc, storage?: Float32Array<ArrayBuffer>): PackedIrradianceGrid {
  const size = desc.size, probes = gridProbeCount(size);
  const { min, max, inverseSpan } = checkedBounds(desc.bounds, size);
  // The spacing that offsets are stored against; an update with bounds replaces it.
  let spacing = inverseSpan;
  const visibility = desc.visibility !== undefined;
  const inverseDistance = Math.fround(1 / (desc.maxRayDistance ?? 0));
  if (visibility && !(Number.isFinite(inverseDistance) && inverseDistance > 0)) {
    fail('irradianceGrid.maxRayDistance: expected a finite positive distance with visibility moments');
  }
  if (desc.irradiance.length !== probes * RGB_PER_PROBE) {
    fail(`irradianceGrid.irradiance: expected ${probes * RGB_PER_PROBE} floats`);
  }
  const data = storage ?? new Float32Array(HEADER_FLOATS + probes * PROBE_FLOATS);
  if (desc.includesSky !== undefined && typeof desc.includesSky !== 'boolean') fail('irradianceGrid.includesSky: expected a boolean');
  if (desc.addToLightmaps !== undefined && typeof desc.addToLightmaps !== 'boolean') fail('Expected boolean addToLightmaps');
  if (desc.addToLightmaps && desc.includesSky) fail('A live lightmap overlay cannot include the baked sky');
  // A negative fourth word enables additive reception. In a set the magnitude still gives the member count.
  data[3] = desc.addToLightmaps ? -1 : 0;
  data.set(size, 8);
  data[11] = visibility ? inverseDistance : 0;
  if (desc.includesSky) data[15] = 1;
  function place(box: ReturnType<typeof checkedBounds>): void {
    spacing = box.inverseSpan;
    data.set(box.min, 0);
    data.set(spacing, 4);
    data.set(box.max, 12);
    // With the sky, the fade's reach past the bounds: the smallest probe spacing.
    if (data[15] === 1) data[7] = Math.fround(1 / Math.max(...spacing));
  }
  place({ min, max, inverseSpan });
  /** Whether the grid has these bounds already, as when a caller hands on a whole grid with a range of probes. */
  function held(bounds: IrradianceGridDesc['bounds']): boolean {
    for (let i = 0; i < 3; i++) if (Math.fround(bounds.min[i]) !== data[i] || Math.fround(bounds.max[i]) !== data[12 + i]) return false;
    return true;
  }
  function write(change: IrradianceGridChange): void {
    if ('weight' in change) fail('irradianceGrid.update: a weight requires a grid set');
    // A probe box hands its range updates to the grid it keeps, boxId and all.
    const update = change as IrradianceGridUpdate;
    if (storage === undefined && ('boxId' in change || update.gridId !== undefined)) fail('irradianceGrid.update: gridId requires a grid set, boxId probe boxes');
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
    const bounds = update.bounds;
    const moved = bounds === undefined || held(bounds) ? undefined : checkedBounds(bounds, size);
    if (moved !== undefined && count !== probes) fail('irradianceGrid.update: new bounds must replace every probe');
    const next = moved === undefined ? spacing : moved.inverseSpan;
    const moments = update.visibility;
    if ((visibility && moments?.length !== sourceProbes * VIS_PER_PROBE) || (!visibility && moments !== undefined)) {
      fail('irradianceGrid.update: visibility must match the grid and probe range');
    }
    const shifts = update.offsets;
    if (shifts !== undefined) {
      if (shifts.length !== sourceProbes * 3) fail('irradianceGrid.offsets: expected three floats per probe');
      // Inline, as a call taking a double would box it on the per-frame path.
      for (let i = source * 3; i < (source + count) * 3; i++) {
        const value = shifts[i];
        const step = typeof value === 'number' ? Math.round(value * OFFSET_STEPS * next[i % 3]) : NaN;
        if (!(step >= -OFFSET_LIMIT && step <= OFFSET_LIMIT)) fail('irradianceGrid.offsets: expected finite offsets within half a probe spacing');
      }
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
    if (moved !== undefined) {
      place(moved);
      if (shifts === undefined) clearOffsets();
    }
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
      if (shifts !== undefined) {
        const at = (source + probe) * 3;
        const x = Math.round(shifts[at] * OFFSET_STEPS * spacing[0]), y = Math.round(shifts[at + 1] * OFFSET_STEPS * spacing[1]);
        const z = Math.round(shifts[at + 2] * OFFSET_STEPS * spacing[2]);
        // Adding +0 turns a −0 sum into +0.
        data[o + OFFSET_FLOAT] = x + 256 * y + 65536 * z + 0;
      }
    }
    // The header travels with the probes when the grid moved.
    packed.first = moved === undefined ? start : 0;
    packed.end = start + count * PROBE_FLOATS;
  }
  const flush: PackedIrradianceGrid['flush'] = upload => upload(packed.first, packed.end);
  const packed = { probes, visibility, data, first: 0, end: 0, write, flush, active: 1 };
  if (desc.offsets !== undefined && desc.offsets.length !== probes * 3) fail('irradianceGrid.offsets: expected three floats per probe');
  function clearOffsets(): void {
    for (let p = 0; p < probes; p++) data[HEADER_FLOATS + p * PROBE_FLOATS + OFFSET_FLOAT] = 0;
  }
  // A grid without offsets has every probe at its lattice point, also in storage a grid set reuses.
  if (desc.offsets === undefined) clearOffsets();
  write({ irradiance: desc.irradiance, visibility: desc.visibility, offsets: desc.offsets });
  return packed;
}

const MAX_GRIDS = 4;

export function checkedWeight(value: number): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= 1) || (value > 0 && Math.fround(value) === 0)) {
    fail('irradianceGrid.weight: expected a finite weight from 0 to 1');
  }
  return Math.fround(value);
}

/**
 * Each directory entry is one vec4: first record (in vec4s), weight, fade width and directory length.
 * Single-grid calls omit the directory, retaining the original storage layout and shader. Each member writes
 * directly into a view of the shared allocation, including for whole-array updates with a probe range.
 */
export function packIrradianceField(desc: IrradianceGridSource): PackedIrradianceGrid {
  if ('pack' in desc) return desc.pack();
  if (!('grids' in desc)) return packIrradianceGrid(desc);
  const grids = desc.grids;
  if (!Array.isArray(grids) || grids.length === 0 || grids.length > MAX_GRIDS) {
    fail(`irradianceGrid.grids: expected 1–${MAX_GRIDS} grids`);
  }
  const ends: number[] = [];
  let length = grids.length * 4;
  for (const grid of grids) {
    length += HEADER_FLOATS + gridProbeCount(grid.size) * PROBE_FLOATS;
    ends.push(length * 4);
  }
  const data = new Float32Array(length), byId = new Map<string, number>();
  const members: PackedIrradianceGrid[] = [];
  let offset = grids.length * 4, active = 0, probes = 0;
  for (let i = 0; i < grids.length; i++) {
    const grid = grids[i], id = grid.id;
    if (typeof id !== 'string' || id.trim().length === 0 || byId.has(id)) fail('irradianceGrid.grids: each grid needs a unique nonempty id');
    const member = packIrradianceGrid(grid, data.subarray(offset, ends[i] / 4));
    const weight = checkedWeight(grid.weight === undefined ? 1 : grid.weight);
    if (typeof grid.fade !== 'number' || !(Math.fround(grid.fade) > 0 && grid.fade < FLOAT32_OVERFLOW)) {
      fail(`irradianceGrid.grids: '${id}' needs a finite positive fade in world units`);
    }
    byId.set(id, i);
    members.push(member);
    if (!!grid.addToLightmaps !== !!grids[0].addToLightmaps) fail('Grids must agree on addToLightmaps');
    data.set([offset / 4, weight, grid.fade, grid.addToLightmaps ? -grids.length : grids.length], i * 4);
    if (weight > 0) active++;
    offset += member.data.length;
    probes += member.probes;
  }
  const packed = {
    probes, data, visibility: members.some(m => m.visibility), ends, active, first: 0, end: length,
    flush: (upload: (first: number, end: number) => void) => upload(packed.first, packed.end),
    write(change: IrradianceGridChange) {
      if ('boxId' in change) fail('irradianceGrid.update: a grid set has no boxes');
      const i = byId.get(change.gridId ?? '');
      if (i === undefined) fail(`irradianceGrid.update: unknown gridId '${String(change.gridId)}'`);
      const at = i * 4;
      if ('weight' in change) {
        if ('irradiance' in change || 'visibility' in change || 'firstProbe' in change || 'probeCount' in change) {
          fail('irradianceGrid.update: change a weight or a range of probes separately');
        }
        const w = checkedWeight(change.weight);
        packed.active += Number(w > 0) - Number(data[at + 1] > 0);
        data[at + 1] = w;
        packed.first = at;
        packed.end = at + 4;
      } else {
        const member = members[i];
        member.write(change);
        packed.first = data[at] * 4 + member.first;
        packed.end = data[at] * 4 + member.end;
      }
    },
  };
  return packed;
}

/** All grids are installed together. Report how many requested grids fit even if the whole set cannot. */
export function gridCaps(grid: PackedIrradianceGrid, residentBytes: number, byteLimit: number, reason?: string) {
  const count = grid.ends?.length ?? 1, supported = reason === undefined;
  const supportedGrids = grid.ends ? grid.ends.filter(end => end <= byteLimit).length : Number(grid.data.byteLength <= byteLimit);
  return {
    supported, probes: grid.probes, visibility: grid.visibility, residentBytes, uploadBytes: 0, byteLimit,
    requestedGrids: count, supportedGrids, allocatedGrids: supported ? count : 0, activeGrids: supported ? grid.active : 0,
    ...(reason === undefined ? {} : { reason }),
  };
}

export function unsupportedIrradianceGrid(grid: PackedIrradianceGrid, reason: string, byteLimit = 0): IrradianceGridResource {
  return {
    caps: gridCaps(grid, 0, byteLimit, reason),
    update: () => fail(`irradianceGrid.update: ${reason}`),
  };
}
