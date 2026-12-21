import { DIELECTRIC_F0 } from '../core/shading-constants.ts';
import { decodeMesh, diffuseGiMeshes, place, type DiffuseGiContentSource, type DiffuseGiContentStaticSource } from './content.ts';
import { DiffuseMesh } from './geometry.ts';
import { cone, createDiffuseGi, newLight, readSky, writeLight, type Light } from './producer.ts';
import { replayLight } from './protocol.ts';
import { ProbeRayQuery, ProbeScene } from './trace/probe.ts';
import type { DiffuseGiGrid, DiffuseGiLight, DiffuseGiOptions } from './types.ts';

export interface LightmapBakeOptions {
  /** Static placement indices. Other statics still block and reflect light. Defaults to all. */
  readonly receivers?: readonly number[];
  /** Pixels per placement, including the gutter. Defaults to 64. */
  readonly tileSize?: number;
  /** Tiles per atlas edge. Defaults to the smallest square that holds all receivers, up to 8. */
  readonly tilesPerSide?: number;
  /** Dilation distance in pixels around each UV island. Defaults to 2. */
  readonly padding?: number;
  /** Paths per covered texel, default 64. */
  readonly samples?: number;
  /** Number of reflecting surfaces visited, default 3. Zero keeps sky and visible emission. */
  readonly bounces?: number;
  /** Start rays this far above a surface in world units. Defaults to 0.0001. */
  readonly bias?: number;
  readonly seed?: number;
  readonly sky?: ArrayLike<number>;
  /** Only the reflected contribution is baked. Keep these lights in the renderer for direct illumination. */
  readonly lights?: readonly DiffuseGiLight[];
  /** Optional moving receivers in the same scene. */
  readonly probes?: Pick<DiffuseGiOptions, 'bounds' | 'size' | 'maxRayDistance' | 'raysPerProbe'>;
  readonly signal?: { throwIfAborted(): void };
  readonly onProgress?: (finishedTiles: number, total: number) => void;
}

export interface LightmapBake<T extends DiffuseGiContentStaticSource> {
  readonly lightmaps: { width: number; height: number; atlasCount: number; layersPerAtlas: 2; data: Uint16Array };
  readonly statics: readonly (Omit<T, 'lightmap'> & { lightmap?: { atlas: number; scale: number[]; offset: number[] } })[];
  readonly grid?: DiffuseGiGrid;
  readonly coveredTexels: number;
  readonly paths: number;
}

// Linear positive binary16 radiance, rounded once from the double-precision integral (ties to even).
// Keep the GPU resource module out of an offline Node or worker import.
export function radianceBits(value: number): number {
  if (!(value >= 0)) throw new RangeError('Invalid lightmap radiance');
  if (value >= 65504) return 0x7bff;
  const exponent = Math.max(-14, Math.floor(Math.log2(value)));
  const scaled = value * 2 ** (10 - exponent), whole = Math.floor(scaled);
  const fraction = scaled - whole;
  return ((exponent + 14) << 10) + whole + +(fraction > 0.5 || (fraction === 0.5 && (whole & 1) !== 0));
}

function integer(n: number, min: number, max: number, name: string): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new RangeError('Invalid lightmap ' + name);
  return n;
}

/** Internal: the validated numbers both bakes take from the options, each read once. */
export function bakeSettings(options: LightmapBakeOptions) {
  const samples = integer(options.samples ?? 64, 1, 1048576, 'samples');
  const bounces = integer(options.bounces ?? 3, 0, 8, 'bounces');
  const seed = integer(options.seed ?? 1, 0, 0xffffffff, 'seed');
  const bias = options.bias ?? 1e-4;
  if (!(bias > 0 && Number.isFinite(bias))) throw new RangeError('Invalid lightmap bias');
  const sky = new Float64Array(18), input = options.sky;
  const hasSky = input !== undefined;
  if (input !== undefined && readSky(sky, input) === 3) {
    for (let i = 3; i < 18; i++) sky[i] = sky[i % 3];
  }
  const lights = (options.lights ?? []).map(entry => {
    const light = newLight();
    writeLight(light, entry);
    return light;
  });
  return { samples, bounces, seed, bias, sky, hasSky, lights };
}

