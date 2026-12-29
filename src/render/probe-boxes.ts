// `zorzajs/probe-boxes`: irradiance probes in many turned boxes, one for a room, that arrive and leave while the game runs.
//
// One buffer (WebGL 2: one texture): the cell table and box records of probe-cells.ts, then one grid for each box in
// the layout of irradiance-grid.ts, in the box's own space. A record's payload is the first vec4 of its box's grid.
// The w of the buffer's first vec4 is −1 with addToLightmaps, as a grid's is.

import { fail } from '../core/assert.ts';
import {
  checkedWeight, packIrradianceGrid,
  type IrradianceGridCaps, type IrradianceGridChange, type IrradianceGridDesc, type IrradianceGridUpdate, type PackedIrradianceGrid,
} from './irradiance-grid.ts';
import type { prepareGlProbeBoxes } from './gl/probe-boxes.ts';
import type { createGpuProbeBoxes } from './probe-boxes-webgpu.ts';
import { createProbeCells, PROBE_CELLS, probeCellsVec4, type ProbeCellBox } from './probe-cells.ts';

type Triple = readonly [number, number, number];
type Quad = readonly [number, number, number, number];

/** One box of probes, usually one room. Its probes, lobes and offsets are in the box's own axes. From 0.9.0. */
export interface ProbeBoxDesc {
  /** The centre of the box in world space. */
  readonly position: Triple;
  /**
   * The box's turn as a unit quaternion `[x, y, z, w]`. Default: along the world axes.
   * @default no turn
   */
  readonly rotation?: Quad;
  /** Full width, height and depth in metres. */
  readonly size: Triple;
  /** Probe counts along the box's own axes, 2 to 32 each and 4096 in all. Probes include both faces of each axis. */
  readonly probes: Triple;
  /** Distance inward from the faces over which the box's weight rises from 0 to 1, in metres. */
  readonly fade: number;
  /**
   * Relative strength from 0 to 1. Zero keeps the box and its probes but leaves it out.
   * @default 1
   */
  readonly weight?: number;
  /**
   * Linear RGB E/π of six lobes a probe, in the layout of an irradiance grid. Omitted, the probes are empty: add such a
   * box with weight 0, fill it in ranges and then raise the weight.
   * @default empty
   */
  readonly irradiance?: Float32Array;
  /** Mean and second moment of first-hit distance in the same lobe order. A box keeps the presence it was added with. */
  readonly visibility?: Float32Array;
  readonly maxRayDistance?: number;
  /** Probe offsets from their lattice points along the box's axes, three floats a probe. */
  readonly offsets?: Float32Array;
}

/** What {@link probeBoxes} takes. From 0.9.0. */
export interface ProbeBoxesOptions {
  /** Boxes that can be resident at once, 1 to 256. */
  readonly maxBoxes: number;
  /** Probes that all resident boxes can hold together, 8 to 262144. */
  readonly maxProbes: number;
  /**
   * Side of one cell of the lookup table in metres. Choose about the size of a small room.
   * @default 4
   */
  readonly cellSize?: number;
  /**
   * As `IrradianceGridDesc.includesSky`, for every box.
   * @default false
   */
  readonly includesSky?: boolean;
  /**
   * As `IrradianceGridDesc.addToLightmaps`, for every box.
   * @default false
   */
  readonly addToLightmaps?: boolean;
  /** Boxes resident from the start. */
  readonly boxes?: readonly (ProbeBoxDesc & { readonly id: string })[];
}

/** One change of a live set of probe boxes, for `Scene.updateIrradianceGrid`. From 0.9.0. */
export type ProbeBoxChange =
  /** Add a box, or replace the one of this id; `null` removes it. */
  | { readonly boxId: string; readonly box: ProbeBoxDesc | null }
  | { readonly boxId: string; readonly weight: number }
  /** Move or turn a box. Its probes travel with it and nothing of them is uploaded. */
  | { readonly boxId: string; readonly position?: Triple; readonly rotation?: Quad }
  /** Replace probes of a box, as for a grid. */
  | (Omit<IrradianceGridUpdate, 'gridId' | 'bounds'> & { readonly boxId: string });

