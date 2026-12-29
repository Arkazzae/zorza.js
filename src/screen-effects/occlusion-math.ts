// CPU twins of two formulas of shaders/screen-occlusion.wgsl.ts. The arc integral of ground-truth ambient occlusion is
// J. Jimenez et al., "Practical Realtime Strategies for Accurate Indirect Occlusion" (2016), equation 7.

/**
 * The cosine-weighted visibility of one side of a slice, from the view vector to the horizon at angle `h`, for a normal
 * whose projection into the slice is at angle `gamma`. Angles from the view vector, positive to one side. The two sides
 * of a slice add up; an open slice facing the camera gives 1.
 */
export function sliceArc(h: number, gamma: number): number {
  return 0.25 * (Math.cos(gamma) + 2 * h * Math.sin(gamma) - Math.cos(2 * h - gamma));
}

/**
 * The share of a reflection ray that stays behind the near plane, from the clip z and w of its two ends. Reverse-Z clip
 * depth reaches w on the near plane under both projections; w is the view depth only under perspective.
 */
export function rayReach(z0: number, w0: number, z1: number, w1: number): number {
  const room0 = w0 - z0, room1 = w1 - z1;
  return room1 < 0 ? Math.max(room0, 0) / Math.max(room0 - room1, 1e-6) * 0.99 : 1;
}