/** Cosine-weighted path tracing. Values are irradiance divided by pi, as read by both forward shaders.
 * Layer zero is unobstructed sky. Layer one holds the remaining transport. No receiver albedo is baked in. */
class Integrator {
  readonly hasSky: boolean;
  readonly sky: Float64Array;
  readonly ray = new Float64Array(8);
  readonly shadow = new Float64Array(8);
  readonly result = new Float64Array(6);
  readonly throughput = new Float64Array(3);
  readonly lights: Light[];
  readonly meshes: DiffuseMesh[];
  readonly query: ProbeRayQuery;
  readonly samples: number;
  readonly bounces: number;
  readonly bias: number;
  readonly seed: number;
  private state = 0;

  constructor(sources: Awaited<ReturnType<typeof diffuseGiMeshes>>, options: LightmapBakeOptions) {
    const settings = bakeSettings(options);
    this.samples = settings.samples;
    this.bounces = settings.bounces;
    this.seed = settings.seed;
    this.bias = settings.bias;
    this.sky = settings.sky;
    this.hasSky = settings.hasSky;
    this.lights = settings.lights;
    this.meshes = sources.map(m => new DiffuseMesh(m));
    this.query = new ProbeRayQuery(new ProbeScene(this.meshes, sources));
  }

  private random(): number {
    let v = this.state = (this.state + 0x9e3779b9) | 0;
    v = Math.imul(v ^ (v >>> 16), 0x21f0aaad);
    v = Math.imul(v ^ (v >>> 15), 0x735a2d97);
    return ((v ^ (v >>> 15)) >>> 0) / 4294967296;
  }

  private direct(nx: number, ny: number, nz: number): void {
    const s = this.shadow, ray = this.ray;
    for (let k = 0; k < 3; k++) s[k] = ray[k];
    for (const light of this.lights) {
      let x = light.vector[0], y = light.vector[1], z = light.vector[2], intensity = light.intensity;
      s[6] = Infinity;
      if (light.point) {
        x -= s[0]; y -= s[1]; z -= s[2];
        const d = Math.sqrt(x * x + y * y + z * z);
        if (d <= this.bias || d >= light.range) continue;
        x /= d; y /= d; z /= d;
        s[6] = d - this.bias;
        const d2 = Math.max(1e-4, d * d), r = d2 / (light.range * light.range);
        intensity *= Math.max(0, 1 - r * r) ** 2 / d2;
        if (light.outer < 1) intensity *= cone(light, x, y, z);
      }
      const cosine = nx * x + ny * y + nz * z;
      if (cosine <= 0 || !intensity) continue;
      s[3] = x; s[4] = y; s[5] = z;
      if (this.query.blocked(s, light.blocker)) continue;
      for (let c = 0; c < 3; c++) this.result[3 + c] += this.throughput[c] * light.color[c] * intensity * cosine / Math.PI;
    }
  }

