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
