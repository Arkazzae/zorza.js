// diffuseGiMeshes: the producer's input made from the SceneContent a game passes to createScene, so that the room is not
// written a second time as DiffuseGiMesh entries.
//
// Vertices decode as src/render/vertex-layout.ts decodeVertices does: position = aabbMin + u16 / 65535 × (aabbMax −
// aabbMin), uv0 = uvMin + u16 / 65535 × (uvMax − uvMin), vertex colours from bytes 20–23. A static is placed as the
// renderer places it: world = position + rotate(q, scale ⊙ local). Skinned meshes take their rest pose, morphed ones
// their static's weights.
//
// Each triangle takes its own colour: the mean of its textures over its own UV area, read from the level of a linear
// pyramid where that area is a few texels, so a palette texture keeps its cells and a tiled floor gets the whole
// texture's mean. Triangles are then grouped, because the producer takes at most 64 entries: one group per material,
// split by colour while entries are free, or merged by closest colour (Ward's criterion, area-weighted) when there are
// too many. Emitters and the two sidednesses never merge.
//
// The input types are structural (the fields of SceneContent this module reads), so it depends on core and on the
// producer's limits only.

import { checkClusterMesh, clusterIndices, type ClusterLodData } from '../core/cluster-lod.ts';
import { hexToLinear } from '../core/math/color.ts';
import { fail } from '../core/assert.ts';
import { MAX_INDICES, MAX_MESHES } from './producer.ts';
import type { DiffuseGiMesh, DiffuseGiVec3 } from './types.ts';

/** The fields of a mesh (MeshDesc) that diffuseGiMeshes reads. */
export interface DiffuseGiContentMeshSource {
  readonly clusterLod?: ClusterLodData;
  readonly clusterStream?: boolean;
  readonly name: string;
  readonly layout: string;
  readonly vertexCount: number;
  readonly vertices: Uint8Array;
  readonly indices: Uint8Array;
  readonly indexFormat: string;
  readonly aabbMin: ArrayLike<number>;
  readonly aabbMax: ArrayLike<number>;
  readonly uvMin: ArrayLike<number>;
  readonly uvMax: ArrayLike<number>;
  readonly vertexColors?: boolean;
  readonly secondaryUv?: Uint8Array;
  readonly morph?: {
    readonly targetCount: number;
    readonly attributes: number;
    readonly deltas: Uint8Array;
    readonly scales: ArrayLike<number>;
    readonly weights?: ArrayLike<number>;
  };
  readonly submeshes: readonly { readonly firstIndex: number; readonly indexCount: number; readonly baseVertex?: number; readonly material: number }[];
}

/** The fields of a texture (TextureDesc) that diffuseGiMeshes reads. */
export interface DiffuseGiContentTextureSource {
  readonly usage: string;
  readonly colorSpace?: string;
  readonly image?: unknown;
  readonly bytes?: Uint8Array;
  readonly mime?: string;
  readonly compressed?: unknown;
  readonly target?: unknown;
}

/** The fields of a material (MaterialDesc) that diffuseGiMeshes reads. */
export interface DiffuseGiContentMaterialSource {
  readonly name?: string;
  readonly color?: string | ArrayLike<number>;
  readonly alpha?: number;
  readonly emissive?: string | ArrayLike<number>;
  readonly metallic?: number;
  readonly alphaMode?: string;
  readonly alphaCutoff?: number;
  readonly doubleSided?: boolean;
  readonly unlit?: boolean;
  readonly glass?: unknown;
  readonly impostor?: unknown;
  readonly colorTexture?: number;
  readonly ormTexture?: number;
  readonly emissiveTexture?: number;
  readonly wrap?: string;
  readonly sampler?: { readonly addressModeU?: string; readonly addressModeV?: string };
  readonly uvScaleOffset?: ArrayLike<number>;
  readonly ormUv?: ArrayLike<number>;
  readonly emissiveUv?: ArrayLike<number>;
  readonly secondaryUv?: readonly string[];
  readonly animatedUv?: readonly string[];
  readonly colorUv?: ArrayLike<number>;
}

/** The fields of a static placement (StaticInstanceDesc) that diffuseGiMeshes reads. */
export interface DiffuseGiContentStaticSource {
  readonly mesh: number;
  readonly position?: ArrayLike<number>;
  readonly rotation?: ArrayLike<number>;
  readonly scale?: number | ArrayLike<number>;
  readonly materials?: readonly number[];
  readonly tint?: ArrayLike<number>;
  readonly morphWeights?: ArrayLike<number>;
}

/** The fields of scene content (SceneContent) that diffuseGiMeshes reads. */
export interface DiffuseGiContentSource {
  readonly meshes: readonly DiffuseGiContentMeshSource[];
  readonly textures?: readonly DiffuseGiContentTextureSource[];
  readonly materials?: readonly DiffuseGiContentMaterialSource[];
  readonly statics?: readonly DiffuseGiContentStaticSource[];
}

export interface DiffuseGiContentOptions {
  /** Match the producer's rays per probe. Automatic cluster error is calibrated at 64 and 256 rays. */
  readonly raysPerProbe?: number;
  /** Maximum object-space error as a fraction of each cluster mesh's radius. False forces the full mesh.
   * Without an override, unknown ray counts keep the full mesh. */
  readonly clusterProxy?: number | false;
  /** Hard triangle budget across all placements. The converter never increases the error to fit. */
  readonly maxTriangles?: number;
  /**
   * Names of meshes to keep as entries of their own, in local space, for setMeshTransform: one entry per name, so a
   * repeated name gives one more. They come last in the result, in this order. Rigid and unscaled.
   */
  readonly dynamic?: readonly string[];
  /** Linear albedo by material name. It replaces the material's factor, textures and metalness. */
  readonly albedo?: Readonly<Record<string, ArrayLike<number>>>;
  /** Receives each warning, such as a texture that cannot be read. Defaults to console.warn. */
  readonly onWarning?: (message: string) => void;
}

/** One entry of diffuseGiMeshes: a DiffuseGiMesh that says where it came from. */
export interface DiffuseGiContentMesh extends DiffuseGiMesh {
  readonly positions: Float64Array;
  readonly indices: Uint32Array;
  readonly albedo: DiffuseGiVec3;
  readonly emission: DiffuseGiVec3;
  readonly doubleSided: boolean;
  /** Indices into SceneContent.materials of the triangles the entry holds, ascending. */
  readonly materials: readonly number[];
  /** For an entry of options.dynamic, its index into SceneContent.meshes; −1 for static geometry. */
  readonly mesh: number;
}

