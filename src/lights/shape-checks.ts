// The checks the factories of zorzajs/lights share. The light's own numbers (position, direction, range) are checked
// by the engine when the scene is built, as for every light.

import { fail } from '../core/assert.ts';

export type Vector = readonly [number, number, number];

export function finite3(v: ArrayLike<number> | undefined, what: string): Vector {
  if (v === undefined || v.length < 3 || !Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
    fail(`${what}: expected three finite numbers`);
  }
  return [v[0], v[1], v[2]];
}

export function positive(v: number, what: string): number {
  if (!(typeof v === 'number' && v > 0 && v < Infinity)) fail(`${what}: expected a number above 0, not ${String(v)}`);
  return v;
}

/** The up vector of a light pointing along `direction`: as given, not parallel to it; else +Y, or -Z looking up or down. */
export function upVector(up: ArrayLike<number> | undefined, direction: ArrayLike<number> | undefined, what: string): Vector {
  const d = finite3(direction, `${what}: direction`);
  const length = Math.hypot(...d);
  if (!(length > 0)) fail(`${what}: direction must not be zero`);
  const parallel = (u: Vector): boolean => {
    const [a, b, c] = u;
    return Math.hypot(b * d[2] - c * d[1], c * d[0] - a * d[2], a * d[1] - b * d[0]) <= 1e-3 * length * Math.hypot(a, b, c);
  };
  if (up === undefined) return parallel([0, 1, 0]) ? [0, 0, -1] : [0, 1, 0];
  const u = finite3(up, `${what}: up`);
  if (parallel(u)) fail(`${what}: up must not be zero or parallel to the direction`);
  return u;
}
