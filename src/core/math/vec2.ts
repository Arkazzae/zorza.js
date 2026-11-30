// 2-component vectors on Float32Array. fn(out, a, b?) → out; only create() allocates.

export type Vec2 = Float32Array;
export type Vec2Like = ArrayLike<number>;

export function create(x = 0, y = 0): Vec2 {
  const out = new Float32Array(2);
  out[0] = x; out[1] = y;
  return out;
}

export function set(out: Vec2, x: number, y: number): Vec2 {
  out[0] = x; out[1] = y;
  return out;
}

export function copy(out: Vec2, a: Vec2Like): Vec2 {
  out[0] = a[0]; out[1] = a[1];
  return out;
}

export function add(out: Vec2, a: Vec2Like, b: Vec2Like): Vec2 {
  out[0] = a[0] + b[0]; out[1] = a[1] + b[1];
  return out;
}

export function sub(out: Vec2, a: Vec2Like, b: Vec2Like): Vec2 {
  out[0] = a[0] - b[0]; out[1] = a[1] - b[1];
  return out;
}

export function scale(out: Vec2, a: Vec2Like, s: number): Vec2 {
  out[0] = a[0] * s; out[1] = a[1] * s;
  return out;
}

export function dot(a: Vec2Like, b: Vec2Like): number {
  return a[0] * b[0] + a[1] * b[1];
}

export function length(a: Vec2Like): number {
  return Math.sqrt(a[0] * a[0] + a[1] * a[1]);
}

export function normalize(out: Vec2, a: Vec2Like): Vec2 {
  const l2 = a[0] * a[0] + a[1] * a[1];
  const s = l2 > 0 ? 1 / Math.sqrt(l2) : 0;
  out[0] = a[0] * s; out[1] = a[1] * s;
  return out;
}

export function lerp(out: Vec2, a: Vec2Like, b: Vec2Like, t: number): Vec2 {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  return out;
}