/** A group whose triangles' colours vary by more than this (area-weighted variance summed over RGB) may be split. */
const SPLIT_VARIANCE = 1e-3;
/** A masked material is left out when less than this share of its area passes its cutoff. */
const MASK_COVERAGE = 0.5;
/** A triangle is read from the level where its UV area is at most this many texels, at four points. */
const LEVEL_TEXELS = 4;
/** Level 0 of a texture has at most this many texels on its longer side: a larger image is reduced from its bytes. */
const LEVEL_SIDE = 1024;
/** Emission under this share of a material's emissive factor counts as none: a compressed black texel is seldom 0. */
const EMISSION_FLOOR = 1 / 256;
/** As createScene does: content without a material list has one default material. */
const DEFAULT_MATERIALS: readonly DiffuseGiContentMaterialSource[] = [{}];
const SAMPLE_WEIGHTS = [1 / 3, 1 / 3, 1 / 3, 2 / 3, 1 / 6, 1 / 6, 1 / 6, 2 / 3, 1 / 6, 1 / 6, 1 / 6, 2 / 3];

let srgbTable: Float32Array | null = null;
/** sRGB byte → linear, made on first use so that importing the module costs nothing. */
function srgb(): Float32Array {
  if (srgbTable === null) {
    srgbTable = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      srgbTable[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
  }
  return srgbTable;
}

/** A texture reduced once to linear RGBA levels, level 0 first, or the reason it cannot be read. */
interface Pyramid { readonly widths: number[]; readonly heights: number[]; readonly levels: Float32Array[] }
type Readable = Pyramid | string;

interface Pixels { readonly width: number; readonly height: number; readonly data: ArrayLike<number> }

function isPixels(image: unknown): image is Pixels {
  const p = image as Pixels;
  return typeof p === 'object' && p !== null && typeof p.width === 'number' && typeof p.height === 'number'
    && typeof p.data === 'object' && p.data !== null && typeof p.data.length === 'number';
}

/** Draws an ImageBitmap or canvas into a 2D canvas and reads its unpremultiplied bytes, where a 2D canvas exists. */
function drawn(image: CanvasImageSource & { width: number; height: number }): Pixels | null {
  if (typeof OffscreenCanvas === 'undefined') return null;
  // Read back at once, so a CPU canvas: a GPU one would be read from the card again.
  const canvas = new OffscreenCanvas(image.width, image.height), context = canvas.getContext('2d', { willReadFrequently: true });
  if (context === null) return null;
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, image.width, image.height);
}

async function pixelsOf(texture: DiffuseGiContentTextureSource): Promise<Pixels | string> {
  if (texture.compressed !== undefined) return 'it is block-compressed';
  if (texture.target !== undefined) return 'it is a view target';
  if (texture.image !== undefined) {
    if (isPixels(texture.image)) return texture.image;
    const read = drawn(texture.image as CanvasImageSource & { width: number; height: number });
    return read ?? 'an ImageBitmap or canvas needs a 2D canvas, which this runtime does not have';
  }
  if (texture.bytes !== undefined) {
    if (typeof createImageBitmap === 'undefined' || typeof OffscreenCanvas === 'undefined') {
      return 'encoded bytes need createImageBitmap and a 2D canvas, which this runtime does not have';
    }
    try {
      const bitmap = await createImageBitmap(new Blob([texture.bytes as Uint8Array<ArrayBuffer>], { type: texture.mime }), {
        premultiplyAlpha: 'none', colorSpaceConversion: 'none',
      });
      const read = drawn(bitmap);
      bitmap.close();
      return read ?? 'encoded bytes need a 2D canvas, which this runtime does not have';
    } catch {
      return 'its bytes did not decode';
    }
  }
  return 'it has no image';
}

export function pyramidOf(pixels: Pixels, linear: boolean, index: number): Pyramid {
  const { width, height, data } = pixels;
  if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) || data.length < width * height * 4) {
    fail(`GI content: texture ${index} needs width × height × 4 bytes of pixels`);
  }
  // Level 0 is a box filter of the bytes, straight to at most LEVEL_SIDE texels on the longer side, so a large image
  // never takes float RGBA at full size. An image within the limit keeps its texels.
  const scale = Math.min(1, LEVEL_SIDE / Math.max(width, height));
  const w0 = Math.max(1, Math.floor(width * scale)), h0 = Math.max(1, Math.floor(height * scale));
  const table = srgb(), base = new Float32Array(w0 * h0 * 4);
  for (let y = 0; y < h0; y++) {
    const y0 = y * height / h0 | 0, y1 = Math.max(y0 + 1, (y + 1) * height / h0 | 0);
    for (let x = 0; x < w0; x++) {
      const x0 = x * width / w0 | 0, x1 = Math.max(x0 + 1, (x + 1) * width / w0 | 0), o = (y * w0 + x) * 4;
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
        const i = (sy * width + sx) * 4;
        if (linear) { r += data[i]; g += data[i + 1]; b += data[i + 2]; } else { r += table[data[i]]; g += table[data[i + 1]]; b += table[data[i + 2]]; }
        a += data[i + 3];
      }
      const n = (y1 - y0) * (x1 - x0), k = linear ? 1 / (255 * n) : 1 / n;
      base[o] = r * k; base[o + 1] = g * k; base[o + 2] = b * k; base[o + 3] = a / (255 * n);
    }
  }
  const widths = [w0], heights = [h0], levels = [base];
  let w = w0, h = h0, level = base;
  while (w > 1 || h > 1) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1), next = new Float32Array(nw * nh * 4);
    // A box of the texels this one covers; an odd last row or column joins the box before it.
    for (let y = 0; y < nh; y++) {
      const y0 = y * h / nh | 0, y1 = Math.max(y0 + 1, (y + 1) * h / nh | 0);
      for (let x = 0; x < nw; x++) {
        const x0 = x * w / nw | 0, x1 = Math.max(x0 + 1, (x + 1) * w / nw | 0), o = (y * nw + x) * 4;
        let r = 0, g = 0, b = 0, a = 0;
        for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
          const s = (sy * w + sx) * 4;
          r += level[s]; g += level[s + 1]; b += level[s + 2]; a += level[s + 3];
        }
        const n = (y1 - y0) * (x1 - x0);
        next[o] = r / n; next[o + 1] = g / n; next[o + 2] = b / n; next[o + 3] = a / n;
      }
    }
    widths.push(nw); heights.push(nh); levels.push(next);
    w = nw; h = nh; level = next;
  }
  return { widths, heights, levels };
}

const REPEAT = 0, CLAMP = 1, MIRROR = 2;
function addressMode(mode: string | undefined, wrap: string | undefined): number {
  const m = mode ?? (wrap === 'clamp' ? 'clamp-to-edge' : 'repeat');
  return m === 'clamp-to-edge' ? CLAMP : m === 'mirror-repeat' ? MIRROR : REPEAT;
}

