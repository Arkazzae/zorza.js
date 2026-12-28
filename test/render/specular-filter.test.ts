// Specular anti-aliasing against its definition (ARCHITECTURE §7). A smooth white metal sphere
// under one directional light, seen along −Z without perspective, so the highlight is one fixed
// half-vector. The definition is the BRDF of src/render/material-layout.ts without any filter, integrated
// over each pixel's square (a box filter; adaptive subdivision, graded towards the highlight).
// The shader is that BRDF evaluated once at each pixel centre, with the kernel the screen-space
// derivatives of a 2×2 quad give, as shaders/forward.wgsl.ts does. Compared: how many pixels a
// highlight lights, how bright its brightest pixel is, how much light it sends to the picture in
// total, and how all three change as the highlight moves between pixel centres.
//
// `node --test test/render/specular-filter.test.ts` prints the figures ARCHITECTURE §7 quotes.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOOTPRINT_MAX, MIN_ROUGHNESS, brdfTerms, distributionGgxFiltered, energyCompensation, footprintKernel, specularAlbedo,
} from '../../src/render/material-layout.ts';
import { linearToSrgb, toneMapNeutral } from '../../src/render/material-layout.ts';

/** Display value, 0–255, of a grey radiance: Khronos PBR Neutral, sRGB, as the output pass. */
const mapped = new Float64Array(3);
const display = (radiance: number): number => 255 * linearToSrgb(Math.min(1, Math.max(0, toneMapNeutral(mapped, radiance, radiance, radiance)[0])));

/** The roughness widening the engine had before the kernel (Tokuyoshi and Kaplanyan 2019, σ² = 0.25, κ = 0.18), kept to show what changed. */
const widenedRoughness = (roughness: number, sum: number): number => Math.sqrt(Math.sqrt(Math.min(roughness ** 4 + Math.min(2 * 0.25 * sum, 0.18), 1)));

/**
 * GGX averaged over a uniform disc of squared radius k instead of the paraboloid: the cheaper member of the same
 * closed-form family (one square root, no logarithm), kept to show why it was not chosen. Per unit solid angle.
 */
function distributionGgxDisc(NoH: number, a: number, k: number): number {
  const a2 = a * a, c2 = NoH * NoH, s2 = 1 - c2, kc = k * c2, ac = a2 * c2;
  const b = s2 + ac - kc, t = Math.sqrt((s2 - kc) ** 2 + ac * (2 * (s2 + kc) + ac));
  return b >= 0 ? (2 * a2) / (Math.PI * t * (t + b)) : (t - b) / (2 * Math.PI * t * kc * c2);
}

type Mode = 'filtered' | 'unfiltered' | 'widened' | 'disc';
const MODES: readonly Mode[] = ['filtered', 'unfiltered', 'widened', 'disc'];

interface Range { min: number; max: number }
const range = (): Range => ({ min: Infinity, max: -Infinity });
const add = (r: Range, v: number): void => { r.min = Math.min(r.min, v); r.max = Math.max(r.max, v); };
const show = (r: Range, digits = 0): string => (r.min.toFixed(digits) === r.max.toFixed(digits) ? r.min.toFixed(digits) : `${r.min.toFixed(digits)}–${r.max.toFixed(digits)}`);

interface Figures {
  /** Pixels brighter than 128 of 255. */
  lit: Range;
  /** Display value of the brightest pixel. */
  peak: Range;
  /** Radiance of the brightest pixel, before tone mapping. */
  peakRadiance: Range;
  /** Radiance summed over the window, as a multiple of the definition's at the same position. */
  energy: Range;
  /** Mean absolute display difference from the definition over the window, the largest of all positions. */
  error: number;
}

/** Sub-pixel positions of the highlight: a 4×4 grid, and the pixel's centre, a corner and two edge midpoints. */
const POSITIONS: readonly (readonly [number, number])[] = (() => {
  const list: [number, number][] = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) list.push([(i + 0.5) / 4, (j + 0.5) / 4]);
  list.push([0.5, 0.5], [0, 0], [0.5, 0], [0, 0.5]);
  return list;
})();
/**
 * Each position is shaded four times, with the highlight's pixel as each of the four pixels of its 2×2 quad:
 * a derivative is the difference between the two pixels of a quad, so the kernel depends on which one it is.
 */
