/**
 * The float passes of the GPU lightmap bake between tracing and encoding: texels inside solids take their neighbours,
 * a surface-guided filter removes noise within a chart, and seams between charts are blended.
 */
import { toneMapNeutral } from '../../render/material-layout.ts';
import { decodeMesh, place, type DiffuseGiContentSource, type DiffuseGiContentStaticSource } from '../content.ts';
import type { LightmapAtlas, LightmapStatic } from '../lightmaps.ts';

/** One receiver's tile: its texels, row by row. */
export interface LightmapTile {
  readonly size: number;
  /** 1 where a triangle covers the texel. */
  readonly coverage: Uint16Array;
  /** World position and unit normal per texel, 3 each. */
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  /** The two layers, 6 numbers per texel. */
  readonly light: Float32Array;
  /** Variance of each texel's mean luminance. */
  readonly variance: Float32Array;
  /** 1 where the texel lies inside a solid. */
  readonly embedded: Uint8Array;
}

const luminance = (light: Float32Array, o: number): number =>
  0.2126 * (light[o] + light[o + 3]) + 0.7152 * (light[o + 1] + light[o + 4]) + 0.0722 * (light[o + 2] + light[o + 5]);

/**
 * Gives each texel inside a solid the mean of its filled neighbours, ring by ring, so that bilinear reading at a
 * contact does not pick up the dark inside. A region with no texel outside stays as traced. Returns how many it filled.
 */
export function fillEmbedded(tile: LightmapTile): number {
  const { size, coverage, light, embedded } = tile;
  const open = Uint8Array.from(embedded, (inside, i) => (coverage[i] && !inside ? 1 : 0));
  const sum = new Float64Array(6);
  let filled = 0;
  for (;;) {
    const ring: number[] = [];
    for (let i = 0; i < size * size; i++) {
      if (!coverage[i] || open[i]) continue;
      const x = i % size, y = Math.floor(i / size);
      let count = 0;
      sum.fill(0);
      for (let v = Math.max(0, y - 1); v <= Math.min(y + 1, size - 1); v++) {
        for (let u = Math.max(0, x - 1); u <= Math.min(x + 1, size - 1); u++) {
          const j = v * size + u;
          if (!open[j]) continue;
          count++;
          for (let c = 0; c < 6; c++) sum[c] += light[j * 6 + c];
        }
      }
      if (!count) continue;
      for (let c = 0; c < 6; c++) light[i * 6 + c] = sum[c] / count;
      ring.push(i);
    }
    if (!ring.length) return filled;
    for (const i of ring) open[i] = 1;
    filled += ring.length;
  }
}

/** World size of a texel: the least distance to a covered neighbour on the same face. */
function footprints(tile: LightmapTile): Float32Array {
  const { size, coverage, positions: p, normals: n } = tile, out = new Float32Array(size * size).fill(Infinity);
  for (let i = 0; i < size * size; i++) {
    if (!coverage[i]) continue;
    for (const j of [i % size > 0 ? i - 1 : -1, i % size < size - 1 ? i + 1 : -1, i - size, i + size]) {
      if (j < 0 || j >= size * size || !coverage[j]) continue;
      if (n[i * 3] * n[j * 3] + n[i * 3 + 1] * n[j * 3 + 1] + n[i * 3 + 2] * n[j * 3 + 2] < 0.9) continue;
      const d = Math.hypot(p[j * 3] - p[i * 3], p[j * 3 + 1] - p[i * 3 + 1], p[j * 3 + 2] - p[i * 3 + 2]);
      if (d > 0) out[i] = Math.min(out[i], d);
    }
  }
  return out;
}

/**
 * Three edge-avoiding à-trous passes over the covered texels of one tile. A neighbour counts by its distance, whether
 * it lies on the same surface (normal and plane), and how its luminance differs against the noise. Texels far apart in
 * the world, such as those of two charts that touch in the atlas, never mix.
 */
