// Which boxes cover a point of the world: turned boxes listed in the cells of a table that wraps. It knows nothing of
// what a box holds, so any set of box probes can use it; shaders/probe-cells.wgsl.ts is its shader half.
//
// The part of a buffer it owns, in vec4s:
//   [0].x             1 / cell size (the rest of the vec4 is the caller's)
//   [1 … 16 384]      32 × 8 × 32 world cells, two vec4s each: up to eight records a cell, smallest box first, 0 ends
//   [16 385 …]        one record of five vec4s for each of maxBoxes slots: three world-to-box rows, the half sizes and
//                     the fade width, then the weight and the caller's payload
// A cell stands for every cell of the world that lies a whole number of tables away, so the table needs no bounds and
// nothing is rebuilt when boxes stream. A box listed from far away fails the receiver's inside test.

/** Cells of the table along X, Y and Z. The shader half holds the same numbers; test/render/probe-cells.test.ts compares them. */
export const PROBE_CELLS = [32, 8, 32] as const;
export const PROBE_CELL_BOXES = 8;
const [NX, NY, NZ] = PROBE_CELLS;
const CELLS = NX * NY * NZ;
/** vec4 index of the first box record, and the length of one. */
export const PROBE_BOX_BASE = 1 + CELLS * PROBE_CELL_BOXES / 4;
export const PROBE_BOX_VEC4 = 5;

export interface ProbeCellBox {
  readonly position: Float64Array;
  /** Unit quaternion `[x, y, z, w]`. */
  readonly rotation: Float64Array;
  readonly half: Float64Array;
  readonly volume: number;
  readonly fade: number;
  weight: number;
  /** What the caller keeps for this box, such as where its data starts. A whole number float32 holds. */
  readonly payload: number;
  /** The first cell it covers on each axis, unwrapped, and how many of the table's cells on that axis. */
  readonly cells: Int32Array;
}

export interface ProbeCells {
  /** The box of each slot. */
  readonly slots: readonly (ProbeCellBox | undefined)[];
  /** Cells that more than eight boxes cover: those leave their largest boxes out. */
  readonly crowded: number;
  /** Put a box into a slot, or take the slot's box out with `undefined`. The lists follow at `relist`. */
  put(slot: number, box: ProbeCellBox | undefined): void;
  /** Call after changing a box's position or rotation in place. */
  moved(slot: number): void;
  weigh(slot: number, weight: number): void;
  /** Rebuild the lists of every cell that a change since the last call touched. */
  relist(): void;
}

/** The float after the last record of `maxBoxes` boxes: where the caller's own data can start. */
export function probeCellsVec4(maxBoxes: number): number { return PROBE_BOX_BASE + maxBoxes * PROBE_BOX_VEC4; }

/**
 * The table and records inside `data`. `dirty` gets every range of floats that changed, as first and end.
 * A change to a box's pose or weight allocates nothing.
 */
