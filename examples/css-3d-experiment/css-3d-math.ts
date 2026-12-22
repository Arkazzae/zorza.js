// The matrices that place a DOM element in a 3D scene, from the camera the engine drew with. Pure arithmetic, no DOM:
// a worker can compute them and post them to the page. Matrices are column-major, as the engine's and CSS matrix3d's.
//
// One matrix3d per element carries the whole projection, perspective or orthographic, so no CSS `perspective` property
// is used (CSS Transforms Level 2: the browser divides x, y and z by w).

/** An element's frame in the world: rotation and translation, and the frame it is nested in already applied. */
export function placeMatrix(out: Float64Array, position: ArrayLike<number>, quaternion: ArrayLike<number>, parent: Float64Array | null): void {
  const x = quaternion[0], y = quaternion[1], z = quaternion[2], w = quaternion[3];
  const n = 2 / (x * x + y * y + z * z + w * w);
  const xx = x * x * n, yy = y * y * n, zz = z * z * n, xy = x * y * n, xz = x * z * n, yz = y * z * n;
  const wx = w * x * n, wy = w * y * n, wz = w * z * n;
  out[0] = 1 - yy - zz; out[1] = xy + wz; out[2] = xz - wy; out[3] = 0;
  out[4] = xy - wz; out[5] = 1 - xx - zz; out[6] = yz + wx; out[7] = 0;
  out[8] = xz + wy; out[9] = yz - wx; out[10] = 1 - xx - yy; out[11] = 0;
  out[12] = position[0]; out[13] = position[1]; out[14] = position[2]; out[15] = 1;
  if (parent === null) return;
  for (let c = 0; c < 16; c += 4) {
    const a = out[c], b = out[c + 1], d = out[c + 2], e = out[c + 3];
    for (let r = 0; r < 4; r++) out[c + r] = parent[r] * a + parent[4 + r] * b + parent[8 + r] * d + parent[12 + r] * e;
  }
}

/** The product a · b into `scratch`. */
const scratch = new Float64Array(16);

/**
 * The CSS matrix of an element of `width` × `height` CSS pixels, centred on the origin of `place`, one CSS pixel being
 * `unit` world units, seen through `viewProj` (reverse-Z) in a viewport of `viewWidth` × `viewHeight` CSS pixels.
 * The element's own box must sit at the viewport's top-left corner with `transform-origin: 0 0`. Its front, and CSS
 * +z inside it, face the place's +Z. The z it writes grows towards the viewer, for the browser's 3D sorting.
 */
export function cssMatrix(
  out: Float64Array, viewProj: ArrayLike<number>, place: Float64Array, width: number, height: number, unit: number,
  viewWidth: number, viewHeight: number, depthScale: number,
): void {
  // Element pixels (u, v, z) → the place's units: x = (u − width/2)·unit, y = (height/2 − v)·unit, z = z·unit.
  const tx = -width * 0.5 * unit, ty = height * 0.5 * unit;
  for (let r = 0; r < 4; r++) {
    scratch[r] = place[r] * unit;
    scratch[4 + r] = -place[4 + r] * unit;
    scratch[8 + r] = place[8 + r] * unit;
    scratch[12 + r] = place[r] * tx + place[4 + r] * ty + place[12 + r];
  }
  const hw = viewWidth * 0.5, hh = viewHeight * 0.5;
  for (let c = 0; c < 16; c += 4) {
    const a = scratch[c], b = scratch[c + 1], d = scratch[c + 2], e = scratch[c + 3];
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

/** `matrix3d(…)` of a column-major matrix. Numbers keep nine significant digits, and tiny ones are written as 0. */
export function matrixCss(m: Float64Array): string {
  let text = 'matrix3d(';
  for (let i = 0; i < 16; i++) text += (i ? ',' : '') + (Math.abs(m[i]) < 1e-10 ? 0 : Number(m[i].toPrecision(9)));
  return text + ')';
}
