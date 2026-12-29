// The CPU side of one scene's reflection probes: the boxes in the cell table of render/probe-cells.ts, the place each
// probe was seen from, and the handles a game holds. It knows no backend: filling a layer and uploading the table are
// the two things it asks of one.
//
// The buffer (WebGL 2: the texture), in vec4s: what probe-cells.ts lays out, then one vec4 a slot, the point the probe
// was seen from in the box's own axes. The first vec4 is (1 / cell size, intensity, last level, first of those). A
// box's payload is its slot, which is its layer of the array texture.

import { fail } from '../core/assert.ts';
import type { Environment } from '../render/environments.ts';
import { createProbeCells, PROBE_BOX_BASE, PROBE_BOX_VEC4, PROBE_CELLS, probeCellsVec4, type ProbeCellBox } from '../render/probe-cells.ts';
import type { ReflectionProbe, ReflectionProbeDesc } from './index.ts';

/** The side of the smallest mip level a probe keeps: the roughest reflections read it. */
export const ROOM_LAST_SIDE = 16;

export interface ReflectionBackend {
  /**
   * Fills layer `slot` from `environment`'s prefiltered cube; `axes` is the box's turn, three rows of four with the
   * world direction of one of its axes in the first three. Fails, changing nothing, for an environment it cannot read.
   */
  fill(slot: number, environment: Environment, axes: Float32Array): void;
  /** Uploads floats `first` to `end` of the buffer. */
  upload(first: number, end: number): void;
}

export interface ReflectionSet {
  readonly data: Float32Array;
  readonly count: number;
  intensity: number;
  add(desc: ReflectionProbeDesc): ReflectionProbe;
  /** Uploads what changed since the last call. */
  flush(): void;
}

interface Box extends ProbeCellBox {
  readonly slot: number;
}

/** Mip levels of a layer `size` texels a side, down to 16. */
export function reflectionLevels(size: number): number { return Math.log2(size / ROOM_LAST_SIDE) + 1; }

/** Floats of the buffer of `max` probes. */
export function reflectionFloats(max: number): number { return (probeCellsVec4(max) + max) * 4; }

function triple(value: ArrayLike<number> | undefined, name: string): void {
  if (!(value?.length === 3 && Number.isFinite(value[0]) && Number.isFinite(value[1]) && Number.isFinite(value[2]))) fail(`${name}: expected three finite numbers`);
}

function unitQuaternion(value: ArrayLike<number> | undefined, name: string): void {
  const length = value?.length === 4 ? value[0] * value[0] + value[1] * value[1] + value[2] * value[2] + value[3] * value[3] : NaN;
  if (!(Math.abs(length - 1) < 1e-3)) fail(`${name}: expected a unit quaternion [x, y, z, w]`);
}

function fraction(value: number, name: string): number {
  if (!(typeof value === 'number' && value >= 0 && value <= 1)) fail(`${name}: expected a number from 0 to 1`);
  return value;
}

