// A box with rounded edges and corners. Every point of its surface is a point of the inner box (the box shrunk by
// the radius) pushed out by the radius along the normal. Each face takes the half of every adjoining round up to
// 45°, where its neighbour takes over with the same points, so the surface is closed and smooth.

import { fail } from '../core/assert.ts';
import { box, count, finite, Surface, type Geometry } from './primitives.ts';

export interface RoundedBoxOptions {
  /** Outer width, height and depth in metres, or one number for a cube (default 1). */
  size?: number | ArrayLike<number>;
  /** Radius of the rounds in metres (default 0.1), clamped to half the smallest side; 0 gives a box. */
  radius?: number;
  /** Rows across each face's half of a round, so a quarter circle has twice as many (default 2). */
  segments?: number;
}

/** One axis of a face: the inner box's coordinate, the normal's lean towards the edge, the place along the face 0..1. */
interface Sample { core: number; lean: number; at: number }

function samples(inner: number, radius: number, segments: number): Sample[] {
  const length = 2 * inner + radius * Math.PI / 2, out: Sample[] = [];
  for (let i = segments; i >= 0; i--) {
    const angle = (Math.PI / 4) * (i / segments);
    // Exactly 1 at 45°, where two faces must produce the same vertex.
    out.push({ core: -inner, lean: i === segments ? -1 : -Math.tan(angle), at: radius * (Math.PI / 4 - angle) / length });
  }
  // With no flat part (the radius is half this side) the two rounds share their middle row.
  for (let i = inner > 0 ? 0 : 1; i <= segments; i++) {
    const angle = (Math.PI / 4) * (i / segments);
    out.push({ core: inner, lean: i === segments ? 1 : Math.tan(angle), at: (radius * (Math.PI / 4 + angle) + 2 * inner) / length });
  }
  return out;
}

/**
 * A box of outer `size` with its edges and corners rounded to `radius`, centred at the origin. Six groups, one per
 * face, in box's order (+x, −x, +y, −y, +z, −z), each a grid of its own vertices with box's image direction and uv
 * that runs by distance over the surface. Normals are smooth. With `radius` 0 it is exactly `box`.
 * @example
 * const crate = buildMesh({ name: 'crate', ...geometry.roundedBox({ size: [1, 1, 1], radius: 0.08 }) });
 */
export function roundedBox(options: RoundedBoxOptions = {}): Geometry {
  const fn = 'roundedBox';
  const { size = 1, radius = 0.1, segments = 2 } = options;
  const sides = typeof size === 'number' ? [size, size, size] : [size?.[0], size?.[1], size?.[2]];
  for (let i = 0; i < 3; i++) if (!(finite(fn, `size[${i}]`, sides[i]) > 0)) fail(`${fn}: size[${i}] is ${sides[i]}, not positive`);
  if (!(finite(fn, 'radius', radius) >= 0)) fail(`${fn}: radius is ${radius}, not at least 0`);
  const n = count(fn, 'segments', segments);
  if (n > 256) fail(`${fn}: segments is ${segments}, more than 256`);
  const r = Math.min(radius, Math.min(...sides) / 2);
  if (r === 0) return box(sides[0], sides[1], sides[2]);
  const inner = sides.map(s => Math.max(0, s / 2 - r));
  const rows = inner.map(half => samples(half, r, n));
  const mesh = new Surface();
  for (let slot = 0; slot < 6; slot++) {
    const face = slot >> 1, side = slot % 2 ? -1 : 1, start = mesh.indices.length, first = mesh.positions.length / 3;
    // box's face basis: which axes run across and down the image, and in which direction.
    const h = face === 0 ? 2 : 0, v = face === 1 ? 2 : 1;
    const sh = face === 0 ? -side : face === 2 ? side : 1, sv = face === 1 ? side : -1;
    for (const down of rows[v]) {
      for (const across of rows[h]) {
        const d = [0, 0, 0], core = [0, 0, 0];
        d[face] = side; d[h] = sh * across.lean; d[v] = sv * down.lean;
        core[face] = side * inner[face]; core[h] = sh * across.core; core[v] = sv * down.core;
        const length = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
        const normal: [number, number, number] = [d[0] / length, d[1] / length, d[2] / length];
        mesh.vertex([core[0] + r * normal[0], core[1] + r * normal[1], core[2] + r * normal[2]], normal, across.at, 1 - down.at);
      }
    }
    mesh.grid(rows[h].length - 1, rows[v].length - 1, undefined, first);
    mesh.group(slot, start);
  }
  return mesh.finish();
}
