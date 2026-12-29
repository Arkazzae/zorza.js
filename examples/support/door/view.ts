// Where a world point lands in a picture, and what is there.

import type { Camera } from '../../../src/index.ts';
import type { Vec3 } from './glb.ts';

export type Rgb = readonly [number, number, number];

/** The pixel of a `width` × `height` picture that `camera` shows `point` at, from the top left. */
export function project(camera: Camera, point: Vec3, width: number, height: number): [number, number] {
  const m = camera.viewProj, [x, y, z] = point;
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const nx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w, ny = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
  return [Math.round((nx + 1) / 2 * width), Math.round((1 - ny) / 2 * height)];
}

export function pixel(data: Uint8ClampedArray, width: number, [x, y]: [number, number]): Rgb {
  const i = 4 * (y * width + x);
  return [data[i], data[i + 1], data[i + 2]];
}

export const isRed = ([r, g, b]: Rgb): boolean => r > 60 && r > 3 * g && r > 3 * b;

/** Mean absolute channel difference over the pixels `keep` admits. */
export function meanDiff(a: Uint8ClampedArray, b: Uint8ClampedArray, width: number, keep: (x: number, y: number) => boolean = () => true): number {
  let sum = 0, count = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (!keep((i / 4) % width, Math.floor(i / 4 / width))) continue;
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    count += 3;
  }
  return count > 0 ? sum / count : 0;
}

export const text = (c: Rgb): string => c.join(' ');
