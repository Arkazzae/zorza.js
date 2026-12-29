// The light a `lit` particle takes from one lamp, worked out on the CPU: the engine's inverse square with its range
// window (and a spot's cone), times the soft wrap (1 + n·L) / 2π round the particle's ball. For a white particle
// with alpha 1 and a normal towards the camera, that is the scene-linear colour of its centre.

export interface TwinLamp {
  readonly position: readonly [number, number, number];
  readonly intensity: number;
  readonly range: number;
  /** A spot's axis and angles (radians). */
  readonly cone?: { readonly direction: readonly [number, number, number]; readonly inner: number; readonly outer: number };
}

export function lampOnParticle(lamp: TwinLamp, at: readonly [number, number, number], n: readonly [number, number, number]): number {
  const to = [lamp.position[0] - at[0], lamp.position[1] - at[1], lamp.position[2] - at[2]];
  const d = Math.hypot(to[0], to[1], to[2]);
  if (d >= lamp.range) return 0;
  const L = to.map(c => c / d);
  const window = 1 - (d / lamp.range) ** 4;
  let spot = 1;
  if (lamp.cone !== undefined) {
    const a = lamp.cone.direction, l = Math.hypot(a[0], a[1], a[2]);
    const cos = -(L[0] * a[0] + L[1] * a[1] + L[2] * a[2]) / l;
    const outer = Math.cos(lamp.cone.outer), inner = Math.cos(lamp.cone.inner);
    spot = Math.min(1, Math.max(0, (cos - outer) / (inner - outer)));
  }
  const wrap = (1 + n[0] * L[0] + n[1] * L[1] + n[2] * L[2]) / (2 * Math.PI);
  return lamp.intensity * window * window * spot * spot / (d * d) * wrap;
}

/** The 8-bit sRGB value of a scene-linear one with tone mapping 'none' at exposure 1. */
export function srgb8(linear: number): number {
  const c = Math.min(1, Math.max(0, linear));
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
}

/**
 * Where one force takes a particle at `p` of this age (shaders/particles-forces.wgsl.ts applyForce): `force` is its
 * eight floats, the centre and reach, then the swirl's unit axis (zero for a push) and the strength.
 */
export function pushOnParticle(p: readonly [number, number, number], force: ArrayLike<number>, age: number): [number, number, number] {
  const c = [force[0], force[1], force[2]], reach = force[3], axis = [force[4], force[5], force[6]], strength = force[7];
  const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]], d2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  if (d2 >= reach * reach) return [p[0], p[1], p[2]];
  const amount = (1 - d2 / (reach * reach)) ** 2 * strength;
  if (axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2] > 0.5) {
    const cos = Math.cos(amount * age), sin = Math.sin(amount * age), along = (axis[0] * d[0] + axis[1] * d[1] + axis[2] * d[2]) * (1 - cos);
    const across = [axis[1] * d[2] - axis[2] * d[1], axis[2] * d[0] - axis[0] * d[2], axis[0] * d[1] - axis[1] * d[0]];
    return [0, 1, 2].map(a => c[a] + d[a] * cos + across[a] * sin + axis[a] * along) as [number, number, number];
  }
  const n = d2 > 1e-12 ? d.map(x => x / Math.sqrt(d2)) : [0, 1, 0];
  const move = Math.max(amount, -Math.sqrt(d2));
  return [p[0] + n[0] * move, p[1] + n[1] * move, p[2] + n[2] * move];
}