  sample(x: number, y: number, z: number, ax: number, ay: number, az: number, id: number): Float64Array {
    const r = this.ray, q = this.query, f = this.throughput, out = this.result, sky = this.sky, bias = this.bias;
    this.state = Math.imul(id + 1, 0x85ebca6b) ^ this.seed;
    out.fill(0);
    const rotation = this.random() * Math.PI * 2;
    for (let path = 0; path < this.samples; path++) {
      let nx = ax, ny = ay, nz = az;
      r[0] = x + nx * bias; r[1] = y + ny * bias; r[2] = z + nz * bias; r[6] = Infinity;
      f.fill(1);
      for (let bounce = 0; bounce <= this.bounces; bounce++) {
        const u = bounce ? this.random() : (path + 0.5) / this.samples;
        const angle = bounce ? this.random() * Math.PI * 2 : rotation + 2.399963229728653 * path;
        const a = Math.sqrt(u) * Math.cos(angle), b = Math.sqrt(u) * Math.sin(angle), h = Math.sqrt(1 - u);
        const up = Math.abs(ny) < 0.99, inv = 1 / Math.sqrt(up ? nx * nx + nz * nz : ny * ny + nz * nz);
        const tx = up ? nz * inv : 0, ty = up ? 0 : -nz * inv, tz = up ? -nx * inv : ny * inv;
        const dx = r[3] = nx * h + tx * a + (ny * tz - nz * ty) * b;
        const dy = r[4] = ny * h + ty * a + (nz * tx - nx * tz) * b;
        const dz = r[5] = nz * h + tz * a + (nx * ty - ny * tx) * b;
        if (!q.closest(this.meshes, r)) {
          const ix = dx < 0 ? 3 : 0, iy = dy < 0 ? 9 : 6, iz = dz < 0 ? 15 : 12;
          for (let c = 0; c < 3; c++) {
            out[(bounce ? 3 : 0) + c] += f[c] * (dx * dx * sky[ix + c] + dy * dy * sky[iy + c] + dz * dz * sky[iz + c]);
          }
          break;
        }
        const mesh = this.meshes[q.mesh];
        if (!q.front && !mesh.doubleSided) break;
        for (let c = 0; c < 3; c++) {
          out[3 + c] += f[c] * mesh.emission[c];
          f[c] *= mesh.albedo[c] * (1 - DIELECTRIC_F0);
        }
        if (bounce === this.bounces || f[0] + f[1] + f[2] === 0) break;
        // diffuseGiMeshes produces world-space static triangles.
        const k = q.triangle * 3, sign = q.front ? 1 : -1;
        nx = mesh.normals[k] * sign; ny = mesh.normals[k + 1] * sign; nz = mesh.normals[k + 2] * sign;
        r[0] += dx * q.distance + nx * bias; r[1] += dy * q.distance + ny * bias; r[2] += dz * q.distance + nz * bias;
        this.direct(nx, ny, nz);
      }
    }
    for (let i = 0; i < 6; i++) out[i] /= this.samples;
    return out;
  }
}

// Dilation never crosses a placement boundary. Copy from the previous ring only, with deterministic tie breaking.
export function dilate(data: Uint16Array | Float32Array, coverage: Uint16Array, side: number, pad: number, start: number, width: number): void {
  for (let ring = 1; ring <= pad; ring++) {
    for (let i = 0; i < coverage.length; i++) {
      if (coverage[i]) continue;
      const x = i % side, y = Math.floor(i / side);
      for (let v = Math.max(0, y - 1); v <= Math.min(y + 1, side - 1) && !coverage[i]; v++) {
        for (let u = Math.max(0, x - 1); u <= Math.min(x + 1, side - 1); u++) {
          const c = coverage[v * side + u];
          if (!c || c > ring) continue;
          for (let l = 0; l < 2; l++) {
            const at = start + l * width * width;
            const source = (at + v * width + u) * 4;
            data.copyWithin((at + y * width + x) * 4, source, source + 4);
          }
          coverage[i] = ring + 1;
          break;
        }
      }
    }
  }
}

// Break ties towards -X, then +Y. At an unpadded tile boundary choose the inward
// direction instead, so even corner texels have one owner along a shared diagonal.
function edge(ax: number, ay: number, bx: number, by: number, left: boolean, bottom: boolean): boolean {
  return ay === by ? (bottom ? ax > bx : ax < bx) : (left ? ay > by : ay < by);
}

type Content<T> = Omit<DiffuseGiContentSource, 'statics'> & { readonly statics: readonly T[] };