export function filterTile(tile: LightmapTile): void {
  const { size, coverage, positions: p, normals: n, light, variance } = tile;
  const foot = footprints(tile), spline = [0.375, 0.25, 0.0625];
  let source = Float32Array.from(light), noise = Float32Array.from(variance);
  let target = new Float32Array(light.length), next = new Float32Array(variance.length);
  for (const step of [1, 2, 4]) {
    for (let i = 0; i < size * size; i++) {
      for (let c = 0; c < 6; c++) target[i * 6 + c] = source[i * 6 + c];
      next[i] = noise[i];
      if (!coverage[i] || !Number.isFinite(foot[i])) continue;
      const x = i % size, y = Math.floor(i / size);
      // The noise of the 3 × 3 about the texel: one whose samples all missed a light has none of its own.
      let near = 0, nearWeight = 0;
      for (let v = Math.max(0, y - 1); v <= Math.min(y + 1, size - 1); v++) {
        for (let u = Math.max(0, x - 1); u <= Math.min(x + 1, size - 1); u++) {
          const j = v * size + u;
          if (!coverage[j]) continue;
          const weight = (2 - Math.abs(u - x)) * (2 - Math.abs(v - y));
          near += noise[j] * weight;
          nearWeight += weight;
        }
      }
      const spread = Math.sqrt(near / nearWeight) + 1e-6, centre = luminance(source, i * 6);
      const sum = [0, 0, 0, 0, 0, 0];
      let total = 0, varianceSum = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const u = x + dx * step, v = y + dy * step, j = v * size + u;
          if (u < 0 || v < 0 || u >= size || v >= size || !coverage[j]) continue;
          let weight = spline[Math.abs(dx)] * spline[Math.abs(dy)];
          if (j !== i) {
            const ox = p[j * 3] - p[i * 3], oy = p[j * 3 + 1] - p[i * 3 + 1], oz = p[j * 3 + 2] - p[i * 3 + 2];
            if (Math.hypot(ox, oy, oz) > 2 * step * (Math.abs(dx) + Math.abs(dy)) * foot[i]) continue;
            const facing = n[i * 3] * n[j * 3] + n[i * 3 + 1] * n[j * 3 + 1] + n[i * 3 + 2] * n[j * 3 + 2];
            const plane = Math.abs(n[i * 3] * ox + n[i * 3 + 1] * oy + n[i * 3 + 2] * oz);
            weight *= Math.max(0, facing) ** 64 * Math.exp(-plane / (0.25 * foot[i])
              - Math.abs(luminance(source, j * 6) - centre) / spread);
          }
          for (let c = 0; c < 6; c++) sum[c] += source[j * 6 + c] * weight;
          varianceSum += noise[j] * weight * weight;
          total += weight;
        }
      }
      for (let c = 0; c < 6; c++) target[i * 6 + c] = sum[c] / total;
      next[i] = varianceSum / (total * total);
    }
    [source, target] = [target, source];
    [noise, next] = [next, noise];
  }
  light.set(source);
}

/** One point of a seam: four texels of the atlas and their bilinear weights on each side. */
export interface SeamSample {
  readonly a: readonly number[];
  readonly aw: readonly number[];
  readonly b: readonly number[];
  readonly bw: readonly number[];
}

/** The bilinear footprint of the point (u, v), in texels, on layer `atlas`; null where it leaves the filled texels. */
function footprint(u: number, v: number, atlas: number, width: number, filled: Uint8Array): [number[], number[]] | null {
  const x = Math.floor(u - 0.5), y = Math.floor(v - 0.5), fx = u - 0.5 - x, fy = v - 0.5 - y;
  const texels: number[] = [], weights: number[] = [];
  for (let k = 0; k < 4; k++) {
    const weight = (k & 1 ? fx : 1 - fx) * (k & 2 ? fy : 1 - fy);
    if (weight < 1e-6) continue;
    const tx = x + (k & 1), ty = y + (k >> 1), at = (atlas * width + ty) * width + tx;
    if (tx < 0 || ty < 0 || tx >= width || ty >= width || !filled[at]) return null;
    texels.push(at);
    weights.push(weight);
  }
  return [texels, weights];
}

/**
 * The seams of the receivers: edges two triangles share in the world, on faces that agree, whose atlas coordinates
 * differ. Each is sampled twice per texel of its longer side. `filled` marks the texels that hold light, per atlas
 * pixel and layer.
 */