/** The value of `SceneOptions.irradianceGrid` that {@link probeBoxes} makes. From 0.9.0. */
export interface ProbeBoxesSource {
  /** The code of one backend that makes the scene's copy. The renderer loads it when it creates the scene. */
  load(backend: 'webgpu'): Promise<typeof createGpuProbeBoxes>;
  load(backend: 'webgl2'): Promise<typeof prepareGlProbeBoxes>;
  /** The CPU side of one scene's copy. The renderer calls it when it creates the scene. */
  pack(): PackedIrradianceGrid;
}

const GRID_VEC4 = 4;
const PROBE_VEC4 = 8;
const IDENTITY: Quad = [0, 0, 0, 1];

interface Box extends ProbeCellBox {
  readonly slot: number;
  /** vec4s of its grid in the pool; `payload` is the first one. */
  readonly length: number;
  readonly grid: PackedIrradianceGrid;
}

function triple(value: Triple, name: string): void {
  if (!(value?.length === 3 && Number.isFinite(value[0]) && Number.isFinite(value[1]) && Number.isFinite(value[2]))) fail(`${name}: expected three finite numbers`);
}

function unitQuaternion(value: Quad, name: string): void {
  const length = value?.length === 4 ? value[0] * value[0] + value[1] * value[1] + value[2] * value[2] + value[3] * value[3] : NaN;
  if (!(Math.abs(length - 1) < 1e-3)) fail(`${name}: expected a unit quaternion`);
}

/**
 * The CPU side of one scene's boxes. `data` is the whole buffer; `write` applies a change and `flush` uploads the
 * ranges it touched, in floats. A change that moves a box allocates nothing.
 */