/** Internal: the atlas of a bake, validated before anything is decoded. */
export function lightmapAtlas<T extends DiffuseGiContentStaticSource>(content: Content<T>, options: LightmapBakeOptions) {
  const tile = integer(options.tileSize ?? 64, 2, 8192, 'tile size');
  const pad = integer(options.padding ?? 2, 0, Math.floor((tile - 2) / 2), 'padding');
  const ids = options.receivers ?? content.statics.map((_, i) => i);
  if (!ids.length || new Set(ids).size !== ids.length) throw new RangeError('Lightmaps require distinct receivers');
  const side = integer(options.tilesPerSide ?? Math.min(8, Math.ceil(Math.sqrt(ids.length))), 1, Math.floor(8192 / tile), 'atlas size');
  const width = side * tile, pixels = width * width, atlasCount = Math.ceil(ids.length / (side * side));
  if (atlasCount > 255 || pixels * atlasCount > 67108864) throw new RangeError('Lightmap array too large');
  return { tile, pad, ids, side, width, pixels, atlasCount };
}

export type LightmapAtlas = ReturnType<typeof lightmapAtlas>;
export type LightmapStatic<T> = Omit<T, 'lightmap'> & { lightmap?: { atlas: number; scale: number[]; offset: number[] } };

/** Internal: the statics of the result. All previous bindings refer to the replaced atlas, including placements outside this bake. */
export function lightmapStatics<T extends DiffuseGiContentStaticSource>(statics: readonly T[]): LightmapStatic<T>[] {
  return statics.map(s => {
    if (!('lightmap' in s)) return s;
    const clean = { ...s };
    delete clean.lightmap;
    return clean;
  });
}

/** One covered texel: tile coordinates, its index in the atlas array, world position and unit normal. */
export type LightmapTexel = (x: number, y: number, at: number, px: number, py: number, pz: number,
  nx: number, ny: number, nz: number) => void;

/**
 * Internal: rasterizes the authored unorm16 UV2 coordinates of receiver `slot`, never the material UV transform, binds
 * its static to its tile and calls `texel` for each covered texel. `coverage` (tile²) is left 1 where covered.
 * Returns the index of the tile's first texel in the atlas array and the number of texels covered.
 */
export function rasterizeReceiver<T extends DiffuseGiContentStaticSource>(atlas: LightmapAtlas, content: Content<T>,
  statics: LightmapStatic<T>[], slot: number, coverage: Uint16Array, signal: LightmapBakeOptions['signal'], texel: LightmapTexel,
): { start: number; covered: number } {
  const { tile, pad, ids, side, width, pixels } = atlas, inset = pad || 0.5, span = tile - 2 * inset;
  const id = integer(ids[slot], 0, statics.length - 1, 'receiver'), s = statics[id], m = content.meshes[s.mesh];
  if (!m || m.layout !== 'static' || m.vertexColors || m.morph || m.clusterLod) throw new RangeError('Lightmap receiver needs a rigid mesh with UV2');
  const { positions: p, indices } = decodeMesh(m, s.mesh, undefined);
  const flip = place(p, s) ? -1 : 1;
  const layer = Math.floor(slot / (side * side)), left = (slot % side) * tile, top = Math.floor(slot / side) % side * tile;
  const start = layer * 2 * pixels + top * width + left;
  let covered = 0;
  // Without a gutter keep both endpoints on texel centres, even across a shared atlas edge.
  const scaleUv = span / width;
  statics[id] = { ...s, lightmap: { atlas: layer, scale: [scaleUv, scaleUv], offset: [(left + inset) / width, (top + inset) / width] } };
  const view = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const uv = (v: number, k: number) => inset + view.getUint16(v * 24 + 20 + k * 2, true) * span / 65535;
  coverage.fill(0);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    const ax = uv(a, 0), ay = uv(a, 1), bx = uv(b, 0), by = uv(b, 1), cx = uv(c, 0), cy = uv(c, 1);
    const det = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (det === 0) throw new RangeError('Missing or degenerate lightmap UV2 triangle');
    const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
    const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const scale = flip / Math.hypot(nx, ny, nz);
    if (!Number.isFinite(scale)) continue;
    const reversed = det < 0;
    for (let y = Math.floor(Math.min(ay, by, cy)); y < Math.max(ay, by, cy); y++) {
      signal?.throwIfAborted();
      for (let x = Math.floor(Math.min(ax, bx, cx)); x < Math.max(ax, bx, cx); x++) {
        const px = x + 0.5, py = y + 0.5;
        const u = ((px - ax) * (cy - ay) - (py - ay) * (cx - ax)) / det;
        const v = ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / det;
        const w = 1 - u - v;
        const leftEdge = !pad && x === 0, bottomEdge = !pad && y === tile - 1;
        if (Math.min(u, v, w) < -1e-10 ||
            (Math.abs(u) < 1e-10 && edge(cx, cy, ax, ay, leftEdge, bottomEdge) === reversed) ||
            (Math.abs(v) < 1e-10 && edge(ax, ay, bx, by, leftEdge, bottomEdge) === reversed) ||
            (Math.abs(w) < 1e-10 && edge(bx, by, cx, cy, leftEdge, bottomEdge) === reversed)) continue;
        const i = y * tile + x;
        if (coverage[i]) throw new RangeError('Overlapping lightmap UV2 charts');
        coverage[i] = 1;
        covered++;
        texel(x, y, start + y * width + x, p[a * 3] + u * ux + v * vx, p[a * 3 + 1] + u * uy + v * vy,
          p[a * 3 + 2] + u * uz + v * vz, nx * scale, ny * scale, nz * scale);
      }
    }
  }
  if (!covered) throw new RangeError('No texels covered by the lightmap receiver');
  return { start, covered };
}

