// The view grid of a baked impostor (TocModel.impostor; the bake: tools/pack/impostor.ts; the draw: the renderer's
// impostor path, whose WGSL is shaders/impostor-view.wgsl.ts and must match this): which direction each tile shows
// the model from, the tile camera's basis, and, for a view direction, the three tiles to blend and where a view ray
// lands in each.
//
// A grid is N × N tiles over the octahedral square of directions in the model's frame: tile (i, j) is the model seen
// from the direction decoded at ((i + 0.5) / N, (j + 0.5) / N). A 'sphere' grid uses the octahedral map of every
// direction; a 'hemisphere' grid the hemi-octahedral map of the directions above the horizon (+y up), twice the tiles
// there. A tile's camera is orthographic, fitted to the model's bounding sphere: it looks along −d, its right is
// normalize(worldUp × d) with worldUp +y (+z when |d.y| > 0.999), its up d × right.
//
// A view direction (from the model toward the camera) falls between four tile centres; the three of them whose
// triangle holds it are blended with barycentric weights, so the impostor turns smoothly as the camera moves.
// Allocation-free: results go to caller-owned arrays.

export type ImpostorGridKind = 'sphere' | 'hemisphere';

/** The grid coordinates of direction d, each in [0, 1] (the octahedral square), into out[0..2). */
export function encodeImpostorDirection(out: Float32Array | Float64Array, x: number, y: number, z: number, kind: ImpostorGridKind): void {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z);
  if (kind === 'hemisphere') {
    // Below the horizon: the nearest direction on it.
    const px = x / s, pz = z / s;
    const l = Math.abs(px) + Math.abs(pz);
    const k = y < 0 && l > 0 ? 1 / l : 1;
    out[0] = (px + pz) * k * 0.5 + 0.5;
    out[1] = (px - pz) * k * 0.5 + 0.5;
    return;
  }
  let u = x / s, v = y / s;
  if (z < 0) {
    const ou = u, ov = v;
    u = (1 - Math.abs(ov)) * (ou >= 0 ? 1 : -1);
    v = (1 - Math.abs(ou)) * (ov >= 0 ? 1 : -1);
  }
  out[0] = u * 0.5 + 0.5;
  out[1] = v * 0.5 + 0.5;
}

/** The unit direction at grid coordinates (ex, ey) in [0, 1], into out[0..3). */
export function decodeImpostorDirection(out: Float32Array | Float64Array, ex: number, ey: number, kind: ImpostorGridKind): void {
  const u = ex * 2 - 1, v = ey * 2 - 1;
  let x: number, y: number, z: number;
  if (kind === 'hemisphere') {
    x = (u + v) * 0.5; z = (u - v) * 0.5; y = 1 - Math.abs(x) - Math.abs(z);
  } else {
    x = u; y = v; z = 1 - Math.abs(u) - Math.abs(v);
    const t = Math.max(-z, 0);
    x += x >= 0 ? -t : t;
    y += y >= 0 ? -t : t;
  }
  const l = Math.sqrt(x * x + y * y + z * z);
  out[0] = x / l; out[1] = y / l; out[2] = z / l;
}

/** The direction tile (i, j) of an N × N grid shows the model from, into out[0..3). */
export function impostorTileDirection(out: Float32Array | Float64Array, i: number, j: number, grid: number, kind: ImpostorGridKind): void {
  decodeImpostorDirection(out, (i + 0.5) / grid, (j + 0.5) / grid, kind);
}

/** The camera basis of a tile seen from unit d: right into right[0..3), up into up[0..3). */
export function impostorTileBasis(right: Float32Array | Float64Array, up: Float32Array | Float64Array, dx: number, dy: number, dz: number): void {
  let ux = 0, uy = 1, uz = 0;
  if (Math.abs(dy) > 0.999) { uy = 0; uz = 1; }
  let rx = uy * dz - uz * dy, ry = uz * dx - ux * dz, rz = ux * dy - uy * dx;
  const l = Math.sqrt(rx * rx + ry * ry + rz * rz);
  rx /= l; ry /= l; rz /= l;
  right[0] = rx; right[1] = ry; right[2] = rz;
  up[0] = dy * rz - dz * ry; up[1] = dz * rx - dx * rz; up[2] = dx * ry - dy * rx;
}

const E = new Float64Array(2);

/**
 * The three tiles to blend for view direction d (unit, from the model toward the camera): their (i, j) into
 * tiles[0..6) and their weights, summing to 1, into weights[0..3). Tiles past the grid's edge are clamped to it.
 */
