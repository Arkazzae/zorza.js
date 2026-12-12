// Clustered forward lighting, per scene: the GPU side of cluster-grid.ts.
// Group 0 bindings 8 (per-cell first/count) and 9 (light indices) are sized
// at scene build (bundles capture group 0) from the light capacity. Each
// frame with enough local lights the grid is rebuilt on the CPU and only the
// changed span of each buffer is uploaded (nothing when lights and camera
// are still). With few lights, or when the index list overflows, the flat
// loop runs instead (frame.clusterDims.w = 0): the choice is a uniform
// branch in lightRange()/lightIndex(), so no extra pipelines exist.

import { createBuffer, type GpuMemory } from '../gpu/resources.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { buildClusters, changedRange, createClusterGrid, CLUSTER_CELLS, type ClusterGrid } from './cluster-grid.ts';
import { F_CLUSTER_DEPTH, F_CLUSTER_DIMS } from './frame-uniforms.ts';
import type { LightList } from './lights.ts';

export type LightCulling = 'auto' | 'flat' | 'clustered';

/**
 * Local lights from which 'auto' switches to clusters. Measured on the
 * reference laptop GPU with scene=lights500 and lights=N (ARCHITECTURE §7):
 * the GPU frame time of the flat loop and the clustered walk cross between
 * 4 and 8 lights at 1920×1080 and between 8 and 16 at 2560×1664, while the
 * CPU build costs 0.02–0.03 ms at that size; 12 sits in the middle.
 */
export const CLUSTER_THRESHOLD = 12;

/** Whether a scene of `lightCapacity` lights under `mode` has a cluster grid: without one it only ever walks flat. */
export function clustersPossible(mode: LightCulling, lightCapacity: number): boolean {
  return mode === 'clustered' || (mode === 'auto' && lightCapacity >= CLUSTER_THRESHOLD);
}
/**
 * Index-list capacity: 64 pairs per light of the light list, and at least 16
 * per cell (a few lights near the camera each cover most of the grid). Pairs
 * beyond it overflow to the flat loop.
 */
const PAIRS_PER_LIGHT = 64;
const PAIRS_PER_CELL = 16;
/** Frames the flat loop is used after an overflow before clusters are tried again. */
const OVERFLOW_BACKOFF = 30;

export interface ClusterLights {
  readonly grid: ClusterGrid | null;
  readonly gridBuffer: GPUBuffer;
  readonly listBuffer: GPUBuffer;
  mode: LightCulling;
  threshold: number;
  readonly range: Int32Array;
  /** Last frame: clustered or flat, CPU ms, bytes uploaded, pairs, dropped pairs. */
  used: boolean;
  ms: number;
  uploadBytes: number;
  entries: number;
  overflow: number;
  /** Frames left before clusters are tried again after an overflow. */
  backoff: number;
}

export function createClusterLights(
  device: GPUDevice, mem: GpuMemory, lightCapacity: number, mode: LightCulling, emptyGrid: GPUBuffer, emptyList: GPUBuffer,
): ClusterLights {
  const enabled = clustersPossible(mode, lightCapacity);
  const capacity = Math.max(CLUSTER_CELLS * PAIRS_PER_CELL, lightCapacity * PAIRS_PER_LIGHT);
  const grid = enabled ? createClusterGrid(capacity) : null;
  return {
    grid,
    gridBuffer: grid ? createBuffer(device, mem, 'cluster grid', CLUSTER_CELLS * 8, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) : emptyGrid,
    listBuffer: grid ? createBuffer(device, mem, 'cluster lights', capacity * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) : emptyList,
    mode, threshold: CLUSTER_THRESHOLD, range: new Int32Array(2),
    used: false, ms: 0, uploadBytes: 0, entries: 0, overflow: 0, backoff: 0,
  };
}

/**
 * Per frame, after the camera is updated: decides flat or clustered, builds
 * and uploads the grid, and writes frame.clusterDims / clusterDepth through
 * the frame uniform arrays. Allocation-free. Only a build is timed: a frame
 * that walks flat reads no clock, since this function, called once a frame
 * and short on that path, stays in V8's baseline tier for thousands of
 * frames, where each double it holds is a heap number.
 */
export function updateClusters(device: GPUDevice, cl: ClusterLights, lights: LightList, camera: Camera, f: Float32Array, u: Uint32Array): void {
  const g = cl.grid;
  const localLights = lights.count - lights.directionalCount;
  cl.used = g !== null && (cl.mode === 'clustered' || (cl.mode === 'auto' && localLights >= cl.threshold));
  cl.uploadBytes = 0;
  if (cl.used && cl.backoff > 0) { cl.backoff--; cl.used = false; }
  if (!cl.used || g === null) {
    u[F_CLUSTER_DIMS + 3] = 0;
    cl.entries = 0;
    cl.ms = 0;
    return;
  }
  const t0 = performance.now();
  const proj = camera.proj, ortho = proj[15] !== 0;
  const n = buildClusters(g, lights.f32, lights.u32, lights.count, camera.view, proj[0], proj[5], camera.near, ortho,
    ortho ? proj[12] : -proj[8], ortho ? proj[13] : -proj[9]);
  cl.entries = n;
  cl.overflow = g.overflow;
  if (g.overflow > 0) {
    // Incomplete lists would drop light: shade with the flat loop, and stop trying for a while.
    cl.used = false;
    cl.backoff = OVERFLOW_BACKOFF;
    u[F_CLUSTER_DIMS + 3] = 0;
    cl.ms = performance.now() - t0;
    return;
  }
  const r = cl.range;
  changedRange(g.grid, g.prevGrid, g.cells * 2, r);
  if (r[1] > r[0]) {
    device.queue.writeBuffer(cl.gridBuffer, r[0] * 4, g.grid.buffer, r[0] * 4, (r[1] - r[0]) * 4);
    cl.uploadBytes += (r[1] - r[0]) * 4;
  }
  // prevList mirrors the GPU only over the previous build's entries; anything beyond them goes up.
  const shared = n < g.prevEntries ? n : g.prevEntries;
  changedRange(g.list, g.prevList, shared, r);
  if (n > shared) { if (r[1] <= r[0]) r[0] = shared; r[1] = n; }
  if (r[1] > r[0]) {
    device.queue.writeBuffer(cl.listBuffer, r[0] * 4, g.list.buffer, r[0] * 4, (r[1] - r[0]) * 4);
    cl.uploadBytes += (r[1] - r[0]) * 4;
  }
  // What was just built is now what the GPU holds (unchanged spans were equal already).
  const pg = g.prevGrid; g.prevGrid = g.grid; g.grid = pg;
  const pl = g.prevList; g.prevList = g.list; g.list = pl;
  g.prevEntries = n;
  u[F_CLUSTER_DIMS] = g.dimX; u[F_CLUSTER_DIMS + 1] = g.dimY; u[F_CLUSTER_DIMS + 2] = g.dimZ; u[F_CLUSTER_DIMS + 3] = 1;
  f[F_CLUSTER_DEPTH] = g.zNear; f[F_CLUSTER_DEPTH + 1] = g.scale; f[F_CLUSTER_DEPTH + 2] = g.bias; f[F_CLUSTER_DEPTH + 3] = 0;
  cl.ms = performance.now() - t0;
}
