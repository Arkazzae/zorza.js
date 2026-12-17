// The reference field of the furnished room: a path tracer over the generator's own float triangles that reads the
// texture colour at every hit. It shares nothing with src/gi/content.ts (no decoding, grouping or averaged colour) and
// nothing with the producer but the definition of what a probe stores:
// - six lobes per probe, ±x, ±y, ±z, each the mean of incoming radiance weighted by |direction · axis| over the
//   directions on its side (the producer's normalisation), linear RGB, E/π;
// - a hit's outgoing radiance toward the probe: direct light × (1 − 0.04)(1 − (1 − V·H)⁵) × albedo / π (the engine's
//   dielectric diffuse lobe, docs/reference/api/gi.md) with 1 / max(d², 10⁻⁴) falloff, plus albedo × the radiance of
//   one cosine-weighted bounce, up to `bounces` more surfaces, as the producer's bounce generations add them;
// - a back face of a single-sided surface returns nothing; a ray that leaves the room returns the black sky.
// Rays per probe: Fibonacci directions turned about y by the probe index × the golden angle, as the producer turns
// them, so that equal ray counts trace equal directions. Work runs on worker threads.
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { buildTriangleBvh } from '../../src/core/triangle-bvh.ts';
import { furnishedRoom, random, type FurnishedRoom } from './furnished-room.ts';

export interface ReferenceField {
  /** probes × 18: six lobes of linear RGB, as DiffuseGiGrid.irradiance. */
  readonly irradiance: Float64Array;
  /** Share of each probe's rays that met a back face of a single-sided surface first. */
  readonly backfaces: Float64Array;
  readonly probes: number;
}

interface Job { readonly rays: number; readonly bounces: number; readonly worker: number; readonly workers: number; readonly flat: boolean }

const SRGB = new Float64Array(256).map((_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });

class Tracer {
  readonly n: number;
  readonly tri: Float64Array; // v0, e1, e2, unit normal: 12 per triangle
  readonly nodeBox: Float64Array;
  readonly nodeA: Int32Array;
  readonly nodeB: Int32Array;
  readonly order: Int32Array;
  readonly stack = new Int32Array(256);
  t = 0; hit = -1; u = 0; v = 0; front = true;

  constructor(positions: Float64Array) {
    const n = this.n = positions.length / 9;
    this.tri = new Float64Array(n * 12);
    for (let t = 0; t < n; t++) {
      const p = t * 9, o = t * 12;
      for (let k = 0; k < 3; k++) {
        this.tri[o + k] = positions[p + k];
        this.tri[o + 3 + k] = positions[p + 3 + k] - positions[p + k];
        this.tri[o + 6 + k] = positions[p + 6 + k] - positions[p + k];
      }
      const ux = this.tri[o + 3], uy = this.tri[o + 4], uz = this.tri[o + 5], vx = this.tri[o + 6], vy = this.tri[o + 7], vz = this.tri[o + 8];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz) || 1;
      this.tri[o + 9] = nx / l; this.tri[o + 10] = ny / l; this.tri[o + 11] = nz / l;
    }
    const bvh = buildTriangleBvh(positions, Int32Array.from({ length: n * 3 }, (_, i) => i), 4);
    this.nodeBox = bvh.nodeBox; this.nodeA = bvh.nodeA; this.nodeB = bvh.nodeB; this.order = bvh.triOrder;
  }

  /** Nearest hit with t in (0, tMax), either side. With `any`, stops at the first. */
  trace(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, tMax: number, any: boolean): boolean {
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz, box = this.nodeBox, tri = this.tri, stack = this.stack;
    let best = tMax, top = 0;
    this.hit = -1;
    stack[top++] = 0;
    while (top > 0) {
      const node = stack[--top], b = node * 6;
      let t0 = (box[b] - ox) * ix, t1 = (box[b + 3] - ox) * ix;
      let lo = Math.min(t0, t1), hi = Math.max(t0, t1);
      t0 = (box[b + 1] - oy) * iy; t1 = (box[b + 4] - oy) * iy;
      lo = Math.max(lo, Math.min(t0, t1)); hi = Math.min(hi, Math.max(t0, t1));
      t0 = (box[b + 2] - oz) * iz; t1 = (box[b + 5] - oz) * iz;
      lo = Math.max(lo, Math.min(t0, t1)); hi = Math.min(hi, Math.max(t0, t1));
      if (!(hi >= Math.max(lo, 0) && lo < best)) continue;
      const a = this.nodeA[node];
      if (a >= 0) { stack[top++] = a; stack[top++] = this.nodeB[node]; continue; }
      const start = -1 - a, end = start + this.nodeB[node];
      for (let i = start; i < end; i++) {
        const t = this.order[i], o = t * 12;
        const e1x = tri[o + 3], e1y = tri[o + 4], e1z = tri[o + 5], e2x = tri[o + 6], e2y = tri[o + 7], e2z = tri[o + 8];
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det === 0) continue;
        const inv = 1 / det, sx = ox - tri[o], sy = oy - tri[o + 1], sz = oz - tri[o + 2];
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const d = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (d > 1e-9 && d < best) {
          best = d; this.hit = t; this.u = u; this.v = v;
          // Front: the ray travels against the normal.
          this.front = dx * tri[o + 9] + dy * tri[o + 10] + dz * tri[o + 11] < 0;
          if (any) { this.t = d; return true; }
        }
      }
    }
    this.t = best;
    return this.hit >= 0;
  }
}