function wrapIndex(i: number, n: number, mode: number): number {
  if (mode === CLAMP) return i < 0 ? 0 : i >= n ? n - 1 : i;
  if (mode === MIRROR) {
    const m = ((i % (2 * n)) + 2 * n) % (2 * n);
    return m < n ? m : 2 * n - 1 - m;
  }
  return ((i % n) + n) % n;
}

/**
 * Reads a triangle's texture at four points (its centroid and the midpoints toward its corners), bilinear, from the
 * level where its UV area is at most LEVEL_TEXELS texels. Writes RGBA per point into out[0 … 15].
 */
function sampleTriangle(p: Pyramid, uv: Float64Array, modeU: number, modeV: number, out: Float64Array): void {
  const area = Math.abs((uv[2] - uv[0]) * (uv[5] - uv[1]) - (uv[4] - uv[0]) * (uv[3] - uv[1])) * 0.5 * p.widths[0] * p.heights[0];
  let level = 0;
  for (let texels = area; texels > LEVEL_TEXELS && level < p.levels.length - 1; texels /= 4) level++;
  const w = p.widths[level], h = p.heights[level], data = p.levels[level];
  for (let s = 0; s < 4; s++) {
    const k = s * 3, a = SAMPLE_WEIGHTS[k], b = SAMPLE_WEIGHTS[k + 1], c = SAMPLE_WEIGHTS[k + 2];
    const x = (a * uv[0] + b * uv[2] + c * uv[4]) * w - 0.5, y = (a * uv[1] + b * uv[3] + c * uv[5]) * h - 0.5;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const xa = wrapIndex(x0, w, modeU), xb = wrapIndex(x0 + 1, w, modeU), ya = wrapIndex(y0, h, modeV), yb = wrapIndex(y0 + 1, h, modeV);
    const t00 = (ya * w + xa) * 4, t10 = (ya * w + xb) * 4, t01 = (yb * w + xa) * 4, t11 = (yb * w + xb) * 4;
    for (let ch = 0; ch < 4; ch++) {
      out[s * 4 + ch] = (data[t00 + ch] * (1 - fx) + data[t10 + ch] * fx) * (1 - fy) + (data[t01 + ch] * (1 - fx) + data[t11 + ch] * fx) * fy;
    }
  }
}

function proxyMesh(mesh: DiffuseGiContentMeshSource, lod: ClusterLodData, fraction: number): DiffuseGiContentMeshSource {
  const sub = mesh.submeshes[0];
  checkClusterMesh(mesh, lod);
  const bytes = mesh.indices;
  const pool = mesh.indexFormat === 'uint16' ? new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2)
    : new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  const cut = fraction > 0 ? clusterIndices(lod, pool, fraction * lod.radius) : new Uint32Array(pool.subarray(0, sub.indexCount));
  if (!cut.length) throw new RangeError('GI proxy has no triangles');
  const remap = new Int32Array(mesh.vertexCount).fill(-1);
  const vertices = new Uint8Array(24 * Math.min(cut.length, mesh.vertexCount));
  let vertexCount = 0;
  for (let i = 0; i < cut.length; i++) {
    const v = cut[i];
    if (v >= mesh.vertexCount) throw new RangeError('GI proxy vertex outside the mesh');
    if (remap[v] < 0) {
      vertices.set(mesh.vertices.subarray(v * 24, v * 24 + 24), vertexCount * 24);
      remap[v] = vertexCount++;
    }
    cut[i] = remap[v];
  }
  return { ...mesh, clusterLod: undefined, vertexCount, vertices: vertices.subarray(0, 24 * vertexCount),
    indexFormat: 'uint32', indices: new Uint8Array(cut.buffer), submeshes: [{ ...sub, indexCount: cut.length }] };
}

/** One placed mesh: its triangles' world (or, for a dynamic entry, local) corners, materials and UVs. */
interface Decoded {
  /** xyz per vertex. */
  readonly positions: Float64Array;
  /** Triangles in submesh order, three vertex indices each, baseVertex added; a mirror swaps the last two. */
  readonly indices: Uint32Array;
  /** Submesh of each triangle. */
  readonly submesh: Uint16Array;
  readonly uv: Float64Array;
  readonly uv2: Float64Array | null;
  /** Linear RGBA per vertex, or null without vertex colours. */
  readonly colors: Float32Array | null;
}

