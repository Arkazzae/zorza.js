import { trsToMat4 } from './math.ts';

export const CHURN_COUNT = 50_000;
export const CHURN_PER_FRAME = 2_000;
const COHORTS = CHURN_COUNT / CHURN_PER_FRAME;

export interface ChurnSpec {
  readonly mesh: number;
  readonly material: number;
  /** Writes the pose of this incarnation, using the normal instance TRS layout. */
  writePose(id: number, out: Float32Array): void;
}

/** Stable logical IDs, independent of how each engine recycles its own handles. */
export function churnId(frame: number, cell: number): number {
  const cohort = Math.floor(cell / CHURN_PER_FRAME);
  const generation = Math.floor((frame + COHORTS - 1 - cohort) / COHORTS);
  return generation * CHURN_COUNT + cell;
}

function hashId(hash: number, id: number): number {
  return Math.imul(hash ^ id, 0x01000193);
}

export function churnFingerprint(frame: number): number {
  let hash = 0x811c9dc5;
  for (let cell = 0; cell < CHURN_COUNT; cell++) hash = hashId(hash, churnId(frame, cell));
  return hash >>> 0;
}

export interface ChurnBackend {
  spawn(id: number, pose: Float32Array): number;
  despawn(handle: number): boolean;
  isAlive(handle: number): boolean;
  liveCount(): number;
  upload?(): void;
}

export interface ChurnStats {
  frame: number;
  live: number;
  removed: number;
  added: number;
  afterRemoval: number;
  forwardSteps: number;
  rewinds: number;
  fingerprint: number;
}

export function checkChurnFrame(stats: ChurnStats | null | undefined, frame: number, rewind = false): void {
  if (!stats || stats.frame !== frame || stats.live !== CHURN_COUNT || stats.fingerprint !== churnFingerprint(frame)) {
    throw new Error(`churn: wrong live state at frame ${frame}`);
  }
  if (rewind) {
    if (stats.rewinds !== 1 || stats.forwardSteps <= frame || stats.removed === 0 || stats.removed !== stats.added) {
      throw new Error(`churn: frame ${frame} was not restored by replacing its live handles`);
    }
    return;
  }
  const removed = frame === 0 ? 0 : CHURN_PER_FRAME;
  const added = frame === 0 ? CHURN_COUNT : CHURN_PER_FRAME;
  const afterRemoval = frame === 0 ? 0 : CHURN_COUNT - CHURN_PER_FRAME;
  if (stats.rewinds !== 0 || stats.forwardSteps !== frame || stats.removed !== removed ||
    stats.added !== added || stats.afterRemoval !== afterRemoval) {
    throw new Error(`churn: frame ${frame} skipped measured departures or births`);
  }
}

/** Owns the logical cells; the backend owns the live handles and their draw records. */
export function bindChurn(spec: ChurnSpec, backend: ChurnBackend) {
  const ids = new Float64Array(CHURN_COUNT).fill(-1);
  const handles = new Float64Array(CHURN_COUNT);
  const pose = new Float32Array(8);
  let current = -1, removed = 0, added = 0, afterRemoval = 0, forwardSteps = 0, rewinds = 0;

  function remove(cell: number): void {
    const handle = handles[cell];
    if (!backend.despawn(handle) || backend.isAlive(handle)) {
      throw new Error(`churn: handle ${handle} was not removed at cell ${cell}`);
    }
    ids[cell] = -1;
    removed++;
  }

  function add(cell: number, frame: number): void {
    const id = churnId(frame, cell);
    spec.writePose(id, pose);
    const handle = backend.spawn(id, pose);
    if (!backend.isAlive(handle)) throw new Error(`churn: spawn did not produce a live handle for ${id}`);
    ids[cell] = id;
    handles[cell] = handle;
    added++;
  }

  return {
    sync(frame: number) {
      if (frame === current) return;
      const sequential = current >= 0 && frame === current + 1;
      const first = sequential ? ((frame - 1) % COHORTS) * CHURN_PER_FRAME : 0;
      const end = sequential ? first + CHURN_PER_FRAME : CHURN_COUNT;
      removed = 0; added = 0;
      for (let cell = first; cell < end; cell++) {
        if (ids[cell] >= 0 && (sequential || ids[cell] !== churnId(frame, cell))) remove(cell);
      }
      afterRemoval = backend.liveCount();
      const before = current < 0 ? 0 : CHURN_COUNT;
      if (afterRemoval !== before - removed || (sequential && removed !== CHURN_PER_FRAME)) {
        throw new Error(`churn: wrong removal count at frame ${frame}`);
      }
      for (let cell = first; cell < end; cell++) {
        if (ids[cell] < 0) add(cell, frame);
      }
      if (backend.liveCount() !== CHURN_COUNT || (sequential && added !== CHURN_PER_FRAME)) {
        throw new Error(`churn: wrong live count at frame ${frame}`);
      }
      backend.upload?.();
      if (sequential) forwardSteps++;
      if (frame < current) rewinds++;
      current = frame;
    },
    stats(): ChurnStats {
      let hash = 0x811c9dc5;
      for (let cell = 0; cell < ids.length; cell++) {
        if (!backend.isAlive(handles[cell])) throw new Error(`churn: dead handle at cell ${cell}`);
        hash = hashId(hash, ids[cell]);
      }
      return { frame: current, live: backend.liveCount(), removed, added, afterRemoval, forwardSteps, rewinds, fingerprint: hash >>> 0 };
    },
  };
}

/**
 * Hardware-instancing engines expose dense draw buffers instead of instance handles.
 * The handle here names a live row, and deleting it compacts and shrinks the draw.
 */
export function packedChurn(
  matrices: Float32Array,
  readCount: () => number,
  setCount: (count: number) => void,
  uploadRange: (first: number, count: number) => void,
): ChurnBackend {
  const ids = new Float64Array(CHURN_COUNT);
  const rows = new Int32Array(CHURN_COUNT).fill(-1);
  let first = CHURN_COUNT, end = 0;
  function dirty(row: number): void {
    first = Math.min(row, first);
    end = Math.max(row + 1, end);
  }
  function rowOf(id: number): number {
    const row = rows[id % CHURN_COUNT];
    return row >= 0 && ids[row] === id ? row : -1;
  }
  setCount(0);
  return {
    spawn(id, pose) {
      const row = readCount(), cell = id % CHURN_COUNT;
      if (row >= CHURN_COUNT || rows[cell] >= 0) throw new Error(`churn: no free row for ${id}`);
      rows[cell] = row;
      ids[row] = id;
      trsToMat4(pose, 0, matrices, row * 16);
      dirty(row);
      setCount(row + 1);
      return id;
    },
    despawn(id) {
      const row = rowOf(id);
      if (row < 0) return false;
      rows[id % CHURN_COUNT] = -1;
      const last = readCount() - 1;
      if (row !== last) {
        const tail = ids[last];
        ids[row] = tail;
        rows[tail % CHURN_COUNT] = row;
        matrices.copyWithin(row * 16, last * 16, (last + 1) * 16);
        dirty(row);
      }
      setCount(last);
      return true;
    },
    isAlive: id => rowOf(id) >= 0,
    liveCount: readCount,
    upload() {
      if (first < end) uploadRange(first, end - first);
      first = CHURN_COUNT; end = 0;
    },
  };
}