/** Rasterize the authored unorm16 UV2 coordinates of each static, never the material UV transform. */
export async function bakeLightmaps<T extends DiffuseGiContentStaticSource>(
  content: Content<T>, options: LightmapBakeOptions = {},
): Promise<LightmapBake<T>> {
  const atlas = lightmapAtlas(content, options), { tile, pad, ids, width, pixels, atlasCount } = atlas;
  options.signal?.throwIfAborted();
  const sources = await diffuseGiMeshes(content, { clusterProxy: false });
  const integrator = new Integrator(sources, options);
  // A probe's generation zero already reflects direct lights at a hit. For zero bounces trace only
  // sky and visible emission. Snapshot the same validated inputs before application progress callbacks.
  const probes = options.probes;
  const solver = probes && createDiffuseGi({ ...probes, sky: integrator.hasSky ? integrator.sky : undefined, meshes: sources,
    lights: integrator.bounces ? integrator.lights.map(light => replayLight(light.raw)) : [],
    bounces: Math.max(0, integrator.bounces - 1) });
  const data = new Uint16Array(pixels * 8 * atlasCount), coverage = new Uint16Array(tile * tile);
  const statics = lightmapStatics(content.statics);
  let coveredTexels = 0;
  for (let slot = 0; slot < ids.length; slot++) {
    options.signal?.throwIfAborted();
    const { start, covered } = rasterizeReceiver(atlas, content, statics, slot, coverage, options.signal,
      (_x, _y, at, px, py, pz, nx, ny, nz) => {
        const rgb = integrator.sample(px, py, pz, nx, ny, nz, at);
        for (let l = 0; l < 2; l++) {
          const offset = (at + l * pixels) * 4;
          for (let k = 0; k < 3; k++) data[offset + k] = radianceBits(rgb[l * 3 + k]);
          data[offset + 3] = 0x3c00;
        }
      });
    coveredTexels += covered;
    dilate(data, coverage, tile, pad, start, width);
    options.onProgress?.(slot + 1, ids.length);
  }
  options.signal?.throwIfAborted();
  const grid = solver?.bake();
  return { statics, lightmaps: { width, height: width, atlasCount, layersPerAtlas: 2, data },
    grid, coveredTexels, paths: coveredTexels * integrator.samples };
}