export function packProbeBoxes(options: ProbeBoxesOptions): PackedIrradianceGrid {
  if (options === null || typeof options !== 'object') fail('probeBoxes: expected { maxBoxes, maxProbes }');
  const { maxBoxes, maxProbes, cellSize = 4, includesSky = false, addToLightmaps = false } = options;
  if (!Number.isInteger(maxBoxes) || maxBoxes < 1 || maxBoxes > 256) fail('probeBoxes.maxBoxes: expected 1 to 256');
  if (!Number.isInteger(maxProbes) || maxProbes < 8 || maxProbes > 262144) fail('probeBoxes.maxProbes: expected 8 to 262144');
  if (!(Number.isFinite(cellSize) && cellSize > 0)) fail('probeBoxes.cellSize: expected a positive number of metres');
  if (typeof includesSky !== 'boolean' || typeof addToLightmaps !== 'boolean') fail('probeBoxes: includesSky and addToLightmaps are booleans');
  if (includesSky && addToLightmaps) fail('A live lightmap overlay cannot include the baked sky');

  const poolStart = probeCellsVec4(maxBoxes);
  const poolEnd = poolStart + maxBoxes * GRID_VEC4 + maxProbes * PROBE_VEC4;
  const data = new Float32Array(poolEnd * 4);
  data[3] = addToLightmaps ? -1 : 0;

  // Float ranges to upload, as pairs of first and end. A change writes at most a record, a grid and runs of cells.
  const ranges = new Int32Array(PROBE_CELLS[0] * PROBE_CELLS[1] * PROBE_CELLS[2] + 16);
  let rangeCount = 0;
  const dirty = (first: number, end: number): void => {
    ranges[rangeCount * 2] = first;
    ranges[rangeCount * 2 + 1] = end;
    rangeCount++;
  };
  const cells = createProbeCells(data, maxBoxes, cellSize, dirty);
  const byId = new Map<string, Box>();
  let used = 0, active = 0;

  /** The first free run of `length` vec4s in the pool, ignoring the box that is about to be replaced. */
  function freeStart(length: number, replaced: Box | undefined): number {
    const taken: Box[] = [];
    for (const box of byId.values()) if (box !== replaced) taken.push(box);
    taken.sort((a, b) => a.payload - b.payload);
    let start = poolStart, free = poolEnd - poolStart;
    for (const box of taken) free -= box.length;
    for (const box of taken) {
      if (box.payload - start >= length) return start;
      start = box.payload + box.length;
    }
    if (poolEnd - start >= length) return start;
    return fail(`probeBoxes: no room for ${(length - GRID_VEC4) / PROBE_VEC4} probes in one piece; ${Math.floor(free / PROBE_VEC4)} probes are free of maxProbes ${maxProbes}`);
  }

  function add(id: string, desc: ProbeBoxDesc): void {
    if (typeof id !== 'string' || id.trim().length === 0) fail('probeBoxes: a box needs a nonempty id');
    const name = `probeBoxes '${id}'`;
    if (desc === null || typeof desc !== 'object') fail(`${name}: expected a box description`);
    triple(desc.position, `${name}.position`);
    triple(desc.size, `${name}.size`);
    if (!desc.size.every(v => v > 0)) fail(`${name}.size: expected positive sizes in metres`);
    if (desc.rotation !== undefined) unitQuaternion(desc.rotation, `${name}.rotation`);
    if (!(Number.isFinite(desc.fade) && Math.fround(desc.fade) > 0)) fail(`${name}.fade: expected a positive distance in metres`);
    const weight = checkedWeight(desc.weight === undefined ? 1 : desc.weight);
    const size = desc.probes;
    const half = Float64Array.of(desc.size[0] / 2, desc.size[1] / 2, desc.size[2] / 2);
    const count = size?.length === 3 ? size[0] * size[1] * size[2] : 0;
    const grid: IrradianceGridDesc = {
      bounds: { min: [-half[0], -half[1], -half[2]], max: [half[0], half[1], half[2]] },
      size, includesSky,
      // Zero moments mark a probe as absent, so an unfilled box adds no light of its own.
      irradiance: desc.irradiance ?? new Float32Array(Number.isInteger(count) && count > 0 && count <= 4096 ? count * 18 : 0),
      visibility: desc.visibility, maxRayDistance: desc.maxRayDistance, offsets: desc.offsets,
    };
    // Every check of the probes runs on a throwaway copy, so a refused box leaves the set as it was.
    const checked = packIrradianceGrid(grid);
    const replaced = byId.get(id);
    let slot = replaced?.slot ?? 0;
    if (replaced === undefined) {
      while (slot < maxBoxes && cells.slots[slot] !== undefined) slot++;
      if (slot === maxBoxes) fail(`${name}: maxBoxes is ${maxBoxes} and all are taken`);
    }
    const length = checked.data.length / 4;
    const start = freeStart(length, replaced);
    if (replaced !== undefined) used -= replaced.grid.probes;
    const view = data.subarray(start * 4, (start + length) * 4);
    view.set(checked.data);
    const box: Box = {
      slot, length, payload: start, grid: packIrradianceGrid(grid, view), half, weight,
      position: Float64Array.from(desc.position), rotation: Float64Array.from(desc.rotation ?? IDENTITY),
      volume: desc.size[0] * desc.size[1] * desc.size[2], fade: desc.fade, cells: new Int32Array(6),
    };
    byId.set(id, box);
    used += checked.probes;
    dirty(start * 4, (start + length) * 4);
    cells.put(slot, box);
  }

  /**
   * Whether the placement an update of probes carries is the one the box has: a game may hand on the description or the
   * producer's grid it added the box with, plus a probe range.
   */
  function repeats(box: Box, change: object): boolean {
    const { position, rotation, size, bounds } = change as Partial<ProbeBoxDesc> & { bounds?: IrradianceGridDesc['bounds'] };
    for (let i = 0; i < 3; i++) {
      if (position !== undefined && position[i] !== box.position[i]) return false;
      if (size !== undefined && size[i] !== box.half[i] * 2) return false;
      if (bounds !== undefined && (Math.fround(bounds.min[i]) !== Math.fround(-box.half[i]) || Math.fround(bounds.max[i]) !== Math.fround(box.half[i]))) return false;
    }
    for (let i = 0; i < 4; i++) if (rotation !== undefined && rotation[i] !== box.rotation[i]) return false;
    return true;
  }

  function find(id: string): Box {
    return byId.get(id) ?? fail(`irradianceGrid.update: unknown boxId '${String(id)}'`);
  }

  function count(): void {
    active = 0;
    for (let slot = 0; slot < maxBoxes; slot++) if ((cells.slots[slot]?.weight ?? 0) > 0) active++;
  }

  function write(change: IrradianceGridChange): void {
    if (!('boxId' in change)) fail('irradianceGrid.update: probe boxes take changes that name a boxId');
    rangeCount = 0;
    if ('box' in change) {
      if (change.box === null) {
        const box = find(change.boxId);
        byId.delete(change.boxId);
        used -= box.grid.probes;
        cells.put(box.slot, undefined);
      } else add(change.boxId, change.box);
    } else {
      const box = find(change.boxId);
      if ('weight' in change) {
        if ('irradiance' in change || 'position' in change || 'rotation' in change) fail('irradianceGrid.update: change a weight, a pose or probes separately');
        cells.weigh(box.slot, checkedWeight(change.weight));
      } else if ('irradiance' in change) {
        if (!repeats(box, change)) fail('irradianceGrid.update: change the pose or the probes of a box, not both; a new size needs a new box');
        box.grid.write(change);
        dirty(box.payload * 4 + box.grid.first, box.payload * 4 + box.grid.end);
      } else {
        const { position, rotation } = change;
        if (position === undefined && rotation === undefined) fail('irradianceGrid.update: expected box, weight, position, rotation or irradiance');
        if (position !== undefined) triple(position, 'irradianceGrid.update.position');
        if (rotation !== undefined) unitQuaternion(rotation, 'irradianceGrid.update.rotation');
        if (position !== undefined) { box.position[0] = position[0]; box.position[1] = position[1]; box.position[2] = position[2]; }
        if (rotation !== undefined) { box.rotation[0] = rotation[0]; box.rotation[1] = rotation[1]; box.rotation[2] = rotation[2]; box.rotation[3] = rotation[3]; }
        cells.moved(box.slot);
      }
    }
    cells.relist();
    count();
  }

  const ids = new Set<string>();
  for (const box of options.boxes ?? []) {
    if (ids.has(box.id)) fail(`probeBoxes: two boxes have the id '${box.id}'`);
    ids.add(box.id);
    add(box.id, box);
    // The buffer goes up whole, so the start collects no ranges.
    rangeCount = 0;
  }
  cells.relist();
  count();
  rangeCount = 0;

  return {
    data, visibility: true, first: 0, end: data.length,
    get probes() { return used; },
    get active() { return active; },
    write,
    flush(upload, caps: { -readonly [K in keyof IrradianceGridCaps]: IrradianceGridCaps[K] }) {
      for (let i = 0; i < rangeCount; i++) upload(ranges[i * 2], ranges[i * 2 + 1]);
      caps.probes = used;
      caps.boxes = byId.size;
      caps.crowdedCells = cells.crowded;
    },
  };
}

/**
 * Irradiance probes in many boxes, for `SceneOptions.irradianceGrid`. The smallest box around a point wins. Its weight
 * rises over `fade` inward from its faces, and the rest goes to the next box around the point. Where no box is, the
 * ambient light stays. Boxes that meet at a doorway must overlap there by their fade width. Change the live set with
 * `Scene.updateIrradianceGrid`. From 0.9.0.
 */
export function probeBoxes(options: ProbeBoxesOptions): ProbeBoxesSource {
  const load = async (backend: 'webgpu' | 'webgl2') => backend === 'webgpu' ? (await import('./probe-boxes-webgpu.ts')).createGpuProbeBoxes
    : (await import('./gl/probe-boxes.ts')).prepareGlProbeBoxes;
  return { load: load as ProbeBoxesSource['load'], pack: () => packProbeBoxes(options) };
}
