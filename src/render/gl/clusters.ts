// Clustered lamps on WebGL 2: the GPU side of cluster-grid.ts, as cluster-lights.ts is on WebGPU. There is no
// storage buffer and no spare fragment texture unit, so the grid lies in the lights table behind the light records
// (shaders/gl/clusters.glsl.ts says how). Each frame, and each view of one, the grid is built on the CPU for the
// camera and only the words that differ from what the table holds are written. A first-person layer has a region of
// its own, one cell with the lamps that reach it (first-person-core.ts cullLights).

import { clusterGlsl } from '../../../shaders/gl/clusters.glsl.ts';
import { fail } from '../../core/assert.ts';
import { COUNT_NONE, record as own, type GpuMemory } from '../../gpu/resources.ts';
import type { Camera } from '../../scene-contract/camera.ts';
import { CLUSTER_THRESHOLD } from '../backend.ts';
import { buildCameraClusters, createClusterGrid, CLUSTER_CELLS, type ClusterGrid } from '../cluster-grid.ts';
import type { LightCulling } from '../cluster-lights.ts';
import type { LayerCore } from '../first-person-core.ts';
import { lightCount, LIGHT_FLOATS, type LightList } from '../lights.ts';
import { F_CLUSTER_DEPTH, F_CLUSTER_DIMS } from '../material-layout.ts';
import type { Stats } from '../stats.ts';
import { writeGlTable, type GlTable } from './tables.ts';

export { clusterGlsl };

/** A cell's count has 12 bits and its first index 20. */
export const GL_CLUSTER_LAMPS = 4095;
/** The index list's capacity, as on WebGPU (cluster-lights.ts). */
const PAIRS_PER_LIGHT = 64;
const PAIRS_PER_CELL = 16;
/** Frames the flat walk is used after an overflow before clusters are tried again. */
const OVERFLOW_BACKOFF = 30;

function pairCapacity(lightCapacity: number): number {
  return Math.max(CLUSTER_CELLS * PAIRS_PER_CELL, lightCapacity * PAIRS_PER_LIGHT);
}

/** Texels the lights table takes behind its `records` light records: the grid, then the first-person layer's cell. */
export function glClusterTexels(lightCapacity: number, records: number): number {
  if (lightCapacity > GL_CLUSTER_LAMPS) {
    fail(`createScene: maxLights ${lightCapacity}: clustered lamps on WebGL 2 take at most ${GL_CLUSTER_LAMPS}; pass lightCulling: 'flat'`);
  }
  return CLUSTER_CELLS / 4 + pairCapacity(lightCapacity) / 4 + 1 + Math.ceil(records / 4);
}

export interface GlClusters {
  mode: LightCulling;
  /** Before the frame block is uploaded: builds the camera's grid, writes it and the block's cluster fields. */
  build(camera: Camera, f: Float32Array, u: Uint32Array, stats: Stats): void;
  /** Before the first-person layer's frame block is uploaded: its one cell, from the lamps that reach the layer. */
  layer(core: LayerCore): void;
}

/**
 * The clusters of a scene whose lights table has glClusterTexels(lightCapacity, lights.capacity) texels behind its
 * records.
 */