function solve(room: FurnishedRoom, job: Job): { probes: number[]; irradiance: Float64Array; backfaces: Float64Array } {
  const tracer = new Tracer(room.truth.positions), { uvs, materials: triMaterial } = room.truth;
  const mats = room.materials, textures = room.textures;
  const { bounds, size } = room.grid, [nx, ny, nz] = size as number[];
  const lights = room.lights.map(l => {
    if (l.kind !== 'point') throw new Error('point lights only');
    return { p: Array.from(l.position), i: l.intensity, c: Array.from(l.color ?? [1, 1, 1]) };
  });
  const dirs = new Float64Array(job.rays * 3), golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < job.rays; i++) {
    const y = 1 - 2 * (i + 0.5) / job.rays, r = Math.sqrt(1 - y * y), a = i * golden;
    dirs[i * 3] = r * Math.cos(a); dirs[i * 3 + 1] = y; dirs[i * 3 + 2] = r * Math.sin(a);
  }
  const albedo = new Float64Array(3);
  const shadeAlbedo = (t: number, u: number, v: number): void => {
    const m = mats[triMaterial[t]];
    albedo[0] = m.factor[0]; albedo[1] = m.factor[1]; albedo[2] = m.factor[2];
    if (m.texture < 0 || job.flat) {
      // The flat calibration room: every textured material shows its texture's mean, as one colour.
      if (m.texture >= 0) { const mean = flatMeans[m.texture]; albedo[0] *= mean[0]; albedo[1] *= mean[1]; albedo[2] *= mean[2]; }
      return;
    }
    const w = 1 - u - v, o = t * 6;
    const s = (w * uvs[o] + u * uvs[o + 2] + v * uvs[o + 4]) * m.uvScaleOffset[0] + m.uvScaleOffset[2];
    const r = (w * uvs[o + 1] + u * uvs[o + 3] + v * uvs[o + 5]) * m.uvScaleOffset[1] + m.uvScaleOffset[3];
    const img = textures[m.texture], W = img.width, H = img.height, data = img.data;
    const x = s * W - 0.5, y = r * H - 0.5, x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const xa = ((x0 % W) + W) % W, xb = (((x0 + 1) % W) + W) % W, ya = ((y0 % H) + H) % H, yb = (((y0 + 1) % H) + H) % H;
    for (let c = 0; c < 3; c++) {
      const v00 = SRGB[data[(ya * W + xa) * 4 + c]], v10 = SRGB[data[(ya * W + xb) * 4 + c]];
      const v01 = SRGB[data[(yb * W + xa) * 4 + c]], v11 = SRGB[data[(yb * W + xb) * 4 + c]];
      albedo[c] *= (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    }
  };
  const flatMeans = textures.map(img => {
    const sum = [0, 0, 0], n = img.width * img.height;
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) sum[c] += SRGB[img.data[i * 4 + c]];
    return sum.map(x => x / n);
  });

  const probes: number[] = [];
  for (let p = job.worker; p < nx * ny * nz; p += job.workers) probes.push(p);
  const irradiance = new Float64Array(probes.length * 18), backfaces = new Float64Array(probes.length);
  const next = random(1234 + job.worker), EPS = 1e-4;
  const L = new Float64Array(3), T = new Float64Array(3), totals = new Float64Array(6 * 4);
  probes.forEach((probe, k) => {
    const ix = probe % nx, iy = Math.floor(probe / nx) % ny, iz = Math.floor(probe / (nx * ny));
    const px = bounds.min[0] + ix / (nx - 1) * (bounds.max[0] - bounds.min[0]);
    const py = bounds.min[1] + iy / (ny - 1) * (bounds.max[1] - bounds.min[1]);
    const pz = bounds.min[2] + iz / (nz - 1) * (bounds.max[2] - bounds.min[2]);
    totals.fill(0);
    let back = 0;
    const phase = probe * golden, cos = Math.cos(phase), sin = Math.sin(phase);
    for (let ray = 0; ray < job.rays; ray++) {
      const ddx = cos * dirs[ray * 3] - sin * dirs[ray * 3 + 2], ddy = dirs[ray * 3 + 1], ddz = sin * dirs[ray * 3] + cos * dirs[ray * 3 + 2];
      let ox = px, oy = py, oz = pz, dx = ddx, dy = ddy, dz = ddz;
      L.fill(0); T.fill(1);
      for (let depth = 0; depth <= job.bounces; depth++) {
        if (!tracer.trace(ox, oy, oz, dx, dy, dz, room.grid.maxRayDistance, false)) break;
        const t = tracer.hit, o = t * 12, m = mats[triMaterial[t]];
        if (!tracer.front && !m.doubleSided) { if (depth === 0) back++; break; }
        const side = tracer.front ? 1 : -1;
        const nxs = side * tracer.tri[o + 9], nys = side * tracer.tri[o + 10], nzs = side * tracer.tri[o + 11];
        const hx = ox + dx * tracer.t, hy = oy + dy * tracer.t, hz = oz + dz * tracer.t;
        shadeAlbedo(t, tracer.u, tracer.v);
        const sx = hx + nxs * EPS, sy = hy + nys * EPS, sz = hz + nzs * EPS;
        for (const light of lights) {
          let lx = light.p[0] - hx, ly = light.p[1] - hy, lz = light.p[2] - hz;
          const d2 = lx * lx + ly * ly + lz * lz, d = Math.sqrt(d2);
          lx /= d; ly /= d; lz /= d;
          const cosine = nxs * lx + nys * ly + nzs * lz;
          if (cosine <= 0) continue;
          if (tracer.trace(sx, sy, sz, lx, ly, lz, d - EPS, true)) continue;
          const vh = Math.sqrt(Math.min(1, Math.max(0, 0.5 - 0.5 * (dx * lx + dy * ly + dz * lz)))), mm = 1 - vh;
          const outgoing = light.i * cosine / Math.max(d2, 1e-4) * (1 - 0.04) * (1 - mm ** 5) / Math.PI;
          for (let c = 0; c < 3; c++) L[c] += T[c] * albedo[c] * outgoing * light.c[c];
        }
        if (depth === job.bounces) break;
        for (let c = 0; c < 3; c++) T[c] *= albedo[c];
        // A cosine-weighted direction about the hit side's normal.
        const r1 = next(), r2 = next(), r = Math.sqrt(r1), phi = 2 * Math.PI * r2;
        const a = Math.abs(nxs) > 0.9 ? [0, 1, 0] : [1, 0, 0];
        let bx = a[1] * nzs - a[2] * nys, by = a[2] * nxs - a[0] * nzs, bz = a[0] * nys - a[1] * nxs;
        const bl = Math.hypot(bx, by, bz); bx /= bl; by /= bl; bz /= bl;
        const cx = nys * bz - nzs * by, cy = nzs * bx - nxs * bz, cz = nxs * by - nys * bx;
        const x = r * Math.cos(phi), y = r * Math.sin(phi), z = Math.sqrt(Math.max(0, 1 - r1));
        dx = x * bx + y * cx + z * nxs; dy = x * by + y * cy + z * nys; dz = x * bz + y * cz + z * nzs;
        ox = sx; oy = sy; oz = sz;
      }
      for (let axis = 0; axis < 3; axis++) {
        const direction = axis === 0 ? ddx : axis === 1 ? ddy : ddz, w = Math.abs(direction), s = (axis * 2 + (direction >= 0 ? 0 : 1)) * 4;
        totals[s] += L[0] * w; totals[s + 1] += L[1] * w; totals[s + 2] += L[2] * w; totals[s + 3] += w;
      }
    }
    for (let lobe = 0; lobe < 6; lobe++) for (let c = 0; c < 3; c++) irradiance[k * 18 + lobe * 3 + c] = totals[lobe * 4 + c] / totals[lobe * 4 + 3];
    backfaces[k] = back / job.rays;
  });
  return { probes, irradiance, backfaces };
}

/** The reference field on `threads` worker threads. `flat` gives every textured material its texture's mean. */
export async function referenceField(rays: number, bounces: number, flat = false, threads = Math.max(1, availableParallelism() - 2)): Promise<ReferenceField> {
  const room = furnishedRoom(), [nx, ny, nz] = room.grid.size as number[], count = nx * ny * nz;
  const irradiance = new Float64Array(count * 18), backfaces = new Float64Array(count);
  await Promise.all(Array.from({ length: threads }, (_, worker) => new Promise<void>((resolve, reject) => {
    const job: Job = { rays, bounces, worker, workers: threads, flat };
    const w = new Worker(new URL(import.meta.url), { workerData: job });
    w.once('message', (r: ReturnType<typeof solve>) => {
      r.probes.forEach((p, k) => { irradiance.set(r.irradiance.subarray(k * 18, k * 18 + 18), p * 18); backfaces[p] = r.backfaces[k]; });
      void w.terminate();
      resolve();
    });
    w.once('error', reject);
  })));
  return { irradiance, backfaces, probes: count };
}

if (!isMainThread && (workerData as Job | undefined)?.rays !== undefined) {
  parentPort!.postMessage(solve(furnishedRoom(), workerData as Job));
}
