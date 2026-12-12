import { fail } from '../core/assert.ts';
import { PI } from '../core/math/deterministic-angle.ts';

export const MAX_POLYGON_VERTICES_2D = 8;

export interface Mass2D {
  /** Area and polar area moment about the centroid, before applying density. */
  readonly area: number;
  readonly inertia: number;
  readonly centerX: number;
  readonly centerY: number;
}

export interface CircleShape2D extends Mass2D {
  readonly kind: 'circle';
  readonly radius: number;
}

export interface PolygonShape2D extends Mass2D {
  readonly kind: 'polygon';
  /** Flat XY pairs in counterclockwise order. */
  readonly vertices: readonly number[];
}

export type Shape2D = CircleShape2D | PolygonShape2D;

export function circleShape2D(radius: number): CircleShape2D {
  const area = PI * radius * radius, inertia = area * radius * radius / 2;
  if (!(radius > 0) || !(area > 0) || !(inertia > 0) || !Number.isFinite(inertia)) {
    fail('2D circle: radius must give finite positive area and inertia');
  }
  return Object.freeze({ kind: 'circle', radius, area, inertia, centerX: 0, centerY: 0 });
}

export function boxShape2D(width: number, height: number): PolygonShape2D {
  if (!(width > 0 && height > 0) || !Number.isFinite(width + height)) fail('2D box: expected positive width and height');
  const x = width / 2, y = height / 2;
  return convexShape2D([-x, -y, x, -y, x, y, -x, y]);
}

export function convexShape2D(input: ArrayLike<number>): PolygonShape2D {
  const n = input.length / 2;
  if (!Number.isInteger(n) || n < 3 || n > MAX_POLYGON_VERTICES_2D) fail('2D polygon: expected 3 to 8 XY pairs');
  const vertices = Array.from(input);
  if (!vertices.every(Number.isFinite)) fail('2D polygon: vertices must be finite');
  // Integrate near the polygon, so a valid shape keeps its mass properties
  // when its authored origin is far away.
  const ox = vertices[0], oy = vertices[1];
  let twiceArea = 0, mx = 0, my = 0, moment = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, x = vertices[i * 2] - ox, y = vertices[i * 2 + 1] - oy;
    const u = vertices[j * 2] - ox, v = vertices[j * 2 + 1] - oy;
    const cross = x * v - y * u;
    twiceArea += cross;
    mx += (x + u) * cross;
    my += (y + v) * cross;
    moment += cross * (x * x + x * u + u * u + y * y + y * v + v * v);
  }
  const sign = Math.sign(twiceArea), area = Math.abs(twiceArea) / 2;
  if (!(area > 0) || !Number.isFinite(area)) fail('2D polygon: expected a finite nonzero area');
  for (let i = 0; i < n; i++) {
    const a = i * 2, b = ((i + 1) % n) * 2;
    const dx = vertices[b] - vertices[a], dy = vertices[b + 1] - vertices[a + 1];
    for (let k = 0; k < n; k++) {
      if (k === i || k * 2 === b) continue;
      const cross = dx * (vertices[k * 2 + 1] - vertices[a + 1]) - dy * (vertices[k * 2] - vertices[a]);
      if (!(sign * cross > 0)) fail('2D polygon: vertices must form a strictly convex boundary');
    }
  }
  const cx = mx / (3 * twiceArea), cy = my / (3 * twiceArea);
  const inertia = sign * moment / 12 - area * (cx * cx + cy * cy);
  if (!(inertia > 0) || !Number.isFinite(inertia)) fail('2D polygon: expected finite positive inertia');
  if (sign < 0) {
    for (let i = 1, j = n - 1; i < j; i++, j--) {
      const x = vertices[i * 2], y = vertices[i * 2 + 1];
      vertices[i * 2] = vertices[j * 2]; vertices[i * 2 + 1] = vertices[j * 2 + 1];
      vertices[j * 2] = x; vertices[j * 2 + 1] = y;
    }
  }
  return Object.freeze({ kind: 'polygon', vertices: Object.freeze(vertices), area, inertia, centerX: ox + cx, centerY: oy + cy });
}