export function createGlClusters(
  gl: WebGL2RenderingContext, mem: GpuMemory, lights: LightList<GlTable>, lightCapacity: number, mode: LightCulling,
): GlClusters {
  const grid: ClusterGrid = createClusterGrid(pairCapacity(lightCapacity));
  const base = lights.capacity * (LIGHT_FLOATS / 4);
  const layerBase = base + CLUSTER_CELLS / 4 + grid.capacity / 4;
  // What the table holds: the cells' words, then the indices; and the layer's cell and indices.
  const held = new Uint32Array(CLUSTER_CELLS + grid.capacity);
  const layerHeld = new Uint32Array(4 + Math.ceil(lights.capacity / 4) * 4);
  // The same texture, each region with a view of its own CPU copy (writeGlTable keeps one per table object).
  const region: GlTable = { ...lights.buffer, source: null, view: null };
  const layerRegion: GlTable = { ...lights.buffer, source: null, view: null };
  let backoff = 0, shown: Stats | null = null;

  /** Writes words [first, last] of `copy`, widened to whole texels, at texel `at`. Returns the bytes. */
  function write(table: GlTable, at: number, copy: Uint32Array, first: number, last: number): number {
    if (last < 0) return 0;
    const from = first & ~3, to = (last | 3) + 1;
    writeGlTable(gl, table, at * 16 + from * 4, copy.buffer, from * 4, (to - from) * 4);
    return (to - from) * 4;
  }

  // The statistics are the drawn scene's: a released scene leaves none behind.
  own(mem, {
    gl, label: 'clusters', destroy: () => {
      if (shown !== null) shown.clustered = shown.clusterEntries = shown.clusterOverflow = shown.clusterUploadBytes = 0;
    },
  }, COUNT_NONE, 0);

  const clusters: GlClusters = {
    mode,
    build(camera, f, u, stats) {
      shown = stats;
      const local = lightCount(lights) - lights.directionalCount;
      let used = clusters.mode === 'clustered' || (clusters.mode === 'auto' && local >= CLUSTER_THRESHOLD);
      if (used && backoff > 0) { backoff--; used = false; }
      let entries = 0, bytes = 0, ms = 0;
      if (used) {
        const t0 = performance.now();
        entries = buildCameraClusters(grid, lights.f32, lights.u32, lights.count, camera);
        stats.clusterOverflow = grid.overflow;
        if (grid.overflow > 0) {
          // Incomplete lists would drop light: shade with the flat walk, and stop trying for a while.
          used = false;
          backoff = OVERFLOW_BACKOFF;
        } else {
          let first = -1, last = -1;
          for (let c = 0; c < CLUSTER_CELLS; c++) {
            const word = (grid.grid[c * 2] | (grid.grid[c * 2 + 1] << 20)) >>> 0;
            if (held[c] === word) continue;
            held[c] = word;
            if (first < 0) first = c;
            last = c;
          }
          bytes = write(region, base, held, first, last);
          first = -1; last = -1;
          for (let k = 0; k < entries; k++) {
            const at = CLUSTER_CELLS + k, light = grid.list[k];
            if (held[at] === light) continue;
            held[at] = light;
            if (first < 0) first = at;
            last = at;
          }
          bytes += write(region, base, held, first, last);
          u[F_CLUSTER_DIMS] = grid.dimX; u[F_CLUSTER_DIMS + 1] = grid.dimY; u[F_CLUSTER_DIMS + 2] = grid.dimZ;
          f[F_CLUSTER_DEPTH] = grid.zNear; f[F_CLUSTER_DEPTH + 1] = grid.scale; f[F_CLUSTER_DEPTH + 2] = grid.bias;
          f[F_CLUSTER_DEPTH + 3] = base;
        }
        ms = performance.now() - t0;
      }
      u[F_CLUSTER_DIMS + 3] = used ? 1 : 0;
      stats.clustered = used ? 1 : 0;
      stats.clusterEntries = entries;
      stats.clusterUploadBytes = bytes;
      stats.cpuMs.cluster = ms;
    },
    layer(core) {
      if (core.frameU32[F_CLUSTER_DIMS + 3] === 0) return;
      core.cullLights(lights);
      const count = core.cell[1];
      let first = -1, last = -1;
      const word = (count << 20) >>> 0;
      if (layerHeld[0] !== word) { layerHeld[0] = word; first = 0; last = 0; }
      for (let k = 0; k < count; k++) {
        if (layerHeld[4 + k] === core.lights[k]) continue;
        layerHeld[4 + k] = core.lights[k];
        if (first < 0) first = 4 + k;
        last = 4 + k;
      }
      write(layerRegion, layerBase, layerHeld, first, last);
      core.frame[F_CLUSTER_DEPTH + 3] = layerBase;
    },
  };
  return clusters;
}