export function createProbeCells(data: Float32Array, maxBoxes: number, cellSize: number, dirty: (first: number, end: number) => void): ProbeCells {
  data[0] = 1 / cellSize;
  const slots: (ProbeCellBox | undefined)[] = new Array(maxBoxes).fill(undefined);
  // Cells whose list may have changed, the cells that hold more than eight boxes, and scratch.
  const marked = new Uint8Array(CELLS), over = new Uint8Array(CELLS);
  const list = new Float32Array(PROBE_CELL_BOXES), sizes = new Float64Array(PROBE_CELL_BOXES);
  let crowded = 0;

  const record = (slot: number): number => (PROBE_BOX_BASE + slot * PROBE_BOX_VEC4) * 4;

  function markCells(box: ProbeCellBox): void {
    const c = box.cells;
    for (let k = 0; k < c[5]; k++) {
      const z = (c[2] + k) & (NZ - 1);
      for (let j = 0; j < c[4]; j++) {
        const y = (c[1] + j) & (NY - 1);
        for (let i = 0; i < c[3]; i++) marked[((c[0] + i) & (NX - 1)) + NX * (y + NY * z)] = 1;
      }
    }
  }

  /** The record of a box from its pose, and the cells its world bounds cover. */
  function place(slot: number, box: ProbeCellBox): void {
    const [x, y, z, w] = box.rotation, p = box.position;
    const at = record(slot);
    for (let axis = 0; axis < 3; axis++) {
      // Column `axis` of the box's rotation matrix: the axis in world space, and a row of world-to-box.
      const cx = axis === 0 ? 1 - 2 * (y * y + z * z) : axis === 1 ? 2 * (x * y - z * w) : 2 * (x * z + y * w);
      const cy = axis === 0 ? 2 * (x * y + z * w) : axis === 1 ? 1 - 2 * (x * x + z * z) : 2 * (y * z - x * w);
      const cz = axis === 0 ? 2 * (x * z - y * w) : axis === 1 ? 2 * (y * z + x * w) : 1 - 2 * (x * x + y * y);
      data[at + axis * 4] = cx;
      data[at + axis * 4 + 1] = cy;
      data[at + axis * 4 + 2] = cz;
      data[at + axis * 4 + 3] = -(cx * p[0] + cy * p[1] + cz * p[2]);
      data[at + 12 + axis] = box.half[axis];
    }
    data[at + 15] = box.fade;
    data[at + 16] = box.weight;
    data[at + 17] = box.payload;
    for (let world = 0; world < 3; world++) {
      // World extent: the box's half sizes through the absolute values of one row of the rotation matrix.
      let extent = 0;
      for (let axis = 0; axis < 3; axis++) extent += Math.abs(data[at + axis * 4 + world]) * box.half[axis];
      const first = Math.floor((p[world] - extent) / cellSize), last = Math.floor((p[world] + extent) / cellSize);
      box.cells[world] = first;
      box.cells[world + 3] = Math.min(last - first + 1, PROBE_CELLS[world]);
    }
    dirty(at, at + PROBE_BOX_VEC4 * 4);
    markCells(box);
  }

  /** The records of one cell's boxes, smallest first; equal volumes keep slot order, so every cell agrees. */
  function gather(x: number, y: number, z: number): number {
    let count = 0, covering = 0;
    list.fill(0);
    for (let slot = 0; slot < maxBoxes; slot++) {
      const box = slots[slot];
      if (box === undefined) continue;
      const c = box.cells;
      if (((x - c[0]) & (NX - 1)) >= c[3] || ((y - c[1]) & (NY - 1)) >= c[4] || ((z - c[2]) & (NZ - 1)) >= c[5]) continue;
      covering++;
      let at = count < PROBE_CELL_BOXES ? count++ : PROBE_CELL_BOXES;
      while (at > 0 && sizes[at - 1] > box.volume) {
        if (at < PROBE_CELL_BOXES) { sizes[at] = sizes[at - 1]; list[at] = list[at - 1]; }
        at--;
      }
      if (at < PROBE_CELL_BOXES) { sizes[at] = box.volume; list[at] = PROBE_BOX_BASE + slot * PROBE_BOX_VEC4; }
    }
    return covering;
  }

  return {
    slots,
    get crowded() { return crowded; },
    put(slot, box) {
      const old = slots[slot];
      if (old !== undefined) markCells(old);
      slots[slot] = box;
      if (box !== undefined) place(slot, box);
    },
    moved(slot) {
      const box = slots[slot]!;
      markCells(box);
      place(slot, box);
    },
    weigh(slot, weight) {
      slots[slot]!.weight = weight;
      data[record(slot) + 16] = weight;
      dirty(record(slot) + 16, record(slot) + 20);
    },
    relist() {
      let from = -1, to = 0;
      for (let cell = 0; cell < CELLS; cell++) {
        if (marked[cell] === 0) continue;
        marked[cell] = 0;
        const full = gather(cell % NX, ((cell / NX) | 0) % NY, (cell / (NX * NY)) | 0) > PROBE_CELL_BOXES ? 1 : 0;
        crowded += full - over[cell];
        over[cell] = full;
        const base = 4 + cell * PROBE_CELL_BOXES;
        let changed = false;
        for (let i = 0; i < PROBE_CELL_BOXES; i++) {
          if (data[base + i] !== list[i]) { data[base + i] = list[i]; changed = true; }
        }
        if (!changed) continue;
        // Neighbouring cells go up as one range.
        if (from >= 0 && base !== to) { dirty(from, to); from = -1; }
        if (from < 0) from = base;
        to = base + PROBE_CELL_BOXES;
      }
      if (from >= 0) dirty(from, to);
    },
  };
}
