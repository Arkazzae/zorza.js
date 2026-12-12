import type { MeshDesc } from './content-types.ts';

/** The geometry has vertex colours. */
export const FEATURE_COLORS = 1 << 8;
/** The geometry has morph targets. */
export const FEATURE_MORPH = 1 << 25;
/** The geometry carries a second material UV vertex stream. */
export const FEATURE_SECONDARY_UV = 1 << 29;

/** The geometry bits of the material feature word shared by editing and rendering. */
export function geometryFeatures(mesh: Pick<MeshDesc, 'vertexColors' | 'morph' | 'secondaryUv'>): number {
  return (mesh.vertexColors === true ? FEATURE_COLORS : 0) | (mesh.morph ? FEATURE_MORPH : 0) | (mesh.secondaryUv ? FEATURE_SECONDARY_UV : 0);
}
