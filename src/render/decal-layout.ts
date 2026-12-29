// Where the decal buffer of zorzajs/decals keeps its parts, in vec4f: what src/decals/pool.ts writes and the decal
// edits of the forward texts read (shaders/decals.wgsl.ts, shaders/gl/decals.glsl.ts).

import { CLUSTER_CELLS, CLUSTER_X, CLUSTER_Y, CLUSTER_Z } from './cluster-grid.ts';

export { CLUSTER_X, CLUSTER_Y, CLUSTER_Z };

/** vec4f of one record. */
export const DECAL_VEC4 = 9;
/** vec4 index of the cell pairs, two cells a vec4, and of the index lists. The header is vec4 0. */
export const DECAL_GRID_AT = 1;
export const DECAL_LIST_AT: number = DECAL_GRID_AT + CLUSTER_CELLS / 2;
