// The matrices that place a DOM element in a 3D scene, from the camera the engine drew with. Pure arithmetic, no DOM.
// Matrices are column-major, as the engine's and CSS matrix3d's. Numbers travel in typed arrays: a call V8 does not
// inline boxes each fractional argument, and a still frame must allocate nothing.
//
// One matrix3d per element carries the whole projection, perspective or orthographic, so no CSS `perspective` property
// is used (CSS Transforms Level 2: the browser divides x, y and z by w).

/** A frame from `pose` = [x, y, z, qx, qy, qz, qw, sx, sy, sz]: scale along its own axes, turn, move. */
export function frameMatrix(out: Float64Array, pose: Float64Array): void {
  const x = pose[3], y = pose[4], z = pose[5], w = pose[6];
  // A quaternion of any length turns the same way.
  const n = 2 / (x * x + y * y + z * z + w * w);
  const xx = x * x * n, yy = y * y * n, zz = z * z * n, xy = x * y * n, xz = x * z * n, yz = y * z * n;
  const wx = w * x * n, wy = w * y * n, wz = w * z * n;
  const sx = pose[7], sy = pose[8], sz = pose[9];
  out[0] = (1 - yy - zz) * sx; out[1] = (xy + wz) * sx; out[2] = (xz - wy) * sx; out[3] = 0;
  out[4] = (xy - wz) * sy; out[5] = (1 - xx - zz) * sy; out[6] = (yz + wx) * sy; out[7] = 0;
  out[8] = (xz + wy) * sz; out[9] = (yz - wx) * sz; out[10] = (1 - xx - yy) * sz; out[11] = 0;
  out[12] = pose[0]; out[13] = pose[1]; out[14] = pose[2]; out[15] = 1;
}

/** `out` = `parent` · `out`, both affine. */
export function nest(out: Float64Array, parent: Float64Array): void {
  for (let c = 0; c < 16; c += 4) {
    const a = out[c], b = out[c + 1], d = out[c + 2], e = out[c + 3];
    for (let r = 0; r < 4; r++) out[c + r] = parent[r] * a + parent[4 + r] * b + parent[8 + r] * d + parent[12 + r] * e;
  }
}

/** The element's box in the place's units, a column per CSS pixel axis: written and read by cssMatrix only. */
const local = new Float64Array(16);

/**
 * The CSS matrix of an element centred on the origin of `place`. `size` = [width, height, world units per CSS pixel,
 * viewport width, viewport height, depth scale], sizes in CSS pixels, seen through `viewProj` (reverse-Z). The
 * element's own box must sit at the viewport's top-left corner with `transform-origin: 0 0`. Its front, and CSS +z
 * inside it, face the place's +Z. The z it writes grows towards the viewer, for the browser's 3D sorting.
 */
export function cssMatrix(out: Float64Array, viewProj: ArrayLike<number>, place: Float64Array, size: Float64Array): void {
  // Element pixels (u, v, z) → the place's units: x = (u − width/2)·unit, y = (height/2 − v)·unit, z = z·unit.
  const unit = size[2], tx = -size[0] * 0.5 * unit, ty = size[1] * 0.5 * unit;
  for (let r = 0; r < 4; r++) {
    local[r] = place[r] * unit;
    local[4 + r] = -place[4 + r] * unit;
    local[8 + r] = place[8 + r] * unit;
    local[12 + r] = place[r] * tx + place[4 + r] * ty + place[12 + r];
  }
  const hw = size[3] * 0.5, hh = size[4] * 0.5, depthScale = size[5];
  for (let c = 0; c < 16; c += 4) {
    const a = local[c], b = local[c + 1], d = local[c + 2], e = local[c + 3];
    const x = viewProj[0] * a + viewProj[4] * b + viewProj[8] * d + viewProj[12] * e;
    const y = viewProj[1] * a + viewProj[5] * b + viewProj[9] * d + viewProj[13] * e;
    const z = viewProj[2] * a + viewProj[6] * b + viewProj[10] * d + viewProj[14] * e;
    const w = viewProj[3] * a + viewProj[7] * b + viewProj[11] * d + viewProj[15] * e;
    // Clip space → CSS pixels, y down; the divide by w stays with the browser.
    out[c] = hw * (x + w);
    out[c + 1] = hh * (w - y);
    out[c + 2] = depthScale * z;
    out[c + 3] = w;
  }
}

/**
 * Whether an element of `size` with matrix `m` shows: a corner of it is in front of the camera and it shows its front
 * (the sign of the determinant of its x, y and w columns, which holds also when part of it is behind the camera).
 * False for a matrix with a number that is not finite.
 */
export function facesViewer(m: Float64Array, size: Float64Array): boolean {
  const u = size[0], v = size[1], a = m[3] * u, b = m[7] * v, w = m[15];
  if (!(w > 0 || a + w > 0 || b + w > 0 || a + b + w > 0)) return false;
  return m[0] * (m[5] * w - m[7] * m[13]) - m[4] * (m[1] * w - m[3] * m[13]) + m[12] * (m[1] * m[7] - m[3] * m[5]) > 0;
}

/** `matrix3d(…)` of a column-major matrix. Numbers keep nine significant digits, and tiny ones are written as 0. */
export function matrixCss(m: Float64Array): string {
  let text = 'matrix3d(';
  for (let i = 0; i < 16; i++) text += (i ? ',' : '') + (Math.abs(m[i]) < 1e-10 ? 0 : Number(m[i].toPrecision(9)));
  return text + ')';
}
