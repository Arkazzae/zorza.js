// The projection of one splat to a screen ellipse, on the CPU: the reference the shaders (webgpu.ts, webgl2.ts,
// engine-probe.ts) repeat and the checks compare pixels against.
//
// A 3D Gaussian with covariance S is mapped by the affine approximation of the perspective projection at its centre
// (the EWA construction Kerbl et al. 2023 use): S2 = J S J^T, J the 2x3 derivative of pixel position by world
// position. For clip = M p with rows m0, m1, m3 of M's upper 3x4 and n = clip.xy / clip.w,
//   d n_x / d p = (m0 - n_x m3) / w,   d n_y / d p = (m1 - n_y m3) / w,
// and pixels are x = (n_x + 1) W / 2, y = (1 - n_y) H / 2 (origin top left). Splats are cut off at CUTOFF standard
// deviations.

/** Standard deviations a splat is drawn to. */
export const CUTOFF = 3;
/** Variance in px^2 added on both screen axes against aliasing of splats under a pixel. */
export const BLUR = 0.3;
/** The largest standard deviation on screen, in pixels: bounds the fill of one splat close to the eye. */
export const MAX_SIGMA = 1024;

export interface Projected {
  /** Centre in pixels from the top left. */
  x: number;
  y: number;
  /** Screen covariance in px^2, y down. */
  xx: number;
  xy: number;
  yy: number;
  /** clip.w: the view depth for a perspective camera. */
  depth: number;
}

export function createProjected(): Projected {
  return { x: 0, y: 0, xx: 0, xy: 0, yy: 0, depth: 0 };
}

/**
 * Projects splat `i` with a column-major view-projection. False when its centre is not in front of `near`.
 */
export function projectSplat(
  viewProj: ArrayLike<number>, width: number, height: number, near: number,
  positions: ArrayLike<number>, covariances: ArrayLike<number>, i: number, blur: number, out: Projected,
): boolean {
  const m = viewProj, px = positions[i * 3], py = positions[i * 3 + 1], pz = positions[i * 3 + 2];
  const w = m[3] * px + m[7] * py + m[11] * pz + m[15];
  if (!(w > near)) return false;
  const nx = (m[0] * px + m[4] * py + m[8] * pz + m[12]) / w;
  const ny = (m[1] * px + m[5] * py + m[9] * pz + m[13]) / w;
  const sx = width / 2 / w, sy = -height / 2 / w;
  const ux = (m[0] - nx * m[3]) * sx, uy = (m[4] - nx * m[7]) * sx, uz = (m[8] - nx * m[11]) * sx;
  const vx = (m[1] - ny * m[3]) * sy, vy = (m[5] - ny * m[7]) * sy, vz = (m[9] - ny * m[11]) * sy;
  const o = i * 6;
  const cxx = covariances[o], cxy = covariances[o + 1], cxz = covariances[o + 2];
  const cyy = covariances[o + 3], cyz = covariances[o + 4], czz = covariances[o + 5];
  const ax = cxx * ux + cxy * uy + cxz * uz, ay = cxy * ux + cyy * uy + cyz * uz, az = cxz * ux + cyz * uy + czz * uz;
  const bx = cxx * vx + cxy * vy + cxz * vz, by = cxy * vx + cyy * vy + cyz * vz, bz = cxz * vx + cyz * vy + czz * vz;
  out.x = (nx + 1) * width / 2;
  out.y = (1 - ny) * height / 2;
  out.xx = ux * ax + uy * ay + uz * az + blur;
  out.xy = vx * ax + vy * ay + vz * az;
  out.yy = vx * bx + vy * by + vz * bz + blur;
  out.depth = w;
  return true;
}

/** The splat's alpha at the pixel centre (x, y): opacity * exp(-d^2 / 2), zero past the cut-off. */
export function alphaAt(p: Projected, opacity: number, x: number, y: number): number {
  const det = p.xx * p.yy - p.xy * p.xy;
  if (!(det > 0)) return 0;
  const dx = x - p.x, dy = y - p.y;
  const d2 = (p.yy * dx * dx - 2 * p.xy * dx * dy + p.xx * dy * dy) / det;
  return d2 > CUTOFF * CUTOFF ? 0 : opacity * Math.exp(-0.5 * d2);
}
