import type { DiffuseGiGrid } from './types.ts';

// The packed record holds a moved probe's offset in steps of 1/254 of the probe spacing on each axis.
const OFFSET_STEPS = 254;

/**
 * CPU twin of the irradiance-grid receiver for one grid: gridDiffuse and gridVisibility in
 * shaders/irradiance-grid.wgsl.ts and shaders/gl/irradiance-grid.glsl.ts, line for line, in double precision. The
 * header values are the ones packIrradianceGrid uploads: float32 bounds, float32 inverse spacing and inverse
 * distance. The GPU evaluates in float32, so the two agree to float32 rounding, not bit for bit:
 * bench/gi/receiver (gi-receiver) compares it with every pixel of tilted plates on WebGPU and WebGL 2.
 *
 * It takes typed arrays only, makes no call with a double argument and allocates nothing: see geometry.ts.
 */
export class GridLookup {
  readonly #lo = new Float64Array(3);
  readonly #hi = new Float64Array(3);
  readonly #inverse = new Float64Array(3);
  readonly #dims = new Int32Array(3);
  readonly #visibility: Float32Array;
  readonly #offsets: Float32Array | undefined;
  readonly #inverseDistance: number;
  readonly #maxInverse: number;
  /** A grid that holds the sky: its reach past the bounds, the smallest float32 probe spacing; otherwise 0. */
  readonly #reach: number;

  constructor(grid: DiffuseGiGrid) {
    for (let a = 0; a < 3; a++) {
      const lo = Math.fround(grid.bounds.min[a]), hi = Math.fround(grid.bounds.max[a]);
      this.#lo[a] = lo; this.#hi[a] = hi; this.#dims[a] = grid.size[a];
      this.#inverse[a] = Math.fround((grid.size[a] - 1) / Math.fround(hi - lo));
    }
    this.#visibility = grid.visibility;
    this.#offsets = grid.offsets;
    this.#inverseDistance = Math.fround(1 / grid.maxRayDistance);
    this.#maxInverse = Math.max(this.#inverse[0], this.#inverse[1], this.#inverse[2]);
    this.#reach = grid.includesSky ? Math.fround(1 / this.#maxInverse) : 0;
  }

