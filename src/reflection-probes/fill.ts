// How each level of a probe is resampled from an environment's prefiltered cube, for both backends.

/**
 * The cube's mip level for mip `level` of `levels` of a probe, read from a cube whose last level is `maxMip`. Level 0
 * is the sharpest; above it the roughness is 2^(level − last), as the cube's own levels are 2^(mip − maxMip)
 * (render/environment-bake.ts).
 */
export function fillLod(level: number, levels: number, maxMip: number): number {
  return level === 0 ? 0 : Math.max(0, maxMip + level - (levels - 1));
}

/**
 * Places to read along each side of one texel of that level, for a probe `size` texels a side from `faceSize` faces.
 * The cube's sharper levels are blurred for roughness, not for size, so a coarse texel averages rather than reads one.
 */
export function fillTaps(level: number, size: number, faceSize: number, lod: number): number {
  // A face spans a quarter turn and the square a whole sphere: about two faces along its side.
  return Math.max(1, Math.min(8, Math.ceil(2 * faceSize / (size >> level) / 2 ** lod)));
}