export function selectImpostorTiles(
  tiles: Int32Array, weights: Float32Array | Float64Array, dx: number, dy: number, dz: number, grid: number, kind: ImpostorGridKind,
): void {
  encodeImpostorDirection(E, dx, dy, dz, kind);
  const gx = E[0] * grid - 0.5, gy = E[1] * grid - 0.5;
  const bx = Math.floor(gx), by = Math.floor(gy), fx = gx - bx, fy = gy - by;
  const hi = grid - 1;
  const cl = (v: number): number => (v < 0 ? 0 : v > hi ? hi : v);
  if (fx + fy < 1) {
    tiles[0] = cl(bx); tiles[1] = cl(by); tiles[2] = cl(bx + 1); tiles[3] = cl(by); tiles[4] = cl(bx); tiles[5] = cl(by + 1);
    weights[0] = 1 - fx - fy; weights[1] = fx; weights[2] = fy;
  } else {
    tiles[0] = cl(bx + 1); tiles[1] = cl(by + 1); tiles[2] = cl(bx + 1); tiles[3] = cl(by); tiles[4] = cl(bx); tiles[5] = cl(by + 1);
    weights[0] = fx + fy - 1; weights[1] = 1 - fy; weights[2] = 1 - fx;
  }
}

const D = new Float64Array(3), R = new Float64Array(3), U = new Float64Array(3);

/**
 * Where a view ray lands in tile (i, j): the ray from origin o (relative to the sphere's centre) along direction r meets
 * the tile's plane (through the centre, facing the tile's direction), and that point's place in the tile's view, uv in
 * [0, 1] across the sphere's diameter (v down), into out[0..2). Returns false, writing nothing, for a ray along the plane.
 * The bake maps a model point to its tile the same way (tools/pack/impostor.ts).
 */
export function impostorTileUv(
  out: Float32Array | Float64Array, i: number, j: number, grid: number, kind: ImpostorGridKind, radius: number,
  ox: number, oy: number, oz: number, rx: number, ry: number, rz: number,
): boolean {
  impostorTileDirection(D, i, j, grid, kind);
  const den = rx * D[0] + ry * D[1] + rz * D[2];
  if (Math.abs(den) < 1e-12) return false;
  const t = -(ox * D[0] + oy * D[1] + oz * D[2]) / den;
  const qx = ox + rx * t, qy = oy + ry * t, qz = oz + rz * t;
  impostorTileBasis(R, U, D[0], D[1], D[2]);
  out[0] = (qx * R[0] + qy * R[1] + qz * R[2]) / radius * 0.5 + 0.5;
  out[1] = 0.5 - (qx * U[0] + qy * U[1] + qz * U[2]) / radius * 0.5;
  return true;
}

const T = new Float64Array(3);

/**
 * Parallax: where the view ray meets the surface a tile's normal atlas puts at depth `depth01` (its b channel, 0.5 the
 * sphere's centre plane, 0 and 1 its back and front along the tile's direction) rather than the tile's plane, as uv of
 * that tile into out[0..2). Sample the depth at impostorTileUv's uv, then here; once more for a closer fit. Returns
 * false for a ray along the plane.
 */
export function impostorParallaxUv(
  out: Float32Array | Float64Array, i: number, j: number, grid: number, kind: ImpostorGridKind, radius: number, depth01: number,
  ox: number, oy: number, oz: number, rx: number, ry: number, rz: number,
): boolean {
  if (!impostorHitPosition(T, i, j, grid, kind, radius, depth01, ox, oy, oz, rx, ry, rz)) return false;
  impostorTileBasis(R, U, D[0], D[1], D[2]);
  out[0] = (T[0] * R[0] + T[1] * R[1] + T[2] * R[2]) / radius * 0.5 + 0.5;
  out[1] = 0.5 - (T[0] * U[0] + T[1] * U[1] + T[2] * U[2]) / radius * 0.5;
  return true;
}

/**
 * The point (relative to the sphere's centre, in the model's frame) where the view ray meets the surface at depth
 * `depth01` of tile (i, j), into out[0..3): for a depth offset (the fragment's depth where the model's surface is).
 * Returns false for a ray along the tile's plane.
 */
export function impostorHitPosition(
  out: Float32Array | Float64Array, i: number, j: number, grid: number, kind: ImpostorGridKind, radius: number, depth01: number,
  ox: number, oy: number, oz: number, rx: number, ry: number, rz: number,
): boolean {
  impostorTileDirection(D, i, j, grid, kind);
  const den = rx * D[0] + ry * D[1] + rz * D[2];
  if (Math.abs(den) < 1e-12) return false;
  const z = (depth01 - 0.5) * 2 * radius;
  const t = (z - (ox * D[0] + oy * D[1] + oz * D[2])) / den;
  out[0] = ox + rx * t; out[1] = oy + ry * t; out[2] = oz + rz * t;
  return true;
}

/**
 * The three tiles' samples blended by their weights, into out[0..4): coverage-weighted colour (the atlases hold straight
 * colour and coverage), straight again, and the blended coverage. Each sample is RGBA at a[4k..4k+4).
 */
export function impostorBlend(out: Float32Array | Float64Array, a: ArrayLike<number>, weights: ArrayLike<number>): void {
  let r = 0, g = 0, b = 0, c = 0;
  for (let k = 0; k < 3; k++) {
    const wc = weights[k] * a[k * 4 + 3];
    r += a[k * 4] * wc; g += a[k * 4 + 1] * wc; b += a[k * 4 + 2] * wc; c += wc;
  }
  const s = c > 0 ? 1 / c : 0;
  out[0] = r * s; out[1] = g * s; out[2] = b * s; out[3] = c;
}