const QUADS: readonly (readonly [number, number])[] = [[0, 0], [1, 0], [0, 1], [1, 1]];
/** Placements of the highlight per sphere: the task's 16 sub-pixel offsets and four more, in each of four quad alignments. */
const PLACEMENTS = POSITIONS.length * QUADS.length;

/**
 * A sphere `radius` pixels in radius whose highlight lies at each of POSITIONS in turn, lit from
 * `light` with radiance `exposure` (π × the display white of a diffuse surface). Returns the
 * figures of the definition and of each mode over a 32×32 window centred on the highlight, the
 * tile of the quality suite's local measure (the whole sphere for a radius up to 13).
 */
function measure(radius: number, roughness: number, exposure: number, light: readonly [number, number, number]): { definition: Figures } & Record<Mode, Figures> {
  const ll = Math.hypot(light[0], light[1], light[2]), lx = light[0] / ll, ly = light[1] / ll, lz = light[2] / ll;
  const hl = Math.hypot(lx, ly, lz + 1), hx = lx / hl, hy = ly / hl, hz = (lz + 1) / hl; // V = (0, 0, 1)
  const a = roughness * roughness;

  let cx = 0, cy = 0; // sphere centre, in pixels
  /**
   * Radiance at a point of the picture with the distribution averaged over kernel `k`, α `alpha`, and `r` for the
   * compensation; `disc` swaps the paraboloid for the uniform disc of squared radius `disc`.
   */
  const radiance = (x: number, y: number, alpha: number, k: number, r: number, disc = 0): number => {
    const nx = (x - cx) / radius, ny = (y - cy) / radius, d2 = nx * nx + ny * ny;
    if (d2 >= 1) return 0;
    const nz = Math.sqrt(1 - d2), NoL = nx * lx + ny * ly + nz * lz;
    if (NoL <= 0) return 0;
    const NoV = Math.max(nz, 1e-4), NoH = Math.min(1, Math.max(0, nx * hx + ny * hy + nz * hz));
    const value = exposure * brdfTerms(NoV, NoL, NoH, hz, alpha, k, 1, 0, energyCompensation(1, specularAlbedo(NoV, r)));
    return disc > 0 ? (value * distributionGgxDisc(NoH, alpha, disc)) / distributionGgxFiltered(NoH, alpha, k) : value;
  };
  const defined = (x: number, y: number): number => radiance(x, y, a, 0, roughness);

  // The definition: ∫ over a square cell, the centre sample against its four quarter-centres. A cell near
  // the highlight is split whatever they say until it is a quarter of the lobe's width (α · radius pixels),
  // because a lobe narrower than a cell falls between its samples.
  const lobe = a * radius;
  let px = 0, py = 0; // the highlight, in pixels
  const integrate = (x0: number, y0: number, size: number, centre: number, depth: number): number => {
    const q = size / 4;
    const f0 = defined(x0 + q, y0 + q), f1 = defined(x0 + 3 * q, y0 + q), f2 = defined(x0 + q, y0 + 3 * q), f3 = defined(x0 + 3 * q, y0 + 3 * q);
    const mean = (f0 + f1 + f2 + f3) / 4;
    const dx = Math.max(x0 - px, 0, px - x0 - size), dy = Math.max(y0 - py, 0, py - y0 - size);
    const near = Math.hypot(dx, dy) < 2 * size && size > lobe / 4;
    if (depth >= 12 || (!near && Math.abs(mean - centre) * size * size <= 1e-7)) return mean * size * size;
    const h = size / 2;
    return integrate(x0, y0, h, f0, depth + 1) + integrate(x0 + h, y0, h, f1, depth + 1) + integrate(x0, y0 + h, h, f2, depth + 1) + integrate(x0 + h, y0 + h, h, f3, depth + 1);
  };

  /** The normal's squared change towards the other pixel of the 2×2 quad, on each axis: what dpdx and dpdy return. */
  const normal = new Float64Array(3);
  const normalAt = (x: number, y: number): boolean => {
    const nx = (x - cx) / radius, ny = (y - cy) / radius, d2 = nx * nx + ny * ny;
    if (d2 >= 1) return false;
    normal[0] = nx; normal[1] = ny; normal[2] = Math.sqrt(1 - d2);
    return true;
  };
  const change = (x: number, y: number, ox: number, oy: number): number => {
    if (!normalAt(x, y)) return 0;
    const nx = normal[0], ny = normal[1], nz = normal[2];
    // Past the silhouette the rasteriser extrapolates the triangle; the pixel on the other side stands in for it.
    if (!normalAt(x + ox, y + oy) && !normalAt(x - ox, y - oy)) return 0;
    return (normal[0] - nx) ** 2 + (normal[1] - ny) ** 2 + (normal[2] - nz) ** 2;
  };

  const HALF = 16, SIDE = 2 * HALF;
  const reference = new Float64Array(SIDE * SIDE);
  const out = { definition: { lit: range(), peak: range(), peakRadiance: range(), energy: range(), error: 0 } } as { definition: Figures } & Record<Mode, Figures>;
  for (const mode of MODES) out[mode] = { lit: range(), peak: range(), peakRadiance: range(), energy: range(), error: 0 };

  for (const [fx, fy] of POSITIONS) {
    // Pixel (i, j) covers [i, i + 1) × [j, j + 1); the highlight lies at (fx, fy), in pixel (0, 0) or on its corner.
    px = fx; py = fy; cx = fx - hx * radius; cy = fy - hy * radius;
    let lit = 0, peak = 0, peakRadiance = 0, total = 0;
    for (let j = -HALF; j < HALF; j++) {
      for (let i = -HALF; i < HALF; i++) {
        const value = integrate(i, j, 1, defined(i + 0.5, j + 0.5), 0);
        reference[(j + HALF) * SIDE + i + HALF] = value;
        const d = display(value);
        if (d > 128) lit++;
        peak = Math.max(peak, d); peakRadiance = Math.max(peakRadiance, value); total += value;
      }
    }
    add(out.definition.lit, lit); add(out.definition.peak, peak); add(out.definition.peakRadiance, peakRadiance); add(out.definition.energy, 1);

    for (const [quadX, quadY] of QUADS) for (const mode of MODES) {
      let mLit = 0, mPeak = 0, mPeakRadiance = 0, mTotal = 0, error = 0;
      for (let j = -HALF; j < HALF; j++) {
        for (let i = -HALF; i < HALF; i++) {
          const x = i + 0.5, y = j + 0.5;
          const changeX = change(x, y, ((i + quadX) & 1) === 0 ? 1 : -1, 0), changeY = change(x, y, 0, ((j + quadY) & 1) === 0 ? 1 : -1);
          let value: number;
          if (mode === 'filtered') value = radiance(x, y, a, footprintKernel(Math.max(changeX, changeY)), roughness);
          else if (mode === 'unfiltered') value = radiance(x, y, a, 0, roughness);
          // The smallest disc that leaves no place between pixel centres uncovered: half the diagonal of a square pixel.
          else if (mode === 'disc') value = radiance(x, y, a, 0, roughness, 0.5 * Math.min(Math.max(changeX, changeY), FOOTPRINT_MAX));
          else { const r = widenedRoughness(roughness, changeX + changeY); value = radiance(x, y, r * r, 0, r); }
          const d = display(value);
          if (d > 128) mLit++;
          mPeak = Math.max(mPeak, d); mPeakRadiance = Math.max(mPeakRadiance, value); mTotal += value;
          error += Math.abs(d - display(reference[(j + HALF) * SIDE + i + HALF]));
        }
      }
      const f = out[mode];
      add(f.lit, mLit); add(f.peak, mPeak); add(f.peakRadiance, mPeakRadiance); add(f.energy, mTotal / total);
      f.error = Math.max(f.error, error / (SIDE * SIDE));
    }
  }
  return out;
}

