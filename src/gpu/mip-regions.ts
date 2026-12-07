// Which texels of each mip level a change to a rectangle of level 0 reaches, so an edit that writes the rectangle can
// refresh those and no others (scene edits, src/scene/edits.ts writeTextureRegion). The rule is the one generateMips
// (mipmaps.ts) computes a level by: each texel is a bilinear sample of the level above at the texel's centre, clamped
// at the edges, levels being max(1, size >> level) texels wide. No device: both backends size their refresh with it.
//
// A level texel i samples the level above (p texels) at s = (i + 0.5)·p/q − 0.5 (q: the level's own size) and reads
// texels floor(s) and floor(s) + 1. When p = 2q, s = 2i + 0.5 lies halfway between texel centres and the two texels are
// exact. Otherwise s can fall near a texel boundary, where the GPU's sub-texel precision decides which pair it reads, so
// the range is widened by a texel on each side. Recomputing a texel that did not change gives the value it had, so a
// wider region costs work, never correctness.

/** Texels of a level of a `size`-texel side. */
export function mipLevelSize(size: number, level: number): number {
  return Math.max(1, size >> level);
}

/**
 * The texels [lo, hi) of a level of `dst` texels whose sample of the level above (`src` texels) reads any of its
 * texels [a, b). Integer arithmetic: exact for any size a texture can have.
 */
export function mipRange(src: number, dst: number, a: number, b: number): [number, number] {
  if (src !== 2 * dst) { a = Math.max(0, a - 1); b = Math.min(src, b + 1); }
  // Texel i reads floor(s) and floor(s) + 1, s = ((2i + 1)·src − dst) / (2·dst): it reaches [a, b) when s ≥ a − 1 and
  // s < b, that is (2i + 1)·src − dst ≥ 2·dst·(a − 1) and (2i + 1)·src − dst < 2·dst·b.
  const lo = Math.ceil((2 * dst * (a - 1) + dst - src) / (2 * src));
  const hi = Math.ceil((2 * dst * b + dst - src) / (2 * src));
  return [Math.max(0, lo), Math.min(dst, hi)];
}

/**
 * The rectangle of every level a write of w × h texels at (x, y) of level 0 changes: four integers per level (x0, y0,
 * x1, y1, the end exclusive), level 0 being the write itself.
 */
export function mipRegions(width: number, height: number, levels: number, x: number, y: number, w: number, h: number): Int32Array {
  const out = new Int32Array(levels * 4);
  let x0 = x, y0 = y, x1 = x + w, y1 = y + h;
  out[0] = x0; out[1] = y0; out[2] = x1; out[3] = y1;
  for (let level = 1; level < levels; level++) {
    const pw = mipLevelSize(width, level - 1), ph = mipLevelSize(height, level - 1);
    const qw = mipLevelSize(width, level), qh = mipLevelSize(height, level);
    [x0, x1] = mipRange(pw, qw, x0, x1);
    [y0, y1] = mipRange(ph, qh, y0, y1);
    out.set([x0, y0, x1, y1], level * 4);
  }
  return out;
}