export function decodeMesh(m: DiffuseGiContentMeshSource, index: number, morphWeights: ArrayLike<number> | undefined): Decoded {
  const where = `GI content: mesh ${index} (${m.name})`;
  const vc = m.vertexCount, stride = m.layout === 'skinned' ? 32 : 24;
  if (!(Number.isInteger(vc) && vc >= 0) || m.vertices.byteLength !== vc * stride) fail(`${where}: expected ${vc} × ${stride} vertex bytes`);
  const vb = m.vertices.byteOffset % 2 === 0 ? m.vertices : m.vertices.slice();
  const u16 = new Uint16Array(vb.buffer, vb.byteOffset, vc * stride / 2), half = stride / 2;
  const positions = new Float64Array(vc * 3), uv = new Float64Array(vc * 2);
  const lo = m.aabbMin, hi = m.aabbMax, uvLo = m.uvMin, uvHi = m.uvMax;
  for (let v = 0; v < vc; v++) {
    const h = v * half;
    for (let k = 0; k < 3; k++) positions[v * 3 + k] = lo[k] + (u16[h + k] / 65535) * (hi[k] - lo[k]);
    for (let k = 0; k < 2; k++) uv[v * 2 + k] = uvLo[k] + (u16[h + 8 + k] / 65535) * (uvHi[k] - uvLo[k]);
  }
  let colors: Float32Array | null = null;
  if (m.vertexColors === true) {
    colors = new Float32Array(vc * 4);
    for (let v = 0; v < vc; v++) for (let k = 0; k < 4; k++) colors[v * 4 + k] = vb[v * stride + 20 + k] / 255;
  }
  let uv2: Float64Array | null = null;
  if (m.secondaryUv !== undefined) {
    if (m.secondaryUv.byteLength !== vc * 8) fail(`${where}: expected ${vc} × 8 secondary UV bytes`);
    const sb = m.secondaryUv.byteOffset % 4 === 0 ? m.secondaryUv : m.secondaryUv.slice();
    uv2 = Float64Array.from(new Float32Array(sb.buffer, sb.byteOffset, vc * 2));
  }
  const morph = m.morph;
  if (morph !== undefined && morph.targetCount > 0) {
    // MorphDesc: per target and vertex, MORPH_WORDS[attributes] u32 words of snorm16 pairs, position xyz first.
    const words = [0, 2, 3, 5][morph.attributes];
    if (words === undefined || morph.deltas.byteLength !== morph.targetCount * vc * words * 4) fail(`${where}: morph deltas do not match its targets`);
    const db = morph.deltas.byteOffset % 2 === 0 ? morph.deltas : morph.deltas.slice();
    const i16 = new Int16Array(db.buffer, db.byteOffset, morph.deltas.byteLength / 2);
    for (let t = 0; t < morph.targetCount; t++) {
      const weight = morphWeights?.[t] ?? morph.weights?.[t] ?? 0, scale = morph.scales[t * 3];
      if (weight === 0) continue;
      for (let v = 0; v < vc; v++) {
        const o = (t * vc + v) * words * 2;
        for (let k = 0; k < 3; k++) positions[v * 3 + k] += weight * Math.max(i16[o + k] / 32767, -1) * scale;
      }
    }
  }
  const isz = m.indexFormat === 'uint16' ? 2 : 4;
  const ib = m.indices.byteOffset % isz === 0 ? m.indices : m.indices.slice();
  const total = ib.byteLength / isz | 0;
  const src = isz === 2 ? new Uint16Array(ib.buffer, ib.byteOffset, total) : new Uint32Array(ib.buffer, ib.byteOffset, total);
  let triangles = 0;
  for (const s of m.submeshes) triangles += Math.floor(s.indexCount / 3);
  const indices = new Uint32Array(triangles * 3), submesh = new Uint16Array(triangles);
  let t = 0;
  for (let s = 0; s < m.submeshes.length; s++) {
    const sm = m.submeshes[s], base = sm.baseVertex ?? 0, count = Math.floor(sm.indexCount / 3) * 3;
    if (!(sm.firstIndex >= 0 && sm.firstIndex + count <= total)) fail(`${where} submesh ${s}: index range out of bounds`);
    for (let k = 0; k < count; k += 3, t++) {
      for (let c = 0; c < 3; c++) {
        const x = src[sm.firstIndex + k + c] + base;
        if (!(x < vc)) fail(`${where} submesh ${s}: an index is not below vertexCount ${vc}`);
        indices[t * 3 + c] = x;
      }
      submesh[t] = s;
    }
  }
  return { positions, indices, submesh, uv, uv2, colors };
}

/** Places decoded positions in place: world = position + rotate(q, scale ⊙ local). Returns whether it mirrors. */
export function place(positions: Float64Array, s: DiffuseGiContentStaticSource): boolean {
  const p = s.position, q = s.rotation, sc = s.scale ?? 1;
  const sx = typeof sc === 'number' ? sc : sc[0], sy = typeof sc === 'number' ? sc : sc[1], sz = typeof sc === 'number' ? sc : sc[2];
  let x = q ? q[0] : 0, y = q ? q[1] : 0, z = q ? q[2] : 0, w = q ? q[3] : 1;
  const length = Math.hypot(x, y, z, w);
  if (!(length > 0 && length < Infinity) || !(sx * sy * sz !== 0 && Number.isFinite(sx * sy * sz))) fail('GI content: a static has an invalid rotation or scale');
  x /= length; y /= length; z /= length; w /= length;
  const r0 = 1 - 2 * (y * y + z * z), r1 = 2 * (x * y - z * w), r2 = 2 * (x * z + y * w);
  const r3 = 2 * (x * y + z * w), r4 = 1 - 2 * (x * x + z * z), r5 = 2 * (y * z - x * w);
  const r6 = 2 * (x * z - y * w), r7 = 2 * (y * z + x * w), r8 = 1 - 2 * (x * x + y * y);
  const px = p ? p[0] : 0, py = p ? p[1] : 0, pz = p ? p[2] : 0;
  for (let i = 0; i < positions.length; i += 3) {
    const lx = positions[i] * sx, ly = positions[i + 1] * sy, lz = positions[i + 2] * sz;
    positions[i] = px + r0 * lx + r1 * ly + r2 * lz;
    positions[i + 1] = py + r3 * lx + r4 * ly + r5 * lz;
    positions[i + 2] = pz + r6 * lx + r7 * ly + r8 * lz;
  }
  return sx * sy * sz < 0;
}

/**
 * Whether the producer keeps the triangle: a nonzero normal in double (geometry.ts) and nonzero f32 edges' cross
 * product (trace/bottom.ts), the vertices placed as the entry holds them.
 */
function hasArea(v: Float64Array, a: number, b: number, c: number): boolean {
  const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
  const vx = v[c] - v[a], vy = v[c + 1] - v[a + 1], vz = v[c + 2] - v[a + 2];
  if (Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) === 0) return false;
  const f = Math.fround;
  const ax = f(v[a]), ay = f(v[a + 1]), az = f(v[a + 2]);
  const ex = f(f(v[b]) - ax), ey = f(f(v[b + 1]) - ay), ez = f(f(v[b + 2]) - az);
  const gx = f(f(v[c]) - ax), gy = f(f(v[c + 1]) - ay), gz = f(f(v[c + 2]) - az);
  return !(ey * gz - ez * gy === 0 && ez * gx - ex * gz === 0 && ex * gy - ey * gx === 0);
}

function affine(uv: Float64Array, i: number, m: ArrayLike<number>): void {
  const u = uv[i], v = uv[i + 1];
  uv[i] = m[0] * u + m[1] * v + m[4];
  uv[i + 1] = m[2] * u + m[3] * v + m[5];
}

function names(list: readonly (string | undefined)[]): string {
  const named = [...new Set(list.filter((n): n is string => n !== undefined))];
  return named.length === 0 ? 'none' : named.map(n => JSON.stringify(n)).join(', ');
}

/** Triangles kept so far, in columns. */
class Triangles {
  count = 0;
  vertex = new Int32Array(3 * 1024);
  material = new Int32Array(1024);
  area = new Float64Array(1024);
  /** Albedo RGB, emission RGB, coverage. */
  values = new Float64Array(7 * 1024);

  push(a: number, b: number, c: number, material: number, area: number): number {
    if (this.count === this.material.length) {
      const grow = <T extends Int32Array | Float64Array>(x: T): T => {
        const next = new (x.constructor as new (n: number) => T)(x.length * 2);
        next.set(x);
        return next;
      };
      this.vertex = grow(this.vertex); this.material = grow(this.material); this.area = grow(this.area); this.values = grow(this.values);
    }
    const t = this.count++;
    this.vertex[t * 3] = a; this.vertex[t * 3 + 1] = b; this.vertex[t * 3 + 2] = c;
    this.material[t] = material; this.area[t] = area;
    return t;
  }
}