const KEY: readonly [number, number, number] = [0.548, 0.639, 0.544]; // highlight at N·V 0.88, off both axes
const NAMES: Record<Mode | 'definition', string> = { definition: 'definition', filtered: 'kernel', unfiltered: 'no filter', widened: 'widening before', disc: 'uniform disc' };

function report(t: TestContext, title: string, m: ReturnType<typeof measure>): void {
  t.diagnostic(title);
  for (const key of ['definition', 'filtered', 'unfiltered', 'widened', 'disc'] as const) {
    const f = m[key];
    t.diagnostic(`  ${NAMES[key].padEnd(16)} pixels over 128: ${show(f.lit).padEnd(8)} brightest pixel: ${show(f.peak).padEnd(8)} its radiance: ${show(f.peakRadiance, 2).padEnd(16)}`
      + (key === 'definition' ? '' : ` light in the window: ${show(f.energy, 2)} × the definition's; display difference at most ${f.error.toFixed(2)}`));
  }
}

test('a highlight wider than a pixel keeps the definition\'s size: 38 pixel sphere', (t) => {
  // The smoothest sphere of the quality suite's MetalRoughSpheresNoTextures is about this size.
  const smooth = measure(38, MIN_ROUGHNESS, 2.2, KEY);
  report(t, `radius 38, roughness ${MIN_ROUGHNESS}, ${PLACEMENTS} placements of the highlight`, smooth);
  assert.ok(smooth.definition.lit.min >= 6 && smooth.definition.lit.max <= 10, 'the definition');
  assert.ok(smooth.filtered.lit.min >= smooth.definition.lit.min - 1 && smooth.filtered.lit.max <= smooth.definition.lit.max + 3, `kernel: ${show(smooth.filtered.lit)} pixels`);
  assert.ok(smooth.widened.lit.min >= 10 * smooth.definition.lit.max, `the widening lit ${show(smooth.widened.lit)} pixels`);
  assert.ok(smooth.filtered.error < 0.25 && smooth.widened.error > 25, `display difference ${smooth.filtered.error} against ${smooth.widened.error}`);
  assert.ok(smooth.filtered.peak.min >= 254);
  assert.ok(smooth.filtered.energy.min > 0.8 && smooth.filtered.energy.max < 1.25, `light ${show(smooth.filtered.energy, 2)}`);

  // A lobe wider than the pixel is left alone.
  const rough = measure(38, 0.2, 2.2, KEY);
  report(t, 'radius 38, roughness 0.2', rough);
  assert.ok(Math.abs(rough.filtered.lit.min - rough.definition.lit.min) <= 2 && Math.abs(rough.filtered.lit.max - rough.definition.lit.max) <= 2);
  assert.ok(rough.widened.lit.min > rough.definition.lit.max + 15);
  assert.ok(rough.filtered.error < 0.25 && rough.filtered.energy.min > 0.99 && rough.filtered.energy.max < 1.01);
});

