/** A convex, opaque, two-sided quad in world space. Four consecutive xyz corners in perimeter order.
 * Use four quads around a door. The opening itself must stay clear. Disable a moving door's quad before it opens. */
export interface ClusterOccluder {
  readonly corners: ArrayLike<number>;
  enabled?: boolean;
}

/** Conservative CPU reverse-Z pyramid. Only a tile whose four corners are inside one occluder can hide anything.
 * No frame history or GPU readback. The renderer rebuilds it independently for each matching camera view. */
export class ClusterVisibility {
  readonly occluders: readonly ClusterOccluder[];
  readonly #width: number;
  readonly #levels: Float32Array[] = [];
  readonly #xy = new Float64Array(8);
  readonly #m = new Float32Array(16);
  readonly #mask: number;
  #hidden = 0;
  #active = false;

  /** Occluders must be present in every view with this exact visibility mask. Default is the unmasked view. */
  constructor(occluders: readonly ClusterOccluder[], width = 128, mask = -1) {
    if (!Number.isInteger(width) || width < 4 || width > 1024 || (width & (width - 1))) {
      throw new RangeError('Cluster visibility width must be a power of two from 4 to 1024');
    }
    for (const q of occluders) {
      if (q.corners.length !== 12 || !Array.from(q.corners).every(Number.isFinite)) throw new RangeError('Invalid occluder corners');
    }
    this.occluders = occluders;
    this.#width = width;
    this.#mask = mask | 0;
    for (let n = width; n >= 1; n >>= 1) this.#levels.push(new Float32Array(n * n));
  }

  get hiddenInstances(): number { return this.#hidden; }
  get depthBytes(): number { return (this.#width * this.#width * 4 - 1) / 3 * 4; }

  begin(viewProj: Float32Array, mask = -1): void {
    this.#hidden = 0;
    this.#active = (mask | 0) === this.#mask;
    if (!this.#active) return;
    this.#m.set(viewProj);
    this.#levels[0].fill(0);
    for (let i = 0; i < this.occluders.length; i++) {
      const o = this.occluders[i];
      if (o.enabled !== false) this.#raster(o.corners);
    }
    for (let level = 1, n = this.#width; level < this.#levels.length; level++, n >>= 1) {
      const src = this.#levels[level - 1], dst = this.#levels[level];
      for (let y = 0, k = 0; y < n; y += 2) {
        for (let x = 0; x < n; x += 2, k++) {
          const i = y * n + x;
          dst[k] = Math.min(src[i], src[i + 1], src[i + n], src[i + n + 1]);
        }
      }
    }
  }

  #raster(p: ArrayLike<number>): void {
    const m = this.#m, xy = this.#xy, n = this.#width, zbuffer = this.#levels[0];
    let left = n, right = 0, bottom = n, top = 0, far = 1;
    for (let k = 0; k < 4; k++) {
      const x = p[3 * k], y = p[3 * k + 1], z = p[3 * k + 2];
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      const d = m[2] * x + m[6] * y + m[10] * z + m[14];
      if (!(d > 0 && w > d)) return;
      const u = xy[k * 2] = n * 0.5 * (1 + (m[0] * x + m[4] * y + m[8] * z + m[12]) / w);
      const v = xy[k * 2 + 1] = n * 0.5 * (1 + (m[1] * x + m[5] * y + m[9] * z + m[13]) / w);
      left = Math.min(left, u); right = Math.max(right, u);
      bottom = Math.min(bottom, v); top = Math.max(top, v);
      far = Math.min(far, d / w);
    }
    const sign = Math.sign((xy[2] - xy[0]) * (xy[5] - xy[1]) - (xy[3] - xy[1]) * (xy[4] - xy[0]));
    for (let y = Math.max(0, Math.ceil(bottom)); y < Math.min(n, Math.floor(top)); y++) {
      for (let x = Math.max(0, Math.ceil(left)); x < Math.min(n, Math.floor(right)); x++) {
        let covered = true;
        for (let k = 0; k < 8; k += 2) {
          const j = (k + 2) & 7, a = sign * (xy[k + 1] - xy[j + 1]), b = sign * (xy[j] - xy[k]);
          // The minimum of the inside half-plane over the whole tile, eroded by a small guard band.
          const edge = a * (x - xy[k]) + b * (y - xy[k + 1]) + Math.min(a, 0) + Math.min(b, 0);
          if (!(edge > 0.001 * (Math.abs(a) + Math.abs(b)))) { covered = false; break; }
        }
        if (covered) zbuffer[y * n + x] = Math.max(zbuffer[y * n + x], far);
      }
    }
  }

  /** Project all eight corners of the enclosing box. Keep near-plane crossings and uncertain comparisons. */
  hidden(x: number, y: number, z: number, radius: number): boolean {
    if (!this.#active || !(radius > 0)) return false;
    const m = this.#m, width = this.#width;
    let left = width, right = 0, bottom = width, top = 0, closest = 0;
    for (let i = 0; i < 8; i++) {
      const a = i & 1 ? x + radius : x - radius;
      const b = i & 2 ? y + radius : y - radius;
      const c = i & 4 ? z + radius : z - radius;
      const w = m[3] * a + m[7] * b + m[11] * c + m[15];
      const d = m[2] * a + m[6] * b + m[10] * c + m[14];
      if (!(d > 0 && w > d)) return false;
      const u = width * 0.5 * (1 + (m[0] * a + m[4] * b + m[8] * c + m[12]) / w);
      const v = width * 0.5 * (1 + (m[1] * a + m[5] * b + m[9] * c + m[13]) / w);
      left = Math.min(left, u); right = Math.max(right, u);
      bottom = Math.min(bottom, v); top = Math.max(top, v);
      closest = Math.max(closest, d / w);
    }
    if (!(left > 0 && right < width && bottom > 0 && top < width)) return false;
    const mip = Math.max(0, Math.floor(Math.log2(Math.max(right - left, top - bottom))) - 1);
    const depth = this.#levels[mip], n = width >> mip;
    for (let j = bottom >> mip; j <= (top >> mip); j++) {
      for (let i = left >> mip; i <= (right >> mip); i++) {
        if (depth[j * n + i] <= closest + 1e-6) return false;
      }
    }
    this.#hidden++;
    return true;
  }
}