export function findSeams<T extends DiffuseGiContentStaticSource>(atlas: LightmapAtlas,
  content: Omit<DiffuseGiContentSource, 'statics'> & { readonly statics: readonly T[] }, statics: LightmapStatic<T>[],
  filled: Uint8Array): SeamSample[] {
  interface Edge { atlas: number; from: number[]; to: number[]; normal: number[] }
  const edges = new Map<string, Edge[]>(), samples: SeamSample[] = [], { width } = atlas;
  for (const id of atlas.ids) {
    const s = statics[id], m = content.meshes[s.mesh], binding = s.lightmap!;
    const { positions: p, indices } = decodeMesh(m, s.mesh, undefined);
    const flip = place(p, s) ? -1 : 1;
    const view = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
    const uv = (v: number): number[] => [0, 1].map(k =>
      (binding.offset[k] + view.getUint16(v * 24 + 20 + k * 2, true) / 65535 * binding.scale[k]) * width);
    // Positions to 1e-5 world units, so that the two sides of a split vertex meet.
    const key = (v: number): string => [0, 1, 2].map(k => Math.round(p[v * 3 + k] * 1e5)).join(',');
    for (let t = 0; t < indices.length; t += 3) {
      const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
      const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
      const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
      const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const length = flip * Math.hypot(n[0], n[1], n[2]);
      if (!length) continue;
      const normal = n.map(value => value / length);
      for (const [from, to] of [[a, b], [b, c], [c, a]]) {
        const one = key(from), two = key(to), forward = one < two;
        const name = forward ? `${one}|${two}` : `${two}|${one}`;
        const edge: Edge = { atlas: binding.atlas, from: uv(forward ? from : to), to: uv(forward ? to : from), normal };
        const list = edges.get(name);
        if (!list) edges.set(name, [edge]);
        else list.push(edge);
      }
    }
  }
  for (const list of edges.values()) {
    for (let i = 1; i < list.length; i++) {
      const one = list[0], two = list[i];
      if (one.normal[0] * two.normal[0] + one.normal[1] * two.normal[1] + one.normal[2] * two.normal[2] < 0.99) continue;
      if (one.atlas === two.atlas && [0, 1].every(k => Math.abs(one.from[k] - two.from[k]) < 1e-3 && Math.abs(one.to[k] - two.to[k]) < 1e-3)) continue;
      const span = Math.max(Math.hypot(one.to[0] - one.from[0], one.to[1] - one.from[1]),
        Math.hypot(two.to[0] - two.from[0], two.to[1] - two.from[1]));
      const count = Math.max(2, Math.ceil(span * 2));
      for (let k = 0; k < count; k++) {
        const t = (k + 0.5) / count;
        const at = (edge: Edge) => footprint(edge.from[0] + (edge.to[0] - edge.from[0]) * t,
          edge.from[1] + (edge.to[1] - edge.from[1]) * t, edge.atlas, width, filled);
        const first = at(one), second = at(two);
        if (first && second) samples.push({ a: first[0], aw: first[1], b: second[0], bw: second[1] });
      }
    }
  }
  return samples;
}

const mapped = new Float64Array(3);
/** A linear colour as the neutral tone mapping and sRGB encoding put it on screen, in 8-bit steps. */
function display(r: number, g: number, b: number, out: number[]): void {
  toneMapNeutral(mapped, r, g, b);
  for (let c = 0; c < 3; c++) {
    const v = Math.min(1, Math.max(0, mapped[c]));
    out[c] = 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
  }
}

/** The bilinear read of one channel of one layer: `data` holds two layers per atlas, four numbers a texel. */
function read(data: Float32Array, pixels: number, layer: number, texels: readonly number[], weights: readonly number[], c: number): number {
  let sum = 0;
  for (let i = 0; i < texels.length; i++) {
    const atlas = Math.floor(texels[i] / pixels);
    sum += weights[i] * data[((atlas * 2 + layer) * pixels + texels[i] % pixels) * 4 + c];
  }
  return sum;
}

/** The largest step across a seam, in 8-bit display steps, of the light of both layers on a white surface. */
export function seamStep(data: Float32Array, pixels: number, samples: readonly SeamSample[]): number {
  const one = [0, 0, 0], two = [0, 0, 0];
  let worst = 0;
  for (const { a, aw, b, bw } of samples) {
    const side = (texels: readonly number[], weights: readonly number[], out: number[]): void => {
      const c = [0, 1, 2].map(k => read(data, pixels, 0, texels, weights, k) + read(data, pixels, 1, texels, weights, k));
      display(c[0], c[1], c[2], out);
    };
    side(a, aw, one);
    side(b, bw, two);
    for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(one[c] - two[c]));
  }
  return worst;
}

/**
 * Makes both sides of every seam read the same, by projecting onto one sample's equality at a time (Kaczmarz), with a
 * shrinking step because the samples of an edge outnumber its texels.
 */
export function blendSeams(data: Float32Array, pixels: number, samples: readonly SeamSample[], iterations = 256): void {
  for (let iteration = 0; iteration < iterations; iteration++) {
    const relax = 1 - 0.75 * iteration / iterations;
    for (const { a, aw, b, bw } of samples) {
      let norm = 0;
      for (const w of aw) norm += w * w;
      for (const w of bw) norm += w * w;
      for (let layer = 0; layer < 2; layer++) {
        for (let c = 0; c < 3; c++) {
          const move = relax * (read(data, pixels, layer, a, aw, c) - read(data, pixels, layer, b, bw, c)) / norm;
          for (const [texels, weights, sign] of [[a, aw, -1], [b, bw, 1]] as const) {
            for (let i = 0; i < texels.length; i++) {
              const atlas = Math.floor(texels[i] / pixels);
              const at = ((atlas * 2 + layer) * pixels + texels[i] % pixels) * 4 + c;
              data[at] = Math.max(0, data[at] + sign * move * weights[i]);
            }
          }
        }
      }
    }
  }
}