test('a highlight smaller than a pixel neither vanishes nor grows as it moves: 8 pixel sphere', (t) => {
  const bright = measure(8, MIN_ROUGHNESS, 2.2, KEY);
  report(t, `radius 8, roughness ${MIN_ROUGHNESS}, ${PLACEMENTS} placements of the highlight`, bright);
  // Without a filter the highlight is there or not, by where it falls between the pixel centres.
  assert.ok(bright.unfiltered.peak.min < 10 && bright.unfiltered.peak.max > 250 && bright.unfiltered.lit.min === 0);
  assert.ok(bright.unfiltered.energy.min < 0.01 && bright.unfiltered.energy.max > 100);
  // With the kernel it is there at every position, as large as the definition's and no larger.
  assert.ok(bright.definition.peak.min >= 254 && bright.filtered.peak.min >= 254, `brightest pixel ${show(bright.filtered.peak)}`);
  assert.ok(bright.filtered.lit.min >= 1 && bright.filtered.lit.max <= bright.definition.lit.max + 1, `${show(bright.filtered.lit)} pixels, definition ${show(bright.definition.lit)}`);
  assert.ok(bright.widened.lit.min >= 4 * bright.definition.lit.max, `the widening lit ${show(bright.widened.lit)}`);
  assert.ok(bright.filtered.error < 1 && bright.widened.error > 5);
  // The light it sends to the picture stays within a factor 1.5 across placements (0.82–1.21 of the definition's,
  // which is constant by construction; the widening held 1.08–1.15, with a highlight five times the size).
  assert.ok(bright.filtered.energy.min > 0.78 && bright.filtered.energy.max < 1.25, `light ${show(bright.filtered.energy, 2)}`);
  assert.ok(bright.filtered.energy.max / bright.filtered.energy.min < 1.6);
  // A uniform disc as the kernel is cheaper and holds the brightest pixel as well, but the light it sends varies twice as much.
  assert.ok(bright.disc.peak.min >= 254 && bright.disc.energy.max / bright.disc.energy.min > 2.5, `disc: light ${show(bright.disc.energy, 2)}`);

  // A light dim enough that the highlight does not saturate shows the brightness itself.
  const dim = measure(8, MIN_ROUGHNESS, 0.02, KEY);
  report(t, 'the same under a light 110 times dimmer', dim);
  assert.ok(dim.unfiltered.peak.min < 1 && dim.unfiltered.peak.max > 200);
  assert.ok(dim.filtered.peak.min > 60 && dim.filtered.peak.max < dim.definition.peak.max + 10, `brightest pixel ${show(dim.filtered.peak)}, definition ${show(dim.definition.peak)}`);
  assert.ok(dim.widened.peak.max < 0.6 * dim.definition.peak.max, 'the widening dimmed it');
});