  /**
   * Writes the receiver's E/π at a point to `out[0..2]` and the share of the ambient it replaces to `out[3]`, 0 unless
   * the grid holds the sky. `query` holds the point, the shading normal and the geometric normal (nine numbers);
   * `irradiance` holds 18 values per probe in the grid's layout.
   */
  sample(irradiance: Float32Array | Float64Array, query: Float64Array, out: Float64Array): void {
    out[0] = out[1] = out[2] = out[3] = 0;
    const lo = this.#lo, hi = this.#hi, inverse = this.#inverse, dims = this.#dims, reach = this.#reach;
    const px = query[0], py = query[1], pz = query[2];
    if (px < lo[0] - reach || py < lo[1] - reach || pz < lo[2] - reach || px > hi[0] + reach || py > hi[1] + reach
      || pz > hi[2] + reach) return;
    const nx = query[3], ny = query[4], nz = query[5], gx = query[6], gy = query[7], gz = query[8];
    const qx = Math.min(Math.max((px - lo[0]) * inverse[0], 0), dims[0] - 1);
    const qy = Math.min(Math.max((py - lo[1]) * inverse[1], 0), dims[1] - 1);
    const qz = Math.min(Math.max((pz - lo[2]) * inverse[2], 0), dims[2] - 1);
    const cx = Math.min(Math.floor(qx), dims[0] - 2), cy = Math.min(Math.floor(qy), dims[1] - 2);
    const cz = Math.min(Math.floor(qz), dims[2] - 2);
    const tx = qx - cx, ty = qy - cy, tz = qz - cz;
    // gridLobes(n): +X, −X, +Y, −Y, +Z, −Z.
    const ax = nx < 0 ? 1 : 0, ay = ny < 0 ? 3 : 2, az = nz < 0 ? 5 : 4;
    const wx = nx * nx, wy = ny * ny, wz = nz * nz;
    const moments = this.#visibility, inverseDistance = this.#inverseDistance, offsets = this.#offsets;
    let red = 0, green = 0, blue = 0, valid = 0, absent = 0;
    for (let c = 0; c < 8; c++) {
      const ix = cx + (c & 1), iy = cy + ((c >> 1) & 1), iz = cz + (c >> 2);
      const w = ((c & 1) ? tx : 1 - tx) * (((c >> 1) & 1) ? ty : 1 - ty) * ((c >> 2) ? tz : 1 - tz);
      const probe = ix + dims[0] * (iy + dims[1] * iz);
      // A probe inside geometry publishes zero moments: leave it out of the interpolation and of the weight floor.
      if (moments[probe * 12 + 1] === 0 && moments[probe * 12 + 3] === 0) { absent += w; continue; }
      // A moved probe sits at its lattice point plus its offset, rounded to the packed steps.
      let sx = ix, sy = iy, sz = iz;
      if (offsets !== undefined) {
        sx += Math.round(offsets[probe * 3] * OFFSET_STEPS * inverse[0]) / OFFSET_STEPS;
        sy += Math.round(offsets[probe * 3 + 1] * OFFSET_STEPS * inverse[1]) / OFFSET_STEPS;
        sz += Math.round(offsets[probe * 3 + 2] * OFFSET_STEPS * inverse[2]) / OFFSET_STEPS;
      }
      const dx = px - lo[0] - sx / inverse[0], dy = py - lo[1] - sy / inverse[1], dz = pz - lo[2] - sz / inverse[2];
      // Keep probes on the receiving side of the surface, with a continuous fade near the tangent plane.
      const edge = Math.min(Math.max((-(gx * dx + gy * dy + gz * dz) * this.#maxInverse + 0.1) / 0.1, 0), 1);
      const front = edge * edge * (3 - 2 * edge);
      if (front === 0) continue;
      // gridVisibility: Chebyshev's bound on the probe's first-hit distance along the lobes facing the point, cubed.
      let visibility = 1;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (inverseDistance !== 0 && distance >= 1e-5) {
        const ux = dx / distance, uy = dy / distance, uz = dz / distance, v = probe * 12;
        const x = v + (ux < 0 ? 2 : 0), y = v + (uy < 0 ? 6 : 4), z = v + (uz < 0 ? 10 : 8);
        const mean = ux * ux * moments[x] + uy * uy * moments[y] + uz * uz * moments[z];
        const second = ux * ux * moments[x + 1] + uy * uy * moments[y + 1] + uz * uz * moments[z + 1];
        const excess = Math.max(distance * inverseDistance - mean, 0);
        const variance = Math.max(second - mean * mean, 1e-5);
        const ratio = variance / (variance + excess * excess);
        visibility = ratio * ratio * ratio;
      }
      const weight = w * visibility * front;
      const o = probe * 18;
      red += (irradiance[o + ax * 3] * wx + irradiance[o + ay * 3] * wy + irradiance[o + az * 3] * wz) * weight;
      green += (irradiance[o + ax * 3 + 1] * wx + irradiance[o + ay * 3 + 1] * wy + irradiance[o + az * 3 + 1] * wz) * weight;
      blue += (irradiance[o + ax * 3 + 2] * wx + irradiance[o + ay * 3 + 2] * wy + irradiance[o + az * 3 + 2] * wz) * weight;
      valid += weight;
    }
    const least = Math.max(0.125 * (1 - absent), 1e-6), norm = 1 / Math.max(valid, least);
    out[0] = red * norm; out[1] = green * norm; out[2] = blue * norm;
    if (reach === 0) return;
    // Past the bounds a grid that holds the sky fades out over its reach, and alpha falls with the weight floor.
    const outside = Math.max(lo[0] - px, px - hi[0], lo[1] - py, py - hi[1], lo[2] - pz, pz - hi[2], 0);
    const t = Math.min(outside / reach, 1), fade = 1 - t * t * (3 - 2 * t);
    out[0] *= fade; out[1] *= fade; out[2] *= fade;
    out[3] = Math.min(1, valid / least) * fade;
  }
}
