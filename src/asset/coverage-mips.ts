// Coverage-preserving mip chains for atlases of tiles drawn alpha-tested (a baked impostor's atlases, TocModel.impostor):
// the chain the packer stores as the atlases' block-compressed variants (tools/pack/impostor.ts) and the one the
// renderer makes for their image fallback, the same levels either way.
//
// Each level is the 2 × 2 average of the one above (sRGB colour in linear light, alpha linear), tiles kept apart: the
// chain stops while a tile is still 4 texels across, so no level mixes two tiles. In each tile, alpha is then scaled so
// that the share of its texels at or above the cutoff stays what it is at level 0: an alpha-tested silhouette keeps its
// weight in the distance instead of eroding. Texels left uncovered take the colour of their covered neighbours
// (dilation), so filtering never pulls a dark fringe in at the silhouette. A cutoff of 0 (no alpha test, a normal atlas)
// leaves alpha as averaged.
//
// Load-time and tool-time code: it allocates.

/** One level: RGBA8, rows top to bottom. */
import { EngineError } from '../core/assert.ts';
export interface CoverageMipLevel {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

const TO_LINEAR = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
const toSrgbByte = (l: number): number => Math.round(Math.min(1, Math.max(0, l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055)) * 255);

/** Levels a tiled atlas keeps: down to tiles of 4 texels. */
export function coverageMipLevels(tile: number): number {
  return Math.max(1, Math.round(Math.log2(tile)) - 1);
}

/**
 * The chain of a square atlas `size` texels across, of tiles `tile` texels across (a power of two from 4), level 0
 * included. `cutoff`: the alpha the tiles are drawn alpha-tested at (0: no alpha test). `srgb`: RGB is sRGB-encoded and
 * averaged in linear light. Throws for a size that is not a whole number of tiles or a tile that is not a power of two.
 */
export function coverageMipChain(rgba: Uint8Array, size: number, tile: number, cutoff: number, srgb: boolean): CoverageMipLevel[] {
  if (!(Number.isInteger(tile) && tile >= 4 && (tile & (tile - 1)) === 0)) throw new EngineError(`coverageMipChain: tile ${tile} is not a power of two from 4`);
  if (!(Number.isInteger(size) && size >= tile && size % tile === 0)) throw new EngineError(`coverageMipChain: size ${size} is not a whole number of ${tile}-texel tiles`);
  if (rgba.length !== size * size * 4) throw new EngineError(`coverageMipChain: expected ${size * size * 4} bytes for ${size} × ${size}, got ${rgba.length}`);
  const grid = size / tile, levels: CoverageMipLevel[] = [{ width: size, height: size, rgba }];
  const want = new Float64Array(grid * grid);
  if (cutoff > 0) for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) want[j * grid + i] = coverage(rgba, size, tile, i, j, cutoff, 1);
  for (let k = 1, w = size >> 1; k < coverageMipLevels(tile); k++, w >>= 1) {
    const src = levels[k - 1].rgba, sw = w * 2, out = new Uint8Array(w * w * 4);
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        for (let c = 0; c < 4; c++) {
          let s = 0;
          for (let d = 0; d < 4; d++) {
            const v = src[((y * 2 + (d >> 1)) * sw + x * 2 + (d & 1)) * 4 + c];
            s += srgb && c < 3 ? TO_LINEAR[v] : v / 255;
          }
          out[o + c] = srgb && c < 3 ? toSrgbByte(s / 4) : Math.round((s / 4) * 255);
        }
      }
    }
    const t = tile >> k;
    for (let j = 0; j < grid; j++) {
      for (let i = 0; i < grid; i++) {
        if (cutoff > 0 && want[j * grid + i] > 0) keepCoverage(out, w, t, i, j, cutoff, want[j * grid + i]);
        dilate(out, w, t, i, j);
      }
    }
    levels.push({ width: w, height: w, rgba: out });
  }
  return levels;
}

/** Share of tile (i, j)'s texels whose alpha times `scale` is at or above `cutoff`. */
function coverage(img: Uint8Array, w: number, t: number, i: number, j: number, cutoff: number, scale: number): number {
  let n = 0;
  for (let y = 0; y < t; y++) for (let x = 0; x < t; x++) if (Math.min(255, img[((j * t + y) * w + i * t + x) * 4 + 3] * scale) >= cutoff * 255) n++;
  return n / (t * t);
}

/**
 * Scales tile (i, j)'s alpha so its coverage at `cutoff` is nearest `want`, changing it as little as that takes: a tile
 * whose coverage already matches keeps its alpha. Coverage grows with the scale in steps (a row of equal alphas crosses
 * at once), so bisect toward the step from scale 1, then take whichever side of it is nearer `want`, the one nearer 1 on
 * a tie.
 */
function keepCoverage(img: Uint8Array, w: number, t: number, i: number, j: number, cutoff: number, want: number): void {
  const at1 = coverage(img, w, t, i, j, cutoff, 1);
  if (at1 === want) return;
  const up = at1 < want;
  // Up: the smallest scale reaching want lies in (1, 16]; down: the largest not above it in [0, 1).
  let lo = up ? 1 : 0, hi = up ? 16 : 1;
  for (let it = 0; it < 24; it++) {
    const mid = 0.5 * (lo + hi), c = coverage(img, w, t, i, j, cutoff, mid);
    if (up ? c < want : c <= want) lo = mid; else hi = mid;
  }
  const dl = Math.abs(coverage(img, w, t, i, j, cutoff, lo) - want), dh = Math.abs(coverage(img, w, t, i, j, cutoff, hi) - want);
  const scale = dl < dh ? lo : dh < dl ? hi : up ? lo : hi;
  if (scale === 1) return;
  for (let y = 0; y < t; y++) for (let x = 0; x < t; x++) {
    const o = ((j * t + y) * w + i * t + x) * 4 + 3;
    img[o] = Math.min(255, Math.round(img[o] * scale));
  }
}

/** Fills tile (i, j)'s uncovered texels with the mean colour of their filled neighbours, ring after ring; alpha stays 0. */
export function dilate(img: Uint8Array, w: number, t: number, i: number, j: number): void {
  const filled = new Uint8Array(t * t), at = (x: number, y: number): number => ((j * t + y) * w + i * t + x) * 4;
  let any = false;
  for (let y = 0; y < t; y++) for (let x = 0; x < t; x++) if (img[at(x, y) + 3] > 0) { filled[y * t + x] = 1; any = true; }
  if (!any) return;
  const next = new Uint8Array(t * t);
  for (let changed = true; changed;) {
    changed = false;
    next.set(filled);
    for (let y = 0; y < t; y++) {
      for (let x = 0; x < t; x++) {
        if (filled[y * t + x]) continue;
        let n = 0, r = 0, g = 0, b = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if ((dx === 0 && dy === 0) || nx < 0 || ny < 0 || nx >= t || ny >= t || !filled[ny * t + nx]) continue;
          const o = at(nx, ny);
          r += img[o]; g += img[o + 1]; b += img[o + 2]; n++;
        }
        if (n === 0) continue;
        const o = at(x, y);
        img[o] = Math.round(r / n); img[o + 1] = Math.round(g / n); img[o + 2] = Math.round(b / n);
        next[y * t + x] = 1;
        changed = true;
      }
    }
    filled.set(next);
  }
}