test('the kernel holds from a 3 pixel sphere to a highlight near the silhouette', (t) => {
  const tiny = measure(3, MIN_ROUGHNESS, 2.2, KEY);
  report(t, 'radius 3', tiny);
  assert.ok(tiny.filtered.peak.min > 240 && tiny.filtered.lit.min >= 1 && tiny.filtered.lit.max <= tiny.definition.lit.max + 1);
  const medium = measure(16, MIN_ROUGHNESS, 2.2, KEY);
  report(t, 'radius 16', medium);
  assert.ok(medium.filtered.peak.min >= 254 && medium.filtered.lit.max <= medium.definition.lit.max + 1 && medium.filtered.error < 0.5);
  assert.ok(medium.filtered.energy.max / medium.filtered.energy.min < 1.5);
  const head = measure(8, MIN_ROUGHNESS, 2.2, [0, 0, 1]);
  report(t, 'radius 8, highlight facing the viewer', head);
  assert.ok(head.filtered.peak.min >= 254 && head.filtered.energy.max / head.filtered.energy.min < 1.5);
  // N·V 0.59 at the highlight, a pixel and a half from the silhouette: the pixel holds 1.7 times more normals
  // along the radius than across it, and the kernel, which is round, follows the larger. The normal also turns
  // faster from one pixel to the next there than a difference inside a 2×2 quad can tell, so the light varies
  // more (0.55–1.21) than away from the edge.
  const grazing = measure(8, MIN_ROUGHNESS, 2.2, [0.95, 0, -0.3]);
  report(t, 'radius 8, highlight at N·V 0.59', grazing);
  assert.ok(grazing.filtered.peak.min >= 250 && grazing.filtered.lit.min >= 1 && grazing.filtered.lit.max <= grazing.definition.lit.max + 3);
  assert.ok(grazing.filtered.energy.min > 0.5 && grazing.filtered.energy.max / grazing.filtered.energy.min < 2.5, `light ${show(grazing.filtered.energy, 2)}`);
  assert.ok(grazing.unfiltered.peak.min < 10);
});

test('towards the silhouette the highlight stretches along it, and stays far from the widening\'s size', (t) => {
  // The quality suite's rim light, from behind the model: its highlight lies at N·V 0.32, two pixels inside the
  // silhouette of a 38 pixel sphere. The kernel is round and as wide as the pixel is deep in normals along the
  // radius, so it is wider than the pixel along the silhouette, and the visibility term, which it leaves at the
  // pixel centre's, does change across such a pixel: the highlight is up to twice the reference's size.
  const rim: readonly [number, number, number] = [0.199, 0.591, -0.786];
  const large = measure(38, MIN_ROUGHNESS, 1.2, rim);
  report(t, 'radius 38, highlight at N·V 0.32', large);
  assert.ok(large.filtered.lit.min >= large.definition.lit.min && large.filtered.lit.max <= 2 * large.definition.lit.max, `${show(large.filtered.lit)} pixels, definition ${show(large.definition.lit)}`);
  assert.ok(large.widened.lit.min > 7 * large.filtered.lit.max && large.filtered.error < 2 && large.widened.error > 20);
  assert.ok(large.filtered.energy.min > 0.7 && large.filtered.energy.max < 1.3, `light ${show(large.filtered.energy, 2)}`);
  const small = measure(8, MIN_ROUGHNESS, 1.2, rim);
  report(t, 'radius 8, highlight at N·V 0.32', small);
  assert.ok(small.filtered.peak.min >= 254 && small.unfiltered.peak.min < 1 && small.filtered.lit.max <= small.definition.lit.max + 1);
  assert.ok(small.filtered.energy.min > 0.7 && small.filtered.energy.max < 1.5, `light ${show(small.filtered.energy, 2)}`);
});
