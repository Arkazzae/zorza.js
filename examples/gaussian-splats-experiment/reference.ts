// What a few splats over flat triangles must look like, computed per pixel on the CPU: the checks compare every
// pixel of a readback with it.

import { linearToSrgb, srgbToLinear } from '../../src/core/math/color.ts';
import { createProjected, alphaAt, projectSplat } from './project.ts';
import type { SplatScene } from './ply.ts';
import type { SplatView } from './renderer.ts';

export interface Surface {
  /** View depth of the surface at a pixel centre, Infinity where there is none. */
  depth(x: number, y: number): number;
  readonly color: readonly [number, number, number];
}

/**
 * RGBA bytes of `order` (back to front) over `surface` and the view's background. `skip` marks pixels left out of a
 * comparison (alpha 0), such as the line where a splat meets the surface.
 */
export function referenceImage(
  scene: SplatScene, order: ArrayLike<number>, view: SplatView, width: number, height: number,
  surface: Surface | null, skip: (x: number, y: number) => boolean = () => false, linear = false,
): Uint8Array {
  // The self-contained renderers blend the colours as encoded; the engine blends linear light and encodes at the end.
  const into = linear ? srgbToLinear : (v: number): number => v, outOf = linear ? linearToSrgb : (v: number): number => v;
  const out = new Uint8Array(width * height * 4);
  const splats = Array.from(order, (i) => {
    const p = createProjected();
    return projectSplat(view.viewProj, width, height, view.near, scene.positions, scene.covariances, i, view.blur, p) ? { p, i } : null;
  }).filter((s) => s !== null);
  const rgb = [0, 0, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = x + 0.5, py = y + 0.5, at = (y * width + x) * 4;
      if (skip(px, py)) continue;
      const wall = surface ? surface.depth(px, py) : Infinity;
      for (let c = 0; c < 3; c++) rgb[c] = into(wall < Infinity ? surface!.color[c] : view.background[c]);
      for (const { p, i } of splats) {
        if (!(p.depth < wall)) continue;
        const a = alphaAt(p, scene.colors[i * 4 + 3] / 255, px, py);
        for (let c = 0; c < 3; c++) rgb[c] = a * into(scene.colors[i * 4 + c] / 255) + (1 - a) * rgb[c];
      }
      for (let c = 0; c < 3; c++) out[at + c] = Math.round(outOf(rgb[c]) * 255);
      out[at + 3] = 255;
    }
  }
  return out;
}

export interface Difference { max: number; mean: number; over2: number; over8: number; compared: number; worst: string }

/** Colour differences of two RGBA images, over the pixels `b` marks (alpha not 0). */
export function difference(a: Uint8Array | Uint8ClampedArray, b: Uint8Array | Uint8ClampedArray): Difference {
  let max = 0, sum = 0, over2 = 0, over8 = 0, compared = 0, worst = '';
  for (let i = 0; i < a.length; i += 4) {
    if (b[i + 3] === 0) continue;
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    compared++;
    sum += d;
    if (d > max) { max = d; worst = `pixel ${i / 4}: ${a[i]},${a[i + 1]},${a[i + 2]} expected ${b[i]},${b[i + 1]},${b[i + 2]}`; }
    if (d > 2) over2++;
    if (d > 8) over8++;
  }
  return { max, mean: sum / compared, over2: over2 / compared, over8: over8 / compared, compared, worst };
}
