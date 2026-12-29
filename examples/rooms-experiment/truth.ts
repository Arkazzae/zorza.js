// What a camera really sees, worked out apart from the culling under test: every triangle rasterised on the CPU with a
// depth buffer, one sample per pixel centre. A placement with a pixel is visible, and culling it would be a hole.

export interface TruthMesh {
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

export class TruthRaster {
  readonly width: number;
  readonly height: number;
  /** 1 / w of the nearest surface; 0 where there is none. */
  private readonly depth: Float64Array;
  private readonly id: Int32Array;
  private readonly clip: number[] = [];

  constructor(width: number, height: number) {
    this.width = width; this.height = height;
    this.depth = new Float64Array(width * height);
    this.id = new Int32Array(width * height);
  }

  begin(): void {
    this.depth.fill(0);
    this.id.fill(-1);
  }

  /** Draws `mesh` placed by position, uniform scale and a turn (quaternion y, w) as item `id`, through `m`. */
  draw(m: ArrayLike<number>, mesh: TruthMesh, trs: ArrayLike<number>, o: number, id: number): void {
    const p = mesh.positions, scale = trs[o + 3], qy = trs[o + 5], qw = trs[o + 7], cos = 1 - 2 * qy * qy, sin = 2 * qy * qw;
    const clip = this.clip;
    clip.length = 0;
    for (let v = 0; v < p.length; v += 3) {
      const lx = p[v] * scale, lz = p[v + 2] * scale;
      const x = trs[o] + cos * lx + sin * lz, y = trs[o + 1] + p[v + 1] * scale, z = trs[o + 2] - sin * lx + cos * lz;
      clip.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[3] * x + m[7] * y + m[11] * z + m[15]);
    }
    const idx = mesh.indices;
    for (let t = 0; t < idx.length; t += 3) this.triangle(clip, idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3, id);
  }

  private triangle(c: number[], a: number, b: number, d: number, id: number): void {
    const near = 0.01, poly: number[] = [];
    const corners = [a, b, d];
    for (let i = 0; i < 3; i++) {
      const p = corners[i], q = corners[(i + 1) % 3], wp = c[p + 2], wq = c[q + 2];
      if (wp >= near) poly.push(c[p], c[p + 1], wp);
      if ((wp >= near) !== (wq >= near)) {
        const t = (near - wp) / (wq - wp);
        poly.push(c[p] + (c[q] - c[p]) * t, c[p + 1] + (c[q + 1] - c[p + 1]) * t, near);
      }
    }
    const W = this.width, H = this.height;
    for (let i = 1; i + 1 < poly.length / 3; i++) {
      const at = [0, i, i + 1];
      const x = at.map(k => (poly[k * 3] / poly[k * 3 + 2] + 1) * W / 2);
      const y = at.map(k => (1 - poly[k * 3 + 1] / poly[k * 3 + 2]) * H / 2);
      const z = at.map(k => 1 / poly[k * 3 + 2]);
      const area = (x[1] - x[0]) * (y[2] - y[0]) - (x[2] - x[0]) * (y[1] - y[0]);
      if (area === 0) continue;
      // Both faces: a back face hides nothing the closed scene would show, and finds no placement a front face hides.
      const x0 = Math.max(0, Math.ceil(Math.min(...x) - 0.5)), x1 = Math.min(W - 1, Math.floor(Math.max(...x) - 0.5));
      const y0 = Math.max(0, Math.ceil(Math.min(...y) - 0.5)), y1 = Math.min(H - 1, Math.floor(Math.max(...y) - 0.5));
      for (let py = y0; py <= y1; py++) for (let px = x0; px <= x1; px++) {
        const cx = px + 0.5, cy = py + 0.5;
        const u = ((x[1] - cx) * (y[2] - cy) - (x[2] - cx) * (y[1] - cy)) / area;
        const v = ((x[2] - cx) * (y[0] - cy) - (x[0] - cx) * (y[2] - cy)) / area;
        const w = 1 - u - v;
        if (u < 0 || v < 0 || w < 0) continue;
        const depth = u * z[0] + v * z[1] + w * z[2], k = py * W + px;
        if (depth > this.depth[k]) { this.depth[k] = depth; this.id[k] = id; }
      }
    }
  }

  /** Sets flags[id] for every item with a pixel. */
  visible(flags: Uint8Array): void {
    for (let i = 0; i < this.id.length; i++) if (this.id[i] >= 0) flags[this.id[i]] = 1;
  }
}