export function createReflectionSet(max: number, size: number, cellSize: number, open: () => void, backend: ReflectionBackend): ReflectionSet {
  const data = new Float32Array(reflectionFloats(max));
  const originBase = probeCellsVec4(max);
  data[1] = 1;
  data[2] = reflectionLevels(size) - 1;
  data[3] = originBase;
  // Float ranges to upload, as pairs of first and end: at most the head, a record, an origin and runs of cells.
  const ranges = new Int32Array(PROBE_CELLS[0] * PROBE_CELLS[1] * PROBE_CELLS[2] + 16);
  let rangeCount = 0;
  const dirty = (first: number, end: number): void => {
    ranges[rangeCount * 2] = first;
    ranges[rangeCount * 2 + 1] = end;
    rangeCount++;
  };
  const cells = createProbeCells(data, max, cellSize, dirty);
  let count = 0;

  const flush = (): void => {
    for (let i = 0; i < rangeCount; i++) backend.upload(ranges[i * 2], ranges[i * 2 + 1]);
    rangeCount = 0;
  };
  const commit = (): void => {
    cells.relist();
    flush();
  };

  /** The record's three world-to-box rows, which `place` of probe-cells.ts wrote. */
  const axesOf = (slot: number): Float32Array => {
    const at = (PROBE_BOX_BASE + slot * PROBE_BOX_VEC4) * 4;
    return data.subarray(at, at + 12);
  };

  /** `point` of the world in the box's axes; fails for a point outside the box. */
  function inBox(box: Box, point: ArrayLike<number>, axes: Float32Array, name: string): [number, number, number] {
    const out: [number, number, number] = [0, 0, 0];
    for (let axis = 0; axis < 3; axis++) {
      let along = 0;
      for (let k = 0; k < 3; k++) along += axes[axis * 4 + k] * (point[k] - box.position[k]);
      if (!(Math.abs(along) < box.half[axis])) fail(`${name}: the point lies outside the box`);
      out[axis] = along;
    }
    return out;
  }

  function writeOrigin(slot: number, origin: readonly number[]): void {
    const at = (originBase + slot) * 4;
    data.set(origin, at);
    dirty(at, at + 4);
  }

  function handle(box: Box): ReflectionProbe {
    let removed = false;
    const live = (): void => {
      open();
      if (removed) fail('reflection probe: it was removed');
    };
    return {
      get position(): [number, number, number] { return [box.position[0], box.position[1], box.position[2]]; },
      set position(value) {
        live();
        triple(value, 'reflection probe position');
        box.position[0] = value[0]; box.position[1] = value[1]; box.position[2] = value[2];
        cells.moved(box.slot);
        commit();
      },
      get rotation(): [number, number, number, number] { return [box.rotation[0], box.rotation[1], box.rotation[2], box.rotation[3]]; },
      set rotation(value) {
        live();
        unitQuaternion(value, 'reflection probe rotation');
        box.rotation[0] = value[0]; box.rotation[1] = value[1]; box.rotation[2] = value[2]; box.rotation[3] = value[3];
        cells.moved(box.slot);
        commit();
      },
      get weight() { return box.weight; },
      set weight(value) {
        live();
        cells.weigh(box.slot, fraction(value, 'reflection probe weight'));
        flush();
      },
      replace(environment, origin) {
        live();
        const axes = axesOf(box.slot);
        const local = origin === undefined ? undefined : (triple(origin, 'reflection probe origin'), inBox(box, origin, axes, 'reflection probe origin'));
        backend.fill(box.slot, environment, axes);
        writeOrigin(box.slot, local ?? [0, 0, 0]);
        flush();
      },
      remove() {
        if (removed) return;
        live();
        removed = true;
        count--;
        cells.put(box.slot, undefined);
        commit();
      },
    };
  }

  return {
    data,
    flush,
    get count() { return count; },
    get intensity() { return data[1]; },
    set intensity(value) {
      open();
      if (!(Number.isFinite(value) && value >= 0)) fail('reflectionProbes.intensity: expected a number, 0 or more');
      data[1] = value;
      dirty(0, 4);
      flush();
    },
    add(desc) {
      open();
      const name = 'reflectionProbes.add';
      if (desc === null || typeof desc !== 'object') fail(`${name}: expected { position, size, fade, environment }`);
      for (const key of Object.keys(desc)) {
        if (!['position', 'rotation', 'size', 'fade', 'weight', 'environment', 'origin'].includes(key)) fail(`${name}: unknown field "${key}"`);
      }
      triple(desc.position, `${name}.position`);
      triple(desc.size, `${name}.size`);
      if (!(desc.size[0] > 0 && desc.size[1] > 0 && desc.size[2] > 0)) fail(`${name}.size: expected positive sizes in metres`);
      const rotation = desc.rotation ?? [0, 0, 0, 1];
      unitQuaternion(rotation, `${name}.rotation`);
      if (!(Number.isFinite(desc.fade) && Math.fround(desc.fade) > 0)) fail(`${name}.fade: expected a positive distance in metres`);
      const weight = fraction(desc.weight ?? 1, `${name}.weight`);
      let slot = 0;
      while (slot < max && cells.slots[slot] !== undefined) slot++;
      if (slot === max) fail(`${name}: max is ${max} and all are taken`);
      const box: Box = {
        slot, payload: slot, weight, fade: desc.fade,
        position: Float64Array.from(desc.position), rotation: Float64Array.from(rotation),
        half: Float64Array.of(desc.size[0] / 2, desc.size[1] / 2, desc.size[2] / 2),
        volume: desc.size[0] * desc.size[1] * desc.size[2], cells: new Int32Array(6),
      };
      // The record goes in first, as the fill reads the box's axes from it, and comes out again if the fill fails.
      cells.put(slot, box);
      try {
        const axes = axesOf(slot);
        let local: [number, number, number] = [0, 0, 0];
        if (desc.origin !== undefined) {
          triple(desc.origin, `${name}.origin`);
          local = inBox(box, desc.origin, axes, `${name}.origin`);
        }
        backend.fill(slot, desc.environment, axes);
        writeOrigin(slot, local);
      } catch (error) {
        cells.put(slot, undefined);
        commit();
        throw error;
      }
      count++;
      commit();
      return handle(box);
    },
  };
}