interface Group {
  readonly triangles: number[];
  readonly materials: Set<number>;
  readonly doubleSided: boolean;
  /** The material an emitting group holds, or −1. */
  readonly emitter: number;
  area: number;
  /** Area-weighted sums of albedo, of its squared length, and of emission. */
  readonly sum: Float64Array;
}

function groupOf(list: readonly number[], tris: Triangles, materials: Set<number>, doubleSided: boolean, emitter: number): Group {
  const g: Group = { triangles: [...list], materials, doubleSided, emitter, area: 0, sum: new Float64Array(7) };
  for (const t of list) {
    const a = tris.area[t], v = tris.values, o = t * 7;
    g.area += a;
    g.sum[0] += a * v[o]; g.sum[1] += a * v[o + 1]; g.sum[2] += a * v[o + 2];
    g.sum[3] += a * (v[o] * v[o] + v[o + 1] * v[o + 1] + v[o + 2] * v[o + 2]);
    g.sum[4] += a * v[o + 3]; g.sum[5] += a * v[o + 4]; g.sum[6] += a * v[o + 5];
  }
  return g;
}

/** Area-weighted sum of squared colour distances from the group's mean. */
function spread(g: Group): number {
  return g.area > 0 ? Math.max(0, g.sum[3] - (g.sum[0] ** 2 + g.sum[1] ** 2 + g.sum[2] ** 2) / g.area) : 0;
}

/** Splits a group in two along its widest colour channel at the cut that leaves the least spread, or returns null. */
function split(g: Group, tris: Triangles): [Group, Group] | null {
  const v = tris.values, list = g.triangles;
  let channel = 0, widest = -1;
  for (let ch = 0; ch < 3; ch++) {
    let sum = 0, square = 0;
    for (const t of list) { const a = tris.area[t]; sum += a * v[t * 7 + ch]; square += a * v[t * 7 + ch] ** 2; }
    const variance = square - sum * sum / g.area;
    if (variance > widest) { widest = variance; channel = ch; }
  }
  const order = [...list].sort((p, q) => v[p * 7 + channel] - v[q * 7 + channel] || p - q);
  const n = order.length, area = new Float64Array(n + 1), sum = new Float64Array((n + 1) * 4);
  for (let i = 0; i < n; i++) {
    const t = order[i], a = tris.area[t], o = t * 7;
    area[i + 1] = area[i] + a;
    sum[(i + 1) * 4] = sum[i * 4] + a * v[o];
    sum[(i + 1) * 4 + 1] = sum[i * 4 + 1] + a * v[o + 1];
    sum[(i + 1) * 4 + 2] = sum[i * 4 + 2] + a * v[o + 2];
    sum[(i + 1) * 4 + 3] = sum[i * 4 + 3] + a * (v[o] ** 2 + v[o + 1] ** 2 + v[o + 2] ** 2);
  }
  const sse = (from: number, to: number): number => {
    const a = area[to] - area[from];
    if (!(a > 0)) return 0;
    const r = sum[to * 4] - sum[from * 4], gr = sum[to * 4 + 1] - sum[from * 4 + 1], b = sum[to * 4 + 2] - sum[from * 4 + 2];
    return Math.max(0, sum[to * 4 + 3] - sum[from * 4 + 3] - (r * r + gr * gr + b * b) / a);
  };
  let best = -1, bestCost = Infinity;
  for (let i = 1; i < n; i++) {
    if (v[order[i] * 7 + channel] === v[order[i - 1] * 7 + channel]) continue;
    const cost = sse(0, i) + sse(i, n);
    if (cost < bestCost) { bestCost = cost; best = i; }
  }
  if (best < 0) return null;
  return [
    groupOf(order.slice(0, best), tris, g.materials, g.doubleSided, -1),
    groupOf(order.slice(best), tris, g.materials, g.doubleSided, -1),
  ];
}

/** Ward's merge cost: the rise in spread when two groups become one. */
function mergeCost(a: Group, b: Group): number {
  const ma = a.area, mb = b.area;
  if (!(ma > 0 && mb > 0)) return 0;
  let d = 0;
  for (let ch = 0; ch < 3; ch++) d += (a.sum[ch] / ma - b.sum[ch] / mb) ** 2;
  return ma * mb / (ma + mb) * d;
}

function merge(a: Group, b: Group): Group {
  const g: Group = {
    triangles: a.triangles.concat(b.triangles), materials: new Set([...a.materials, ...b.materials]),
    doubleSided: a.doubleSided, emitter: -1, area: a.area + b.area, sum: new Float64Array(7),
  };
  for (let i = 0; i < 7; i++) g.sum[i] = a.sum[i] + b.sum[i];
  return g;
}

function clampColor(r: number, g: number, b: number): DiffuseGiVec3 {
  const c = (x: number) => x > 1 ? 1 : x > 0 ? x : 0;
  return [c(r), c(g), c(b)];
}

/**
 * Makes diffuse GI input from scene content: every static's opaque triangles, placed and grouped into at most 64
 * entries with one linear albedo each, then one entry per name in `options.dynamic`. Pass the result as
 * DiffuseGiOptions.meshes. Reads texture pixels where it can; a texture it cannot read gives 0.5 × the factor and a
 * warning. Leaves out blended, additive, glass, unlit and impostor materials and masked ones that are mostly empty.
 */
export async function diffuseGiMeshes(content: DiffuseGiContentSource, options: DiffuseGiContentOptions = {}): Promise<DiffuseGiContentMesh[]> {
  const rays = options.raysPerProbe ?? 64;
  if (!Number.isInteger(rays) || rays < 16 || rays > 1024) throw new RangeError('GI raysPerProbe must be an integer from 16 to 1024');
  const budgetTriangles = options.maxTriangles ?? MAX_INDICES / 3;
  if (!(Number.isInteger(budgetTriangles) && budgetTriangles > 0 && budgetTriangles <= MAX_INDICES / 3)) {
    throw new RangeError('GI maxTriangles must be an integer from 1 to 262144');
  }
  const fraction = options.clusterProxy ?? (rays === 64 ? 1 / 128 : rays === 256 ? 2 ** -9.5 : false);
  if (fraction !== false && !(Number.isFinite(fraction) && fraction > 0)) throw new RangeError('GI clusterProxy must be positive and finite or false');
  // Select in local space once, independently of camera visibility. UVs, winding and per-instance overrides
  // then follow the same path as exact geometry. Compact the used vertices before duplicating placements.
  const meshes = content.meshes.map(m => {
    if (m.clusterStream && (!m.clusterLod || m.clusterLod.residency)) throw new RangeError('GI requires a fully loaded cluster hierarchy');
    if (('material' in m && typeof m.material === 'string') || m.submeshes.some(s => typeof s.material === 'string')) {
      throw new RangeError('Resolve named materials to numeric indices before GI conversion');
    }
    return m.clusterLod ? proxyMesh(m, m.clusterLod, fraction || 0) : m;
  });
  const materials = content.materials ?? DEFAULT_MATERIALS, textures = content.textures ?? [], statics = content.statics ?? [];
  if (materials.length === 0) fail('GI content: the scene has no materials; omit the list for one default material');
  const warn = options.onWarning ?? ((message: string) => console.warn(message));
  const dynamic: number[] = [];
  for (const name of options.dynamic ?? []) {
    const i = meshes.findIndex(m => m.name === name);
    if (i < 0) fail(`GI content: options.dynamic names no mesh ${JSON.stringify(name)}; the meshes are ${names(meshes.map(m => m.name))}`);
    dynamic.push(i);
  }
  const given = new Map<number, DiffuseGiVec3>();
  for (const [name, color] of Object.entries(options.albedo ?? {})) {
    let found = false;
    for (let i = 0; i < materials.length; i++) {
      if (materials[i].name !== name) continue;
      found = true;
      if (!(color.length >= 3 && [0, 1, 2].every(k => color[k] >= 0 && color[k] <= 1))) fail(`GI content: options.albedo[${JSON.stringify(name)}] must be three numbers from 0 to 1`);
      given.set(i, [color[0], color[1], color[2]]);
    }
    if (!found) fail(`GI content: options.albedo names no material ${JSON.stringify(name)}; the materials are ${names(materials.map(m => m.name))}`);
  }

  const label = (i: number) => `material ${i}${materials[i]?.name === undefined ? '' : ` (${materials[i].name})`}`;
  const included = (i: number): boolean => {
    const m = materials[i];
    if (m === undefined) fail(`GI content: a submesh uses material ${i}, which the content does not have`);
    return !((m.alphaMode !== undefined && m.alphaMode !== 'opaque' && m.alphaMode !== 'mask') || m.glass !== undefined || m.unlit === true || m.impostor !== undefined);
  };

  // Each texture is read and reduced once, when a kept material first needs it.
  const pyramids = new Map<number, Promise<Readable>>();
  const readable = (index: number | undefined): Promise<Readable> | null => {
    if (index === undefined) return null;
    let p = pyramids.get(index);
    if (p === undefined) {
      const t = textures[index];
      if (t === undefined) fail(`GI content: texture ${index} is not in the content`);
      const linear = (t.colorSpace ?? (t.usage === 'color' || t.usage === 'emissive' || t.usage === 'specular' ? 'srgb' : 'linear')) === 'linear';
      p = pixelsOf(t).then(pixels => typeof pixels === 'string' ? pixels : pyramidOf(pixels, linear, index));
      pyramids.set(index, p);
    }
    return p;
  };
  const linear = (i: number, field: 'color' | 'emissive'): ArrayLike<number> | undefined => {
    const value = materials[i][field];
    if (typeof value !== 'string') {
      if (value !== undefined && value.length !== 3) fail(`GI content: ${label(i)}: ${field} needs 3 numbers. Give alpha separately`);
      return value;
    }
    const rgb = [0, 0, 0];
    if (!hexToLinear(rgb, value)) fail(`GI content: ${label(i)}: ${field} is '${value}', not a colour`);
    return rgb;
  };
  interface MaterialTextures {
    color: ArrayLike<number> | undefined;
    emission: ArrayLike<number> | undefined;
    base: Readable | null;
    orm: Readable | null;
    emissive: Readable | null;
  }
  const materialTextures = new Map<number, MaterialTextures>();
  const texturesOf = async (i: number): Promise<MaterialTextures> => {
    let t = materialTextures.get(i);
    if (t === undefined) {
      const m = materials[i], own = given.has(i);
      const emission = linear(i, 'emissive');
      const emits = emission !== undefined && Math.max(emission[0], emission[1], emission[2]) > 0;
      t = {
        color: linear(i, 'color'), emission,
        base: own && m.alphaMode !== 'mask' ? null : await (readable(m.colorTexture) ?? null),
        orm: own || (m.metallic ?? 0) <= 0 ? null : await (readable(m.ormTexture) ?? null),
        emissive: emits ? await (readable(m.emissiveTexture) ?? null) : null,
      };
      for (const [slot, value, index] of [['base colour', t.base, m.colorTexture], ['emissive', t.emissive, m.emissiveTexture]] as const) {
        if (typeof value !== 'string') continue;
        if (own && slot === 'base colour') {
          warn(`GI content: ${label(i)}: its mask texture ${index} cannot be read (${value}), so texture alpha defaults to 1`);
          continue;
        }
        const hint = m.name === undefined ? 'name the material and set options.albedo for it' : `set options.albedo[${JSON.stringify(m.name)}]`;
        warn(`GI content: ${label(i)}: its ${slot} texture ${index} cannot be read (${value}), so it counts as 0.5 × its factor; ${hint} to give its colour`);
      }
      materialTextures.set(i, t);
    }
    return t;
  };

  const tris = new Triangles();
  /** Triangles a repeated dynamic name adds to the result without new rows in `tris`. */
  let extra = 0;
  /** Stops as soon as the kept triangles and `adding` more pass the producer's bound, before anything larger is made. */
  const bound = (adding: number): void => {
    if (budgetTriangles < MAX_INDICES / 3 && tris.count + extra + adding > budgetTriangles) {
      throw new RangeError('GI content exceeds maxTriangles at the requested cluster error');
    }
    if (tris.count + extra + adding > MAX_INDICES / 3) fail("GI content: the scene keeps more than 262,144 triangles, the producer's bound; pass content with fewer statics");
  };
  const corner = new Float64Array(6), samples = new Float64Array(16);
  /** Colours the triangles first … count − 1 of `tris` from material textures, vertex colours and tint. */
  const shade = (d: Decoded, first: number, local: Int32Array, tint: ArrayLike<number> | undefined): void => {
    for (let t = first; t < tris.count; t++) {
      const i = tris.material[t], m = materials[i], tex = materialTextures.get(i)!, o = t * 7;
      const s = local[t - first], a = d.indices[s * 3], b = d.indices[s * 3 + 1], c = d.indices[s * 3 + 2];
      let r = 1, g = 1, bl = 1, alpha = 1;
      if (d.colors !== null) {
        const col = d.colors;
        r = (col[a * 4] + col[b * 4] + col[c * 4]) / 3; g = (col[a * 4 + 1] + col[b * 4 + 1] + col[c * 4 + 1]) / 3;
        bl = (col[a * 4 + 2] + col[b * 4 + 2] + col[c * 4 + 2]) / 3; alpha = (col[a * 4 + 3] + col[b * 4 + 3] + col[c * 4 + 3]) / 3;
      }
      if (tint !== undefined) { r *= tint[0]; g *= tint[1]; bl *= tint[2]; alpha *= tint[3] ?? 1; }
      const modeU = addressMode(m.sampler?.addressModeU, m.wrap), modeV = addressMode(m.sampler?.addressModeV, m.wrap);
      const uvOf = (secondary: boolean, placement: ArrayLike<number> | undefined): void => {
        const src = secondary && d.uv2 !== null ? d.uv2 : d.uv, so = !secondary || d.uv2 === null ? m.uvScaleOffset : undefined;
        for (let k = 0; k < 3; k++) {
          const v = k === 0 ? a : k === 1 ? b : c;
          corner[k * 2] = src[v * 2]; corner[k * 2 + 1] = src[v * 2 + 1];
          if (so !== undefined) { corner[k * 2] = corner[k * 2] * so[0] + so[2]; corner[k * 2 + 1] = corner[k * 2 + 1] * so[1] + so[3]; }
          if (placement !== undefined) affine(corner, k * 2, placement);
        }
      };
      const own = given.get(i);
      // An albedo override replaces RGB only. An unreadable texture still leaves the other alpha factors.
      alpha *= m.alpha ?? 1;
      const cutoff = m.alphaCutoff ?? 0.5;
      let coverage = alpha >= cutoff ? 1 : 0;
      let tr = 1, tg = 1, tb = 1;
      if (typeof tex.base === 'string') { tr = tg = tb = 0.5; } else if (tex.base !== null) {
        uvOf(false, m.animatedUv?.includes('color') ? m.colorUv : undefined);
        sampleTriangle(tex.base, corner, modeU, modeV, samples);
        tr = tg = tb = 0; coverage = 0;
        for (let k = 0; k < 4; k++) {
          tr += samples[k * 4] / 4; tg += samples[k * 4 + 1] / 4; tb += samples[k * 4 + 2] / 4;
          if (samples[k * 4 + 3] * alpha >= cutoff) coverage += 0.25;
        }
      }
      if (own !== undefined) {
        r *= own[0]; g *= own[1]; bl *= own[2];
      } else {
        const f = tex.color;
        if (f !== undefined) { r *= f[0]; g *= f[1]; bl *= f[2]; }
        r *= tr; g *= tg; bl *= tb;
        let metallic = m.metallic ?? 0;
        if (tex.orm !== null && typeof tex.orm !== 'string' && metallic > 0) {
          uvOf(m.secondaryUv?.includes('orm') === true, m.ormUv);
          sampleTriangle(tex.orm, corner, modeU, modeV, samples);
          metallic *= (samples[2] + samples[6] + samples[10] + samples[14]) / 4;
        }
        r *= 1 - metallic; g *= 1 - metallic; bl *= 1 - metallic;
      }
      const albedo = clampColor(r, g, bl);
      tris.values[o] = albedo[0]; tris.values[o + 1] = albedo[1]; tris.values[o + 2] = albedo[2];
      const e = tex.emission;
      let er = 0, eg = 0, eb = 0;
      if (e !== undefined && Math.max(e[0], e[1], e[2]) > 0) {
        er = e[0]; eg = e[1]; eb = e[2];
        if (typeof tex.emissive === 'string') { er *= 0.5; eg *= 0.5; eb *= 0.5; } else if (tex.emissive !== null) {
          uvOf(m.secondaryUv?.includes('emissive') === true, m.emissiveUv);
          sampleTriangle(tex.emissive, corner, modeU, modeV, samples);
          er *= (samples[0] + samples[4] + samples[8] + samples[12]) / 4;
          eg *= (samples[1] + samples[5] + samples[9] + samples[13]) / 4;
          eb *= (samples[2] + samples[6] + samples[10] + samples[14]) / 4;
        }
        if (Math.max(er, eg, eb) < EMISSION_FLOOR * Math.max(e[0], e[1], e[2])) er = eg = eb = 0;
      }
      tris.values[o + 3] = er; tris.values[o + 4] = eg; tris.values[o + 5] = eb;
      tris.values[o + 6] = m.alphaMode === 'mask' ? coverage : 1;
    }
  };

  /** Adds the kept triangles of a placed mesh, its vertices numbered from `base` in `world`. */
  const collect = (d: Decoded, mirror: boolean, materialOf: (s: number) => number, base: number): Int32Array => {
    const local: number[] = [];
    const v = d.positions, n = d.indices.length / 3;
    for (let s = 0; s < n; s++) {
      const material = materialOf(d.submesh[s]);
      if (!included(material)) continue;
      let a = d.indices[s * 3], b = d.indices[s * 3 + 1], c = d.indices[s * 3 + 2];
      if (mirror) { const swap = b; b = c; c = swap; d.indices[s * 3 + 1] = b; d.indices[s * 3 + 2] = c; }
      if (!hasArea(v, a * 3, b * 3, c * 3)) continue;
      const ux = v[b * 3] - v[a * 3], uy = v[b * 3 + 1] - v[a * 3 + 1], uz = v[b * 3 + 2] - v[a * 3 + 2];
      const wx = v[c * 3] - v[a * 3], wy = v[c * 3 + 1] - v[a * 3 + 1], wz = v[c * 3 + 2] - v[a * 3 + 2];
      const area = 0.5 * Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx);
      bound(1);
      tris.push(base + a, base + b, base + c, material, area);
      local.push(s);
    }
    return Int32Array.from(local);
  };

  // Read every texture a kept material samples before any triangle is coloured.
  const used = new Set<number>();
  for (const s of statics) {
    const m = meshes[s.mesh];
    if (m === undefined) fail(`GI content: a static places mesh ${s.mesh}, which the content does not have`);
    m.submeshes.forEach((sub, k) => used.add(s.materials?.[k] ?? sub.material));
  }
  for (const index of dynamic) for (const sub of meshes[index].submeshes) used.add(sub.material);
  for (const i of [...used].sort((p, q) => p - q)) if (included(i)) await texturesOf(i);

  // Statics, placed into one world vertex array.
  const placed: Float64Array[] = [];
  let vertexBase = 0;
  for (const s of statics) {
    const m = meshes[s.mesh];
    const d = decodeMesh(m, s.mesh, s.morphWeights);
    const mirror = place(d.positions, s);
    const materialOf = (sub: number) => s.materials?.[sub] ?? m.submeshes[sub].material;
    const first = tris.count, local = collect(d, mirror, materialOf, vertexBase);
    shade(d, first, local, s.tint);
    placed.push(d.positions);
    vertexBase += m.vertexCount;
  }
  const world = new Float64Array(vertexBase * 3);
  for (let i = 0, o = 0; i < placed.length; o += placed[i].length, i++) world.set(placed[i], o);
  const staticCount = tris.count;

  // Statics share one coverage decision. Each moving mesh has its own area in local space.
  const emptyMasks = (first: number, end: number): Set<number> => {
    const coverArea = new Map<number, [number, number]>();
    for (let t = first; t < end; t++) {
      const i = tris.material[t];
      if (materials[i].alphaMode !== 'mask') continue;
      const entry = coverArea.get(i) ?? [0, 0];
      entry[0] += tris.area[t] * tris.values[t * 7 + 6]; entry[1] += tris.area[t];
      coverArea.set(i, entry);
    }
    const skipped = new Set<number>();
    for (const [i, [covered, total]] of coverArea) if (covered < MASK_COVERAGE * total) skipped.add(i);
    return skipped;
  };
  const empty = emptyMasks(0, staticCount);

  // One group per material; split or merge to the entries left after the dynamic ones.
  const budget = MAX_MESHES - dynamic.length;
  // A material's triangles that emit form its emitter group; its other triangles group as any material's do.
  const byMaterial = new Map<number, number[]>();
  for (let t = 0; t < staticCount; t++) {
    const i = tris.material[t], o = t * 7;
    if (empty.has(i)) continue;
    const key = tris.values[o + 3] > 0 || tris.values[o + 4] > 0 || tris.values[o + 5] > 0 ? -1 - i : i;
    let list = byMaterial.get(key);
    if (list === undefined) byMaterial.set(key, list = []);
    list.push(t);
  }
  let groups: Group[] = [...byMaterial].sort((p, q) => (p[0] < 0 ? -1 - p[0] : p[0]) - (q[0] < 0 ? -1 - q[0] : q[0]) || q[0] - p[0]).map(([key, list]) => {
    const i = key < 0 ? -1 - key : key;
    return groupOf(list, tris, new Set([i]), materials[i].doubleSided === true, key < 0 ? i : -1);
  });
  while (groups.length > budget) {
    let best = -1, other = -1, cost = Infinity;
    for (let p = 0; p < groups.length; p++) {
      if (groups[p].emitter >= 0) continue;
      for (let q = p + 1; q < groups.length; q++) {
        if (groups[q].emitter >= 0 || groups[q].doubleSided !== groups[p].doubleSided) continue;
        const c = mergeCost(groups[p], groups[q]);
        if (c < cost) { cost = c; best = p; other = q; }
      }
    }
    if (best < 0) fail(`GI content: the scene needs ${groups.length} entries for its emitting materials and sidedness, and ${dynamic.length} for options.dynamic; the producer takes 64`);
    groups[best] = merge(groups[best], groups[other]);
    groups.splice(other, 1);
  }
  while (groups.length < budget) {
    let best = -1, worst = 0;
    for (let g = 0; g < groups.length; g++) {
      const s = spread(groups[g]);
      if (groups[g].emitter < 0 && groups[g].triangles.length > 1 && s > SPLIT_VARIANCE * groups[g].area && s > worst) { worst = s; best = g; }
    }
    if (best < 0) break;
    const halves = split(groups[best], tris);
    if (halves === null) break;
    groups.splice(best, 1, halves[0], halves[1]);
  }

  // Entries: each group's triangles with their vertices numbered anew.
  const stamp = new Int32Array(Math.max(vertexBase, 1)).fill(-1), renumber = new Uint32Array(Math.max(vertexBase, 1));
  const entries: DiffuseGiContentMesh[] = [];
  groups.forEach((g, e) => {
    const indices = new Uint32Array(g.triangles.length * 3), positions: number[] = [];
    let k = 0;
    for (const t of g.triangles) for (let c = 0; c < 3; c++) {
      const v = tris.vertex[t * 3 + c];
      if (stamp[v] !== e) {
        stamp[v] = e; renumber[v] = positions.length / 3;
        positions.push(world[v * 3], world[v * 3 + 1], world[v * 3 + 2]);
      }
      indices[k++] = renumber[v];
    }
    entries.push({
      positions: Float64Array.from(positions), indices,
      albedo: clampColor(g.sum[0] / g.area, g.sum[1] / g.area, g.sum[2] / g.area),
      emission: [g.sum[4] / g.area, g.sum[5] / g.area, g.sum[6] / g.area],
      doubleSided: g.doubleSided, materials: [...g.materials].sort((p, q) => p - q), mesh: -1,
    });
  });

  // Dynamic entries, each in its mesh's own space.
  const made = new Map<number, DiffuseGiContentMesh>();
  for (const index of dynamic) {
    let entry = made.get(index);
    if (entry === undefined) {
      const m = meshes[index], d = decodeMesh(m, index, undefined), materialOf = (sub: number) => m.submeshes[sub].material;
      const first = tris.count, local = collect(d, false, materialOf, 0);
      shade(d, first, local, undefined);
      const skipped = emptyMasks(first, tris.count);
      let area = 0, twoSided = 0, written = 0;
      const sum = new Float64Array(6), held = new Set<number>();
      const indices = new Uint32Array((tris.count - first) * 3);
      for (let t = first; t < tris.count; t++) {
        if (skipped.has(tris.material[t])) continue;
        const a = tris.area[t], o = t * 7;
        area += a;
        for (let ch = 0; ch < 6; ch++) sum[ch] += a * tris.values[o + ch];
        if (materials[tris.material[t]].doubleSided === true) twoSided += a;
        held.add(tris.material[t]);
        indices.set(tris.vertex.subarray(t * 3, t * 3 + 3), written);
        written += 3;
      }
      if (!(area > 0)) fail(`GI content: dynamic mesh ${JSON.stringify(m.name)} has no opaque triangle with area`);
      entry = {
        positions: d.positions, indices: written === indices.length ? indices : indices.slice(0, written),
        albedo: clampColor(sum[0] / area, sum[1] / area, sum[2] / area), emission: [sum[3] / area, sum[4] / area, sum[5] / area],
        // One flag for the whole entry: the sidedness of most of its area.
        doubleSided: twoSided * 2 > area, materials: [...held].sort((p, q) => p - q), mesh: index,
      };
      made.set(index, entry);
    } else {
      extra += entry.indices.length / 3;
      bound(0);
    }
    entries.push(entry);
  }
  return entries;
}
