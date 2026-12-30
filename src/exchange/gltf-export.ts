// Static glTF 2.0 export: engine descriptions (MeshDesc, MaterialDesc, TextureDesc) and a list of nodes in, a .glb or
// a .gltf with its buffer and images out. Load-time and tool-time code, without a renderer: it allocates freely.
// Vertex data is decoded from the engine's quantised layout back to float32 (docs/reference/api/exchange.md gives the
// error that leaves). What glTF cannot hold is never dropped silently: it is listed in `losses`, each element once.
//
// References: glTF 2.0 specification (Khronos) and its extensions KHR_lights_punctual, KHR_node_visibility,
// KHR_texture_transform, KHR_materials_unlit/emissive_strength/ior/specular/transmission/volume/dispersion/clearcoat,
// KHR_materials_sheen/anisotropy/iridescence, KHR_materials_diffuse_roughness (a draft), EXT_texture_webp and
// EXT_texture_avif.

import { fail } from '../core/assert.ts';
import { attributeElementBytes, readAttributeValue, type VertexAttributeFormat } from '../core/attribute-format.ts';
import { hexToLinear } from '../core/math/color.ts';
import * as quat from '../core/math/quat.ts';
import * as uvAffine from '../core/math/uv-affine.ts';
import { buildMesh } from '../asset/mesh-builder.ts';
import {
  VERTEX_OFFSET_COLOR, VERTEX_OFFSET_NORMAL_TANGENT, VERTEX_OFFSET_POSITION, VERTEX_OFFSET_UV, decodeBitangentSign,
  dequantizeUnorm16, octDecodeSnorm16, vertexStrideOf,
} from '../asset/pack-format.ts';
import { deflateRaw } from '../pack/deflate.ts';
import { encodeRgbaPng } from '../pack/png-write.ts';
import { Losses, type ExchangeLoss } from './common.ts';
import { hasLightmapUvs } from './mesh-data.ts';
import { DEFAULT_MATERIALS, resolveMaterial, type ResolvedMaterial } from '../render/content-defaults.ts';
import { indexByName } from '../scene/instance-transform.ts';
import { resolveContent } from '../scene/named.ts';
import type {
  LightKind, MaterialDesc, MaterialSampler, MeshDesc, NamedContent, NamedStatic, SecondaryUvSlot, TextureDesc,
} from '../scene-contract/content-types.ts';

/** A node's or a placement's identity: unique within one export. */
export type GltfNodeId = string | number;

/** One node of the exported scene. Its transform is local to its parent. */
export interface GltfNode {
  readonly id: GltfNodeId;
  readonly name?: string;
  /** The id of the parent node; absent or null for a root. */
  readonly parent?: GltfNodeId | null;
  /** Default [0, 0, 0]. */
  readonly position?: ArrayLike<number>;
  /** Quaternion [x, y, z, w], normalised here. Default [0, 0, 0, 1]. */
  readonly rotation?: ArrayLike<number>;
  /** One number or three, default 1. A negative axis mirrors. */
  readonly scale?: number | ArrayLike<number>;
  /** False hides the node and everything below it (KHR_node_visibility). Default true. */
  readonly visible?: boolean;
  /** Index into `meshes`. */
  readonly mesh?: number;
  /** Material indices per submesh, in place of the mesh's own. */
  readonly materials?: readonly number[];
  /** Linear RGBA that multiplies the base colour and alpha of the mesh's materials, as StaticInstanceDesc.tint. */
  readonly tint?: ArrayLike<number>;
  /** Index into `cameras`. The camera looks along the node's −Z with +Y up. */
  readonly camera?: number;
  /** Index into `lights`. A spot or directional light shines along the node's −Z. */
  readonly light?: number;
  /** Names of finishes of this node that are not the active one. glTF export keeps the active one and reports these. */
  readonly alternatives?: readonly string[];
}

/** A camera's lens. Its pose is the node's: CameraOptions and Camera are accepted and their poses ignored here. */
export interface GltfCameraDesc {
  readonly name?: string;
  /** Default 'perspective'. */
  readonly projection?: 'perspective' | 'orthographic';
  /** Vertical field of view in radians (perspective; default 50°). */
  readonly fovY?: number;
  /** Default 0.05. */
  readonly near?: number;
  /** Orthographic view height in world units (default 10). */
  readonly height?: number;
  /** Orthographic far plane (default 1000). Ignored for perspective, whose far plane the engine does not have. */
  readonly far?: number;
  /** Orthographic width ÷ height (default 1; a live Camera gives its own). */
  readonly aspect?: number;
  /** Perspective far plane from an imported camera. Absent: infinite. */
  readonly zfar?: number;
  /** Perspective aspect ratio from an imported camera. Absent: the viewer's. */
  readonly aspectRatio?: number;
  readonly safeArea?: unknown;
  readonly mask?: unknown;
}

/** A light without its pose, which is the node's. A LightDesc is accepted. */
export interface GltfLightDesc {
  readonly kind: LightKind;
  readonly name?: string;
  readonly color?: ArrayLike<number>;
  /** Candela for point and spot lights, lux for directional ones; written as given. Default 1. */
  readonly intensity?: number;
  /** Absent or infinite: the light has no range. */
  readonly range?: number;
  readonly innerAngle?: number;
  readonly outerAngle?: number;
  readonly visible?: boolean;
  readonly castShadows?: boolean;
  /** The size of the lamp (LightDesc.radius). Not written; reported in the losses. */
  readonly radius?: number;
  readonly channels?: number;
  readonly layer?: number;
}

/** What exportGltf takes: plain data. gltfInputFromContent makes it from createScene content. */
export interface GltfExportInput {
  readonly nodes: readonly GltfNode[];
  readonly meshes?: readonly MeshDesc[];
  readonly materials?: readonly MaterialDesc[];
  readonly textures?: readonly TextureDesc[];
  readonly cameras?: readonly GltfCameraDesc[];
  readonly lights?: readonly GltfLightDesc[];
  /** Losses found before the export; they come first in the result. */
  readonly losses?: readonly ExchangeLoss[];
}

/** How exportGltf writes the files. */
export interface GltfExportOptions {
  /**
   * 'glb': one self-contained file. 'gltf': JSON with a .bin buffer and separate images.
   * @default 'glb'
   */
  readonly format?: 'glb' | 'gltf';
  /**
   * The files' base name, without a path or extension.
   * @default 'scene'
   */
  readonly name?: string;
}

/** One file of an export: its name without a path, its MIME type and its bytes. */
export interface ExportFile {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

/** What exportGltf returns. */
export interface GltfExport {
  /** The .glb or .gltf first, then what a .gltf refers to by relative URI. */
  readonly files: readonly ExportFile[];
  readonly losses: ExchangeLoss[];
}

type Json = Record<string, unknown>;

const FLOAT = 5126, UNSIGNED_BYTE = 5121, UNSIGNED_SHORT = 5123, UNSIGNED_INT = 5125;
const ARRAY_BUFFER = 34962, ELEMENT_ARRAY_BUFFER = 34963;
const WRAP = { 'clamp-to-edge': 33071, 'mirror-repeat': 33648, repeat: 10497 } as const;
const EXTENSION_OF: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/avif': 'avif' };
/** The smallest difference the engine keeps between a spot's inner and outer angle (render/lights.ts). */
const SPOT_GAP = 1e-3;

const align4 = (n: number): number => (n + 3) & ~3;

/** The binary buffer under construction: every view starts on a 4-byte boundary. */
class Bin {
  private readonly parts: Uint8Array[] = [];
  length = 0;
  readonly views: Json[] = [];
  readonly accessors: Json[] = [];

  view(bytes: Uint8Array, target?: number): number {
    const at = align4(this.length);
    if (at > this.length) this.parts.push(new Uint8Array(at - this.length));
    this.parts.push(bytes);
    this.length = at + bytes.length;
    return this.views.push({ buffer: 0, byteOffset: at, byteLength: bytes.length, ...(target ? { target } : {}) }) - 1;
  }

  accessor(data: Float32Array | Uint8Array | Uint16Array | Uint32Array, type: string, count: number, target: number, more: Json = {}): number {
    const componentType = data instanceof Float32Array ? FLOAT : data instanceof Uint8Array ? UNSIGNED_BYTE
      : data instanceof Uint16Array ? UNSIGNED_SHORT : UNSIGNED_INT;
    const bufferView = this.view(littleEndian(data), target);
    return this.accessors.push({ bufferView, componentType, count, type, ...more }) - 1;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(align4(this.length));
    let at = 0;
    for (const part of this.parts) { out.set(part, at); at += part.length; }
    return out;
  }
}

function littleEndian(data: Float32Array | Uint8Array | Uint16Array | Uint32Array): Uint8Array {
  if (data instanceof Uint8Array) return data;
  const size = data.BYTES_PER_ELEMENT;
  const out = new Uint8Array(data.length * size);
  const view = new DataView(out.buffer);
  for (let i = 0; i < data.length; i++) {
    if (data instanceof Float32Array) view.setFloat32(i * 4, data[i], true);
    else if (size === 2) view.setUint16(i * 2, data[i], true);
    else view.setUint32(i * 4, data[i], true);
  }
  return out;
}

interface Context {
  readonly input: GltfExportInput;
  readonly bin: Bin;
  readonly losses: Losses;
  readonly used: Set<string>;
  readonly required: Set<string>;
  readonly images: { bytes: Uint8Array; mimeType: string }[];
  readonly imageOf: Map<string, number>;
  readonly textures: Json[];
  readonly textureOf: Map<string, number>;
  readonly samplers: Json[];
  readonly samplerOfKey: Map<string, number>;
  readonly materials: Json[];
  readonly materialOf: Map<string, number>;
  readonly resolved: Map<number, ResolvedMaterial>;
}

/** Vertex indices of a mesh's submeshes, baseVertex applied, and its attributes decoded once. */
interface DecodedMesh {
  readonly indices: Uint32Array[];
  position: number;
  normal: number;
  /** The accessor of the tangents, written when first asked for; null where the mesh has none. */
  tangent(): number | null;
  uv0: number;
  uv1: number | null;
  color: number | null;
  readonly custom: [string, number][];
}

const nameOfNode = (n: GltfNode): string => n.name ?? String(n.id);

/** `out` components of `value` as finite numbers; `fallback` when absent. */
function numbers(what: string, value: ArrayLike<number> | undefined, fallback: readonly number[]): number[] {
  if (value === undefined) return [...fallback];
  if (!value || value.length < fallback.length) fail(`exportGltf: ${what} needs ${fallback.length} numbers`);
  const out: number[] = [];
  for (let i = 0; i < fallback.length; i++) {
    if (!Number.isFinite(value[i])) fail(`exportGltf: ${what}[${i}] is not a finite number`);
    out.push(value[i]);
  }
  return out;
}

/** Orders the nodes and checks every reference, so nothing is written for a scene that cannot be. */
function checkNodes(input: GltfExportInput): { parents: number[] } {
  const byId = new Map<GltfNodeId, number>();
  input.nodes.forEach((n, i) => {
    if (byId.has(n.id)) fail(`exportGltf: node id '${n.id}' is used twice`);
    byId.set(n.id, i);
  });
  const parents = input.nodes.map((n) => {
    if (n.parent === undefined || n.parent === null) return -1;
    const p = byId.get(n.parent);
    if (p === undefined) fail(`exportGltf: node '${n.id}' has parent '${n.parent}', which no node has`);
    return p;
  });
  const state = new Uint8Array(parents.length);
  for (let i = 0; i < parents.length; i++) {
    const path: number[] = [];
    let at = i;
    while (at >= 0 && state[at] === 0) { state[at] = 1; path.push(at); at = parents[at]; }
    if (at >= 0 && state[at] === 1) fail(`exportGltf: node '${input.nodes[at].id}' is in a parent cycle`);
    for (const p of path) state[p] = 2;
  }
  const exists = (n: GltfNode, what: string, index: number | undefined, list: readonly unknown[] | undefined): void => {
    if (index !== undefined && (!Number.isInteger(index) || !list?.[index])) fail(`exportGltf: node '${n.id}' refers to missing ${what} ${index}`);
  };
  const materials = input.materials ?? DEFAULT_MATERIALS;
  for (const n of input.nodes) {
    exists(n, 'mesh', n.mesh, input.meshes);
    exists(n, 'camera', n.camera, input.cameras);
    exists(n, 'light', n.light, input.lights);
    if (n.mesh === undefined) continue;
    const mesh = input.meshes![n.mesh];
    mesh.submeshes.forEach((s, k) => {
      const material = n.materials?.[k] ?? s.material;
      if (!Number.isInteger(material) || !materials[material]) {
        fail(`exportGltf: node '${n.id}', mesh '${mesh.name}' refers to missing material ${material}`);
      }
    });
  }
  return { parents };
}

// ---------------------------------------------------------------------------
// Geometry

function decodeMesh(ctx: Context, mesh: MeshDesc): DecodedMesh {
  const where = `exportGltf: mesh '${mesh.name}'`;
  const count = mesh.vertexCount, stride = vertexStrideOf(mesh.layout);
  if (mesh.vertices.length < count * stride) fail(`${where} has ${mesh.vertices.length} vertex bytes, not ${count} × ${stride}`);
  const wide = mesh.indexFormat === 'uint32';
  const indexView = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength);
  const indexCount = mesh.indices.byteLength / (wide ? 4 : 2);
  const indices = mesh.submeshes.map((s, k) => {
    if (!(s.firstIndex >= 0 && s.indexCount >= 0 && s.indexCount % 3 === 0 && s.firstIndex + s.indexCount <= indexCount)) {
      fail(`${where}: submesh ${k} is not a range of whole triangles inside its ${indexCount} indices`);
    }
    const out = new Uint32Array(s.indexCount);
    for (let i = 0; i < s.indexCount; i++) {
      const at = s.firstIndex + i;
      const v = (wide ? indexView.getUint32(at * 4, true) : indexView.getUint16(at * 2, true)) + (s.baseVertex ?? 0);
      if (!(v >= 0 && v < count)) fail(`${where}: index ${at} is vertex ${v}, past the ${count} vertices`);
      out[i] = v;
    }
    return out;
  });

  const data = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength);
  const position = new Float32Array(count * 3), normal = new Float32Array(count * 3), uv0 = new Float32Array(count * 2);
  const tangent = new Float32Array(count * 4);
  const color = mesh.vertexColors ? new Uint8Array(count * 4) : null;
  const lo = numbers(`mesh '${mesh.name}' aabbMin`, mesh.aabbMin, [0, 0, 0]), hi = numbers(`mesh '${mesh.name}' aabbMax`, mesh.aabbMax, [0, 0, 0]);
  const uvLo = numbers(`mesh '${mesh.name}' uvMin`, mesh.uvMin, [0, 0]), uvHi = numbers(`mesh '${mesh.name}' uvMax`, mesh.uvMax, [0, 0]);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const dec = [0, 0, 0];
  let tangents = false;
  const unit = (out: Float32Array, at: number, u: number, v: number): void => {
    octDecodeSnorm16(u, v, dec);
    const l = Math.hypot(dec[0], dec[1], dec[2]);
    for (let c = 0; c < 3; c++) out[at + c] = dec[c] / l;
  };
  for (let v = 0; v < count; v++) {
    const o = v * stride;
    for (let c = 0; c < 3; c++) {
      position[v * 3 + c] = dequantizeUnorm16(data.getUint16(o + VERTEX_OFFSET_POSITION + c * 2, true), lo[c], hi[c] - lo[c]);
      min[c] = Math.min(min[c], position[v * 3 + c]);
      max[c] = Math.max(max[c], position[v * 3 + c]);
    }
    const n = o + VERTEX_OFFSET_NORMAL_TANGENT;
    unit(normal, v * 3, data.getInt16(n, true), data.getInt16(n + 2, true));
    const tu = data.getInt16(n + 4, true), tv = data.getInt16(n + 6, true);
    // A mesh without tangents stores zero words for every vertex. One vertex's (0, 0) is a direction, +Z.
    if (tu !== 0 || tv !== 0) tangents = true;
    unit(tangent, v * 4, tu, tv);
    tangent[v * 4 + 3] = decodeBitangentSign(data.getUint16(o + VERTEX_OFFSET_POSITION + 6, true));
    for (let c = 0; c < 2; c++) uv0[v * 2 + c] = dequantizeUnorm16(data.getUint16(o + VERTEX_OFFSET_UV + c * 2, true), uvLo[c], uvHi[c] - uvLo[c]);
    if (color) color.set(mesh.vertices.subarray(o + VERTEX_OFFSET_COLOR, o + VERTEX_OFFSET_COLOR + 4), v * 4);
  }

  const floats = (what: string, bytes: Uint8Array, size: number, format?: VertexAttributeFormat): Float32Array => {
    const stride = attributeElementBytes(size, format);
    if (bytes.length < count * stride) fail(`${where}: ${what} has ${bytes.length} bytes, not ${count * stride}`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = new Float32Array(count * size);
    for (let v = 0; v < count; v++) {
      for (let c = 0; c < size; c++) out[v * size + c] = readAttributeValue(view, v * stride, format, c);
    }
    return out;
  };
  const bin = ctx.bin;
  let tangentAccessor: number | null = null;
  return {
    indices,
    position: bin.accessor(position, 'VEC3', count, ARRAY_BUFFER, { min, max }),
    normal: bin.accessor(normal, 'VEC3', count, ARRAY_BUFFER),
    tangent: () => tangents ? tangentAccessor ??= bin.accessor(tangent, 'VEC4', count, ARRAY_BUFFER) : null,
    uv0: bin.accessor(uv0, 'VEC2', count, ARRAY_BUFFER),
    uv1: mesh.secondaryUv ? bin.accessor(floats('secondaryUv', mesh.secondaryUv, 2), 'VEC2', count, ARRAY_BUFFER) : null,
    color: color ? bin.accessor(color, 'VEC4', count, ARRAY_BUFFER, { normalized: true }) : null,
    custom: (mesh.attributes ?? []).map((a) => [
      `_${a.name}`, bin.accessor(floats(a.name, a.data, a.size, a.format), a.size === 1 ? 'SCALAR' : `VEC${a.size}`, count, ARRAY_BUFFER),
    ]),
  };
}

function primitivesOf(ctx: Context, mesh: MeshDesc, decoded: DecodedMesh, materials: readonly number[], tint: readonly number[] | null): Json[] {
  const out: Json[] = [];
  decoded.indices.forEach((indices, k) => {
    if (indices.length === 0) return;
    const desc = materialDesc(ctx, materials[k]);
    if (mesh.secondaryUv === undefined && (desc.secondaryUv?.length ?? 0) > 0) {
      fail(`exportGltf: material '${desc.name}' samples secondary UVs, which mesh '${mesh.name}' does not have`);
    }
    let top = 0;
    for (const v of indices) if (v > top) top = v;
    // The largest value of an index type restarts primitives and is not a vertex.
    const data = top < 0xffff ? Uint16Array.from(indices) : indices;
    const attributes: Json = { POSITION: decoded.position, NORMAL: decoded.normal, TEXCOORD_0: decoded.uv0 };
    const normalMapped = desc.unlit !== true && (desc.normalTexture !== undefined || desc.clearcoat?.normalTexture !== undefined);
    // Anisotropy turns the highlight from the tangent, so its direction needs the mesh's own.
    const anisotropic = desc.unlit !== true && (desc.anisotropy?.strength ?? 0) > 0;
    const tangent = normalMapped || anisotropic ? decoded.tangent() : null;
    if (anisotropic && tangent === null) ctx.losses.once(`mesh '${mesh.name}'.tangents`, 'the mesh has no tangents for its anisotropic material');
    if (tangent !== null) attributes.TANGENT = tangent;
    if (decoded.uv1 !== null) attributes.TEXCOORD_1 = decoded.uv1;
    if (decoded.color !== null) attributes.COLOR_0 = decoded.color;
    for (const [name, accessor] of decoded.custom) attributes[name] = accessor;
    out.push({
      attributes,
      indices: ctx.bin.accessor(data, 'SCALAR', indices.length, ELEMENT_ARRAY_BUFFER),
      material: material(ctx, materials[k], tint),
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Textures

function sniff(bytes: Uint8Array): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const riff = (at: number, tag: string): boolean => [...tag].every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (riff(4, 'ftyp') && (riff(8, 'avif') || riff(8, 'avis'))) return 'image/avif';
  return riff(0, 'RIFF') && riff(8, 'WEBP') ? 'image/webp' : null;
}

/** The image of texture `index` as glTF can hold it, or null with the reason in the losses. */
function image(ctx: Context, index: number, texture: TextureDesc, name: string, normal: boolean): number | null {
  // A pixel normal map keeps R and G only in the engine; its B is rebuilt for readers that take it from the image.
  const pixels = texture.image !== undefined && 'data' in texture.image ? texture.image : null;
  const key = `${index}${pixels && normal ? 'n' : ''}`;
  const known = ctx.imageOf.get(key);
  if (known !== undefined) return known;
  let bytes: Uint8Array, mimeType: string;
  if (texture.bytes !== undefined) {
    const found = sniff(texture.bytes);
    if (found === null) { ctx.losses.once(`texture '${name}'.mime`, `an image of type ${texture.mime} is not written`); return null; }
    bytes = texture.bytes;
    mimeType = found;
  } else if (pixels) {
    const { width, height } = pixels;
    if (!(width > 0 && height > 0) || pixels.data.length !== width * height * 4) {
      fail(`exportGltf: texture '${name}' has ${pixels.data.length} bytes for ${width}×${height} RGBA pixels`);
    }
    let rgba = new Uint8Array(pixels.data.buffer, pixels.data.byteOffset, pixels.data.byteLength);
    if (normal) {
      rgba = rgba.slice();
      for (let i = 0; i < rgba.length; i += 4) {
        const x = (rgba[i] / 255) * 2 - 1, y = (rgba[i + 1] / 255) * 2 - 1;
        rgba[i + 2] = Math.round((Math.sqrt(Math.max(0, 1 - x * x - y * y)) + 1) * 127.5);
      }
    }
    bytes = encodeRgbaPng(width, height, rgba, deflateRaw);
    mimeType = 'image/png';
  } else {
    if (texture.compressed !== undefined) ctx.losses.once(`texture '${name}'.compressed`, 'a block-compressed texture without a source image is not written');
    else if (texture.target !== undefined) ctx.losses.once(`texture '${name}'.target`, 'a view target texture is not written');
    else ctx.losses.once(`texture '${name}'.image`, 'an image without readable pixels is not written (give bytes or RGBA pixels)');
    return null;
  }
  const at = ctx.images.push({ bytes, mimeType }) - 1;
  ctx.imageOf.set(key, at);
  return at;
}

function sampler(ctx: Context, desc: MaterialDesc, mipmaps: boolean): number {
  const s: MaterialSampler = desc.sampler ?? {};
  const wrap = desc.wrap === 'clamp' ? 'clamp-to-edge' : 'repeat';
  const linear = s.minFilter !== 'nearest';
  const mip = mipmaps ? s.mipmapFilter ?? 'linear' : 'none';
  const out = {
    wrapS: WRAP[s.addressModeU ?? wrap],
    wrapT: WRAP[s.addressModeV ?? wrap],
    magFilter: s.magFilter === 'nearest' ? 9728 : 9729,
    minFilter: (mip === 'none' ? 9728 : mip === 'nearest' ? 9984 : 9986) + (linear ? 1 : 0),
  };
  const key = JSON.stringify(out);
  let at = ctx.samplerOfKey.get(key);
  if (at === undefined) ctx.samplerOfKey.set(key, at = ctx.samplers.push(out) - 1);
  return at;
}

/** KHR_texture_transform of a placement [a, b, c, d, tx, ty]; null for the identity or one with shear. */
function textureTransform(ctx: Context, m: uvAffine.UvAffineLike, material: string): Json | null {
  if (uvAffine.isIdentity(m, 1e-7)) return null;
  const [a, b, c, d, tx, ty] = Array.from(m);
  let sx = a, sy = d, rotation = 0;
  if (b !== 0 || c !== 0) {
    // The extension's matrix is [sx·cos, sy·sin, −sx·sin, sy·cos] (asset/texture-transform.ts affineOfTransform).
    sx = Math.hypot(a, c);
    rotation = sx > 0 ? Math.atan2(-c, a) : Math.atan2(b, d);
    const sin = Math.sin(rotation), cos = Math.cos(rotation);
    sy = b * sin + d * cos;
    const tolerance = 1e-5 * Math.max(1, Math.abs(sx), Math.abs(sy));
    if (Math.abs(b - sy * sin) > tolerance || Math.abs(d - sy * cos) > tolerance) {
      ctx.losses.once(`material '${material}'.textureTransform`, 'a texture transform with shear is not written');
      return null;
    }
  }
  return { offset: [tx, ty], rotation, scale: [sx, sy] };
}

/** 'lobe' is a linear lobe map; the two sheen slots are sRGB colour and, in alpha, linear roughness. */
type Slot = 'color' | SecondaryUvSlot | 'clearcoat' | 'sheenColor' | 'sheenRoughness' | 'lobe';

/** A textureInfo for one slot of a material, or undefined when the slot has no texture the file can hold. */
function textureInfo(ctx: Context, desc: ResolvedMaterial, index: number | undefined, slot: Slot, own?: ArrayLike<number>): Json | undefined {
  if (index === undefined) return undefined;
  const texture = ctx.input.textures?.[index];
  if (!texture) fail(`exportGltf: material '${desc.name}' refers to missing texture ${index}`);
  const name = texture.name ?? `texture${index}`;
  const normal = slot === 'normal' || (slot === 'clearcoat' && texture.usage === 'normal');
  const srgb = slot === 'color' || slot === 'emissive' || slot === 'specularColor' || slot === 'sheenColor';
  // The specular strength and the sheen roughness are read from alpha, which either colour space leaves linear.
  if (slot !== 'specular' && slot !== 'sheenRoughness' && texture.colorSpace !== undefined && texture.colorSpace !== (srgb ? 'srgb' : 'linear')) {
    ctx.losses.once(`texture '${name}'.colorSpace`, `${texture.colorSpace} colour space in a slot glTF reads as ${srgb ? 'sRGB' : 'linear'}`);
  }
  const source = image(ctx, index, texture, name, normal);
  if (source === null) return undefined;
  const at = sampler(ctx, desc, texture.mipmaps !== false);
  const key = `${source}/${at}`;
  let textureIndex = ctx.textureOf.get(key);
  if (textureIndex === undefined) {
    const mime = ctx.images[source].mimeType;
    const extension = mime === 'image/webp' ? 'EXT_texture_webp' : mime === 'image/avif' ? 'EXT_texture_avif' : null;
    if (extension) { ctx.used.add(extension); ctx.required.add(extension); }
    textureIndex = ctx.textures.push({ sampler: at, ...(extension ? { extensions: { [extension]: { source } } } : { source }) }) - 1;
    ctx.textureOf.set(key, textureIndex);
  }

  // Primary slots sit on uv0 placed by uvScaleOffset, then by their own transform; secondary ones have only their own
  // (MaterialDesc.secondaryUv; render/materials.ts materialPlacement).
  const secondary = slot !== 'color' && slot !== 'clearcoat' && slot !== 'sheenColor' && slot !== 'sheenRoughness' && slot !== 'lobe'
    && desc.secondaryUv?.includes(slot) === true;
  let placement: uvAffine.UvAffineLike = own ?? uvAffine.create();
  if (!secondary && desc.uvScaleOffset !== undefined) {
    const so = numbers(`material '${desc.name}' uvScaleOffset`, desc.uvScaleOffset, [1, 1, 0, 0]);
    placement = uvAffine.compose(uvAffine.create(), placement, [so[0], 0, 0, so[1], so[2], so[3]]);
  }
  const transform = textureTransform(ctx, placement, desc.name);
  if (transform) ctx.used.add('KHR_texture_transform');
  return {
    index: textureIndex,
    ...(secondary ? { texCoord: 1 } : {}),
    ...(transform ? { extensions: { KHR_texture_transform: transform } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Materials

function materialDesc(ctx: Context, index: number): ResolvedMaterial {
  let out = ctx.resolved.get(index);
  if (!out) ctx.resolved.set(index, out = resolveMaterial((ctx.input.materials ?? DEFAULT_MATERIALS)[index], index));
  return out;
}

function material(ctx: Context, index: number, tint: readonly number[] | null): number {
  const key = tint ? `${index}/${tint.join()}` : `${index}`;
  const known = ctx.materialOf.get(key);
  if (known !== undefined) return known;
  const m = materialDesc(ctx, index);
  const name = m.name;
  const lose = (field: string, detail: string): void => ctx.losses.once(`material '${name}'.${field}`, detail);
  const clamp = (value: number, field: string, path: string, hi = 1): number => {
    if (!Number.isFinite(value)) fail(`exportGltf: material '${name}': ${field} is not a finite number`);
    if (value < 0 || value > hi) lose(path, `a value outside [0, ${hi}] is clamped`);
    return Math.min(hi, Math.max(0, value));
  };
  const rgb = (value: ArrayLike<number>, field: string): number[] => numbers(`material '${name}' ${field}`, value, [1, 1, 1]);
  const extensions: Json = {};
  const extension = (id: string, value: Json): void => { extensions[id] = value; ctx.used.add(id); };
  const unlit = m.unlit === true;

  if (m.hook !== undefined) lose('hook', `the shader hook '${m.hook}' is not written`);
  if (m.shader !== undefined) lose('shader', `the custom shader '${m.shader}' is not written`);
  if (m.impostor !== undefined) lose('impostor', 'impostor rendering is not written');
  if (m.volumeFade === true) lose('volumeFade', 'volume fading is not written');
  if (m.fog === false) lose('fog', 'the exemption from fog is not written');
  const bias = m.depthBias;
  if (typeof bias === 'number' ? bias !== 0 : bias?.constant || bias?.slope) lose('depthBias', 'a depth bias is not written');
  if (m.depthTest === false) lose('depthTest', 'drawing without a depth test is not written');
  if (m.depthWrite === true && m.alphaMode !== 'opaque' && m.alphaMode !== 'mask') lose('depthWrite', 'writing the depth of a blended surface is not written');
  if (m.alphaToCoverage === true) lose('alphaToCoverage', 'alpha to coverage is not written');
  if (m.alphaHash === true) lose('alphaHash', 'the dithered cut is written as a cut at alphaCutoff');
  if ((m.animatedUv?.length ?? 0) > 0) lose('animatedUv', 'texture transform animation is not written');

  const color = rgb(m.color, 'color');
  const factor = [color[0], color[1], color[2], m.alpha].map((v, i) => clamp(v * (tint ? tint[i] : 1), 'base colour', i < 3 ? 'color' : 'alpha'));
  const pbr: Json = {
    baseColorFactor: factor,
    metallicFactor: clamp(m.metallic, 'metallic', 'metallic'),
    roughnessFactor: clamp(m.roughness, 'roughness', 'roughness'),
  };
  const out: Json = { name, pbrMetallicRoughness: pbr };
  const slot = (target: Json, field: string, info: Json | undefined): void => { if (info) target[field] = info; };
  slot(pbr, 'baseColorTexture', textureInfo(ctx, m, m.colorTexture, 'color', m.colorUv));
  if (m.alphaMode !== 'opaque' && m.alphaMode !== 'mask' && m.alphaMode !== 'blend') lose('alphaMode', `${m.alphaMode} blending is written as BLEND`);
  if (m.alphaMode !== 'opaque') out.alphaMode = m.alphaMode === 'mask' ? 'MASK' : 'BLEND';
  if (m.alphaMode === 'mask') out.alphaCutoff = m.alphaCutoff;
  if (m.doubleSided) out.doubleSided = true;

  if (unlit) {
    extension('KHR_materials_unlit', {});
  } else {
    const orm = textureInfo(ctx, m, m.ormTexture, 'orm', m.ormUv);
    slot(pbr, 'metallicRoughnessTexture', orm);
    const ao = m.occlusion && textureInfo(ctx, { ...m, sampler: m.occlusion.sampler ?? m.sampler }, m.occlusion.texture, 'occlusion', m.occlusion.uv);
    const occlusion = ao ?? orm;
    if (occlusion && m.occlusionStrength !== 0) out.occlusionTexture = { ...occlusion, strength: clamp(m.occlusionStrength, 'occlusionStrength', 'occlusionStrength') };
    const bump = m.bump;
    const height = bump && textureInfo(ctx, { ...m, sampler: bump.sampler ?? m.sampler }, bump.texture, 'bump', bump.uv);
    if (height) {
      if (!Number.isFinite(bump.factor)) fail(`exportGltf: material '${name}': bump.factor is not a finite number`);
      extension('EXT_materials_bump', { bumpFactor: bump.factor, bumpTexture: height, ...(bump.heightSpace === 'world' ? { heightSpace: 'world' } : {}) });
    }
    const normal = textureInfo(ctx, m, m.normalTexture, 'normal', m.normalUv);
    if (normal) out.normalTexture = { ...normal, scale: m.normalScale };
    slot(out, 'emissiveTexture', textureInfo(ctx, m, m.emissiveTexture, 'emissive', m.emissiveUv));
    const emissive = rgb(m.emissive, 'emissive').map((v) => Math.max(0, v));
    if (rgb(m.emissive, 'emissive').some((v) => v < 0)) lose('emissive', 'a negative value is written as 0');
    const strength = Math.max(1, ...emissive);
    out.emissiveFactor = emissive.map((v) => v / strength);
    if (strength > 1) extension('KHR_materials_emissive_strength', { emissiveStrength: strength });
    if (m.ior !== undefined && m.ior !== 1.5) extension('KHR_materials_ior', { ior: m.ior });
    if (m.specular) {
      const s = m.specular;
      const info: Json = {
        specularFactor: clamp(s.strength ?? 1, 'specular strength', 'specular.strength'),
        specularColorFactor: rgb(s.color ?? [1, 1, 1], 'specular colour'),
      };
      slot(info, 'specularTexture', textureInfo(ctx, m, s.strengthTexture, 'specular', s.uv));
      // The colour texture has a placement of its own only where the material uses two UV sets.
      const colorUv = (m.secondaryUv?.length ?? 0) > 0 ? s.colorUv ?? s.uv : s.uv;
      slot(info, 'specularColorTexture', textureInfo(ctx, m, s.colorTexture, 'specularColor', colorUv));
      extension('KHR_materials_specular', info);
    }
    const coat = m.clearcoat;
    if (coat && (coat.strength ?? 0) > 0) {
      const info: Json = {
        clearcoatFactor: clamp(coat.strength!, 'clearcoat strength', 'clearcoat.strength'),
        clearcoatRoughnessFactor: clamp(coat.roughness ?? 0, 'clearcoat roughness', 'clearcoat.roughness'),
      };
      slot(info, 'clearcoatTexture', textureInfo(ctx, m, coat.strengthTexture, 'clearcoat', coat.uv));
      slot(info, 'clearcoatRoughnessTexture', textureInfo(ctx, m, coat.roughnessTexture, 'clearcoat', coat.uv));
      const map = textureInfo(ctx, m, coat.normalTexture, 'clearcoat', coat.uv);
      if (map) info.clearcoatNormalTexture = { ...map, scale: coat.normalScale ?? 1 };
      extension('KHR_materials_clearcoat', info);
    }
    const glass = m.glass;
    if (glass) glassExtensions(ctx, m, glass, extension, clamp);
  }
  lobeExtensions(ctx, m, extension, clamp);
  if (Object.keys(extensions).length > 0) out.extensions = extensions;
  const at = ctx.materials.push(out) - 1;
  ctx.materialOf.set(key, at);
  return at;
}

function glassExtensions(
  ctx: Context, m: ResolvedMaterial, glass: NonNullable<ResolvedMaterial['glass']>,
  extension: (id: string, value: Json) => void, clamp: (value: number, field: string, path: string) => number,
): void {
  if ((glass.refractionEdgeFade ?? 0) > 0) ctx.losses.once(`material '${m.name}'.glass.refractionEdgeFade`, 'the edge fade of refraction is not written');
  const transmission: Json = { transmissionFactor: clamp(glass.transmission, 'transmission', 'glass.transmission') };
  const map = textureInfo(ctx, m, glass.transmissionTexture, 'transmission', glass.transmissionUv);
  if (map) transmission.transmissionTexture = map;
  extension('KHR_materials_transmission', transmission);

  let thickness = glass.thickness ?? 0;
  if (glass.thicknessScale !== undefined) {
    // The packer baked node scale into the geometry; glTF has one thickness, so the axes are averaged.
    const [x, y, z] = numbers(`material '${m.name}' thicknessScale`, glass.thicknessScale, [1, 1, 1]);
    thickness *= (x + y + z) / 3;
    if (Math.abs(x - y) > 1e-6 || Math.abs(x - z) > 1e-6) ctx.losses.once(`material '${m.name}'.glass.thicknessScale`, 'a per-axis thickness scale is averaged');
  }
  const distance = glass.attenuationDistance ?? Infinity;
  const tinted = Number.isFinite(distance);
  if (thickness > 0 || tinted || (glass.dispersion ?? 0) > 0) {
    const volume: Json = { thicknessFactor: thickness };
    const depth = textureInfo(ctx, m, glass.thicknessTexture, 'thickness', glass.thicknessUv);
    if (depth) volume.thicknessTexture = depth;
    if (tinted) volume.attenuationDistance = distance;
    volume.attenuationColor = numbers(`material '${m.name}' attenuationColor`, glass.attenuationColor, [1, 1, 1])
      .map((v) => clamp(v, 'attenuationColor', 'glass.attenuationColor'));
    extension('KHR_materials_volume', volume);
  }
  if ((glass.dispersion ?? 0) > 0) extension('KHR_materials_dispersion', { dispersion: glass.dispersion });
}

/** The lobes that show: a black sheen and a zero strength or roughness draw nothing, and the extensions say the same. */
function lobeExtensions(
  ctx: Context, m: ResolvedMaterial,
  extension: (id: string, value: Json) => void, clamp: (value: number, field: string, path: string) => number,
): void {
  const what = `material '${m.name}'`;
  const unlit = m.unlit === true;
  // KHR_materials_unlit excludes the lobes.
  const write = (field: string, id: string, value: () => Json): void => {
    if (unlit) ctx.losses.once(`${what}.${field}`, 'a lobe of an unlit material is not written');
    else extension(id, value());
  };
  const info = (target: Json, key: string, index: number | undefined, slot: Slot, uv: ArrayLike<number> | undefined): void => {
    const found = textureInfo(ctx, m, index, slot, uv);
    if (found) target[key] = found;
  };
  const atLeast = (value: number, min: number, field: string): number => {
    if (!(Number.isFinite(value) && value >= min)) fail(`exportGltf: ${what}: ${field} must be a finite number of at least ${min}, not ${value}`);
    return value;
  };

  const sheen = m.sheen;
  if (sheen) {
    let color = sheen.color ?? [0, 0, 0];
    if (typeof color === 'string') {
      const linear = [0, 0, 0];
      if (!hexToLinear(linear, color)) fail(`exportGltf: ${what}: sheen.color '${color}' is not a colour`);
      color = linear;
    }
    const factor = numbers(`${what} sheen.color`, color, [0, 0, 0]).map((v) => clamp(v, 'sheen colour', 'sheen.color'));
    if (factor.some((v) => v > 0)) write('sheen', 'KHR_materials_sheen', () => {
      const out: Json = { sheenColorFactor: factor, sheenRoughnessFactor: clamp(sheen.roughness ?? 0, 'sheen roughness', 'sheen.roughness') };
      info(out, 'sheenColorTexture', sheen.colorTexture, 'sheenColor', sheen.uv);
      info(out, 'sheenRoughnessTexture', sheen.roughnessTexture, 'sheenRoughness', sheen.uv);
      return out;
    });
  }
  const diffuse = m.diffuseRoughness;
  if (diffuse && (diffuse.roughness ?? 0) > 0) write('diffuseRoughness', 'KHR_materials_diffuse_roughness', () => {
    const out: Json = { diffuseRoughnessFactor: clamp(diffuse.roughness!, 'diffuse roughness', 'diffuseRoughness.roughness') };
    info(out, 'diffuseRoughnessTexture', diffuse.texture, 'lobe', diffuse.uv);
    return out;
  });
  const film = m.iridescence;
  if (film && (film.strength ?? 0) > 0) write('iridescence', 'KHR_materials_iridescence', () => {
    const out: Json = {
      iridescenceFactor: clamp(film.strength!, 'iridescence strength', 'iridescence.strength'),
      iridescenceIor: atLeast(film.ior ?? 1.3, 1, 'iridescence.ior'),
      iridescenceThicknessMinimum: atLeast(film.thicknessMinimum ?? 100, 0, 'iridescence.thicknessMinimum'),
      iridescenceThicknessMaximum: atLeast(film.thicknessMaximum ?? 400, 0, 'iridescence.thicknessMaximum'),
    };
    info(out, 'iridescenceTexture', film.strengthTexture, 'lobe', film.uv);
    info(out, 'iridescenceThicknessTexture', film.thicknessTexture, 'lobe', film.uv);
    return out;
  });
  const anisotropy = m.anisotropy;
  if (anisotropy && (anisotropy.strength ?? 0) > 0) write('anisotropy', 'KHR_materials_anisotropy', () => {
    const rotation = anisotropy.rotation ?? 0;
    if (!Number.isFinite(rotation)) fail(`exportGltf: ${what}: anisotropy.rotation is not a finite number`);
    const out: Json = { anisotropyStrength: clamp(anisotropy.strength!, 'anisotropy strength', 'anisotropy.strength'), anisotropyRotation: rotation };
    info(out, 'anisotropyTexture', anisotropy.texture, 'lobe', anisotropy.uv);
    return out;
  });
}

// ---------------------------------------------------------------------------
// Cameras and lights

function cameraOf(ctx: Context, c: GltfCameraDesc, index: number): Json {
  const name = c.name ?? `camera${index}`;
  const positive = (value: number, field: string): number => {
    if (!(value > 0 && value < Infinity)) fail(`exportGltf: camera '${name}': ${field} must be positive and finite, not ${value}`);
    return value;
  };
  if (c.safeArea !== undefined) ctx.losses.once(`camera '${name}'.safeArea`, 'the safe area is not written');
  if (c.mask !== undefined && ((c.mask as number) | 0) !== -1) ctx.losses.once(`camera '${name}'.mask`, 'the visibility mask is not written');
  if (c.projection === 'orthographic') {
    const half = positive(c.height ?? 10, 'height') / 2;
    const near = positive(c.near ?? 0.05, 'near'), far = positive(c.far ?? 1000, 'far');
    if (far <= near) fail(`exportGltf: camera '${name}': far must be beyond near`);
    return { name, type: 'orthographic', orthographic: { xmag: half * positive(c.aspect ?? 1, 'aspect'), ymag: half, znear: near, zfar: far } };
  }
  if (c.projection !== undefined && c.projection !== 'perspective') fail(`exportGltf: camera '${name}': unknown projection ${String(c.projection)}`);
  const perspective: Json = { yfov: positive(c.fovY ?? (50 * Math.PI) / 180, 'fovY'), znear: positive(c.near ?? 0.05, 'near') };
  if (c.zfar !== undefined) perspective.zfar = positive(c.zfar, 'zfar');
  if (c.aspectRatio !== undefined) perspective.aspectRatio = positive(c.aspectRatio, 'aspectRatio');
  return { name, type: 'perspective', perspective };
}

function lightOf(ctx: Context, l: GltfLightDesc, index: number): Json {
  const name = l.name ?? `light${index}`;
  if (l.kind !== 'point' && l.kind !== 'spot' && l.kind !== 'directional') fail(`exportGltf: light '${name}': unknown kind ${String(l.kind)}`);
  const color = numbers(`light '${name}' color`, l.color, [1, 1, 1]);
  let intensity = l.intensity ?? 1;
  if (!(intensity >= 0 && intensity < Infinity) || color.some((v) => v < 0)) fail(`exportGltf: light '${name}' needs a finite intensity and colour that are not negative`);
  // glTF colours stay within 1; a brighter one moves its excess into the intensity.
  const peak = Math.max(1, ...color);
  intensity *= peak;
  if (l.castShadows) ctx.losses.once(`light '${name}'.castShadows`, 'light shadows are not written');
  if (l.channels !== undefined && (l.channels >>> 0) !== 0xffffffff) ctx.losses.once(`light '${name}'.channels`, 'light channels are not written');
  if ((l.layer ?? 0) !== 0) ctx.losses.once(`light '${name}'.layer`, 'the light layer is not written');
  if (l.radius) ctx.losses.once(`light '${name}'.radius`, 'the size of a lamp is not written');
  const out: Json = { name, type: l.kind, color: color.map((v) => v / peak), intensity };
  if (l.kind !== 'directional' && l.range !== undefined && l.range !== Infinity) {
    if (!(l.range > 0)) fail(`exportGltf: light '${name}': range must be positive`);
    out.range = l.range;
  }
  if (l.kind === 'spot') {
    let outer = l.outerAngle ?? Math.PI / 4;
    if (!(outer > 0)) fail(`exportGltf: light '${name}': outerAngle must be positive`);
    if (outer > Math.PI / 2) { ctx.losses.once(`light '${name}'.outerAngle`, 'a spot cone wider than 90° is clamped'); outer = Math.PI / 2; }
    const inner = l.innerAngle ?? 0;
    if (!Number.isFinite(inner)) fail(`exportGltf: light '${name}': innerAngle is not a finite number`);
    out.spot = { innerConeAngle: Math.max(0, Math.min(inner, outer - SPOT_GAP)), outerConeAngle: outer };
  }
  return out;
}

// ---------------------------------------------------------------------------
// The file

function glbFile(json: Uint8Array, bin: Uint8Array): Uint8Array {
  const jsonLength = align4(json.length);
  const total = 12 + 8 + jsonLength + (bin.length > 0 ? 8 + bin.length : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonLength);
  out.set(json, 20);
  if (bin.length > 0) {
    view.setUint32(20 + jsonLength, bin.length, true);
    view.setUint32(24 + jsonLength, 0x004e4942, true);
    out.set(bin, 28 + jsonLength);
  }
  return out;
}

/**
 * Writes a static scene as glTF 2.0. What glTF cannot keep is listed in the result's `losses`.
 *
 * @throws EngineError on a repeated node id, a parent cycle, a reference to something the input does not hold or a
 * number that is not finite, naming the node, mesh, material, texture, camera or light.
 * @example
 * const { files, losses } = exportGltf(gltfInputFromContent(content), { name: 'room' });
 */
export function exportGltf(input: GltfExportInput, options: GltfExportOptions = {}): GltfExport {
  const { format = 'glb', name = 'scene' } = options;
  if (format !== 'glb' && format !== 'gltf') fail(`exportGltf: format is 'glb' or 'gltf', not ${String(format)}`);
  if (!name || /[\/\\]/.test(name)) fail(`exportGltf: name '${name}' must be a file name without a path`);
  const { parents } = checkNodes(input);
  const ctx: Context = {
    input, bin: new Bin(), losses: new Losses(), used: new Set(), required: new Set(),
    images: [], imageOf: new Map(), textures: [], textureOf: new Map(), samplers: [], samplerOfKey: new Map(),
    materials: [], materialOf: new Map(), resolved: new Map(),
  };
  for (const l of input.losses ?? []) ctx.losses.once(l.element, l.detail);

  const meshes: Json[] = [], cameras: Json[] = [], lights: Json[] = [];
  const meshOf = new Map<string, number | null>(), cameraOfIndex = new Map<number, number>(), lightOfIndex = new Map<number, number>();
  const decoded = new Map<number, DecodedMesh>();
  const nodes: Json[] = input.nodes.map((n) => {
    const out: Json = {};
    if (n.name !== undefined) out.name = n.name;
    const what = `node '${n.id}'`;
    const position = numbers(`${what} position`, n.position, [0, 0, 0]);
    const rotation = numbers(`${what} rotation`, n.rotation, [0, 0, 0, 1]);
    const scale = typeof n.scale === 'number' ? numbers(`${what} scale`, [n.scale, n.scale, n.scale], [1, 1, 1]) : numbers(`${what} scale`, n.scale, [1, 1, 1]);
    const length = Math.hypot(...rotation);
    if (!(length > 0)) fail(`exportGltf: ${what} has a rotation of length 0`);
    if (position.some((v) => v !== 0)) out.translation = position;
    if (rotation[0] !== 0 || rotation[1] !== 0 || rotation[2] !== 0) out.rotation = rotation.map((v) => v / length);
    if (scale.some((v) => v !== 1)) out.scale = scale;
    for (const alternative of n.alternatives ?? []) ctx.losses.once(`node '${nameOfNode(n)}'.alternatives`, `the alternative '${alternative}' is not written`);

    if (n.mesh !== undefined) {
      const mesh = input.meshes![n.mesh];
      const materials = mesh.submeshes.map((s, k) => n.materials?.[k] ?? s.material);
      const tint = n.tint === undefined ? null : numbers(`${what} tint`, n.tint, [1, 1, 1, 1]);
      const tinted = tint && tint.some((v) => v !== 1) ? tint : null;
      const key = `${n.mesh}/${materials.join()}/${tinted?.join() ?? ''}`;
      let at = meshOf.get(key);
      if (at === undefined) {
        let data = decoded.get(n.mesh);
        if (!data) {
          if (mesh.layout === 'skinned') ctx.losses.once(`mesh '${mesh.name}'.skin`, 'joints and weights are not written; the mesh is at its bind pose');
          if (hasLightmapUvs(mesh)) ctx.losses.once(`mesh '${mesh.name}'.lightmapUvs`, 'the second UV set is not written');
          if (mesh.morph) ctx.losses.once(`mesh '${mesh.name}'.morph`, 'morph targets are not written');
          if (mesh.clusterLod || mesh.clusterStream) ctx.losses.once(`mesh '${mesh.name}'.clusterLod`, 'cluster levels of detail are not written');
          decoded.set(n.mesh, data = decodeMesh(ctx, mesh));
        }
        const primitives = primitivesOf(ctx, mesh, data, materials, tinted);
        at = primitives.length > 0 ? meshes.push({ name: mesh.name, primitives }) - 1 : null;
        meshOf.set(key, at);
      }
      if (at !== null) out.mesh = at;
    }
    if (n.camera !== undefined) {
      let at = cameraOfIndex.get(n.camera);
      if (at === undefined) cameraOfIndex.set(n.camera, at = cameras.push(cameraOf(ctx, input.cameras![n.camera], n.camera)) - 1);
      out.camera = at;
    }
    if (n.visible === false) out.extensions = { KHR_node_visibility: { visible: false } };
    return out;
  });

  const children: number[][] = input.nodes.map(() => []);
  const roots: number[] = [];
  parents.forEach((p, i) => (p < 0 ? roots : children[p]).push(i));
  input.nodes.forEach((n, i) => {
    if (n.light === undefined) return;
    const desc = input.lights![n.light];
    let at = lightOfIndex.get(n.light);
    if (at === undefined) lightOfIndex.set(n.light, at = lights.push(lightOf(ctx, desc, n.light)) - 1);
    let target = nodes[i];
    // A light switched off on a node that shows other things hides a child of its own, not the whole node.
    if (desc.visible === false && n.visible !== false) {
      if (n.mesh !== undefined || n.camera !== undefined || children[i].length > 0) {
        children[i].push(nodes.push(target = {}) - 1);
      }
      target.extensions = { KHR_node_visibility: { visible: false } };
    }
    target.extensions = { ...(target.extensions as Json | undefined), KHR_lights_punctual: { light: at } };
  });
  children.forEach((list, i) => { if (list.length > 0) nodes[i].children = list; });
  if (nodes.some((n) => (n.extensions as Json | undefined)?.KHR_node_visibility)) ctx.used.add('KHR_node_visibility');
  if (lights.length > 0) ctx.used.add('KHR_lights_punctual');

  const binary = format === 'glb';
  const imageFiles: ExportFile[] = [];
  const images = ctx.images.map((img, i): Json => {
    if (binary) return { bufferView: ctx.bin.view(img.bytes), mimeType: img.mimeType };
    const file = `${name}-${i}.${EXTENSION_OF[img.mimeType]}`;
    imageFiles.push({ name: file, mimeType: img.mimeType, bytes: img.bytes });
    return { uri: encodeURIComponent(file), mimeType: img.mimeType };
  });
  const bin = ctx.bin.length > 0 ? ctx.bin.bytes() : new Uint8Array(0);

  const json: Json = { asset: { version: '2.0', generator: 'zorzajs' } };
  const section = (key: string, list: unknown[]): void => { if (list.length > 0) json[key] = list; };
  if (ctx.used.size > 0) json.extensionsUsed = [...ctx.used].sort();
  if (ctx.required.size > 0) json.extensionsRequired = [...ctx.required];
  json.scene = 0;
  json.scenes = [roots.length > 0 ? { nodes: roots } : {}];
  section('nodes', nodes);
  section('meshes', meshes);
  section('cameras', cameras);
  section('materials', ctx.materials);
  section('textures', ctx.textures);
  section('images', images);
  section('samplers', ctx.samplers);
  section('accessors', ctx.bin.accessors);
  section('bufferViews', ctx.bin.views);
  if (bin.length > 0) json.buffers = [{ byteLength: bin.length, ...(binary ? {} : { uri: encodeURIComponent(`${name}.bin`) }) }];
  if (lights.length > 0) json.extensions = { KHR_lights_punctual: { lights } };

  // JSON.stringify writes a non-finite number as null, which no reader accepts.
  const text = new TextEncoder().encode(JSON.stringify(json, (key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) fail(`exportGltf: '${key}' is ${value}, not a finite number`);
    return value as unknown;
  }));
  const files: ExportFile[] = binary ? [{ name: `${name}.glb`, mimeType: 'model/gltf-binary', bytes: glbFile(text, bin) }] : [
    { name: `${name}.gltf`, mimeType: 'model/gltf+json', bytes: text },
    ...(bin.length > 0 ? [{ name: `${name}.bin`, mimeType: 'application/octet-stream', bytes: bin }] : []),
    ...imageFiles,
  ];
  return { files, losses: ctx.losses.list() };
}

// ---------------------------------------------------------------------------
// From createScene content

/** A placement to export: a static of createScene content, or an instance the game added, with its place in a tree. */
export interface GltfPlacement extends NamedStatic {
  readonly id?: GltfNodeId;
  readonly name?: string;
  readonly parent?: GltfNodeId | null;
  readonly visible?: boolean;
  readonly alternatives?: readonly string[];
}

/** What gltfInputFromContent takes beside the content: cameras, and the scene options it has to report. */
export interface GltfContentOptions {
  /** CameraOptions or live cameras; each becomes a root node at its pose. */
  readonly cameras?: readonly (GltfCameraDesc & {
    readonly position?: ArrayLike<number>; readonly target?: ArrayLike<number>; readonly up?: ArrayLike<number>;
  })[];
  /** SceneOptions.particles; glTF has no particles, so each kind is reported. */
  readonly particles?: object;
  /** SceneOptions.volumes, reported the same way. */
  readonly volumes?: object;
}

/** The rotation that turns −Z to `forward`, keeping +Y towards `up` where it can. */
function facing(what: string, forward: readonly number[], up: readonly number[]): number[] {
  const length = Math.hypot(...forward);
  if (!(length > 0)) fail(`exportGltf: ${what} has no direction`);
  const [fx, fy, fz] = forward.map((v) => v / length);
  let [ux, uy, uz] = up;
  let x = [fy * uz - fz * uy, fz * ux - fx * uz, fx * uy - fy * ux];
  if (Math.hypot(...x) < 1e-6) {
    // Along the up vector: any perpendicular keeps the direction.
    [ux, uy, uz] = Math.abs(fx) < 0.9 ? [1, 0, 0] : [0, 0, 1];
    x = [fy * uz - fz * uy, fz * ux - fx * uz, fx * uy - fy * ux];
  }
  const l = Math.hypot(...x);
  const [sx, sy, sz] = x.map((v) => v / l);
  const m = [sx, sy, sz, 0, sy * fz - sz * fy, sz * fx - sx * fz, sx * fy - sy * fx, 0, -fx, -fy, -fz, 0, 0, 0, 0, 1];
  return Array.from(quat.fromMat4(quat.create(), m));
}

/**
 * The export input of what a game gave createScene: a node per static and per placement (ids `static/0`,
 * `placement/0` unless given), a node per light and per camera (`light/0`, `camera/0`). Meshes and materials may be
 * named as in createScene.
 */
export function gltfInputFromContent(
  content: NamedContent, placements: readonly GltfPlacement[] = [], options: GltfContentOptions = {},
): GltfExportInput {
  const resolved = resolveContent(content, buildMesh);
  const meshes = resolved.meshes;
  const materials = resolved.materials ?? DEFAULT_MATERIALS;
  const materialNames = materials.map((m) => m.name ?? '');
  const losses = new Losses();
  const nodes: GltfNode[] = [];
  const place = (s: GltfPlacement, id: string): void => {
    const mesh = typeof s.mesh === 'string' ? indexByName(meshes.map((m) => m.name), s.mesh, 'mesh') : s.mesh;
    const nodeId = s.id ?? id;
    const name = s.name ?? meshes[mesh]?.name ?? String(nodeId);
    const lose = (field: string, detail: string): void => losses.once(`node '${name}'.${field}`, detail);
    // A copy that placeSharedModel placed names its source; any other static of such a mesh is drawn as one.
    if (meshes[mesh]?.placements && !s.source) lose('placements', 'one copy is written, as a static of the mesh is drawn; placeSharedModel places them all');
    if (s.lightmap) lose('lightmap', 'the lightmap placement is not written');
    if (s.lightMask !== undefined && (s.lightMask >>> 0) !== 0xffffffff) lose('lightMask', 'the light mask is not written');
    if (s.castShadows === false) lose('castShadows', 'switching shadow casting off is not written');
    if (s.visibility !== undefined && s.visibility !== 1) lose('visibility', 'the view visibility mask is not written');
    if (s.user !== undefined) lose('user', 'hook user values are not written');
    if (s.fields !== undefined) lose('fields', 'instance fields are not written');
    if (s.morphWeights !== undefined) lose('morphWeights', 'morph weights are not written');
    nodes.push({
      id: nodeId, name, parent: s.parent, position: s.position, rotation: s.rotation, scale: s.scale, visible: s.visible, mesh,
      materials: s.materials?.map((m) => (typeof m === 'string' ? indexByName(materialNames, m, 'material') : m)),
      tint: s.tint, alternatives: s.alternatives,
    });
  };
  (content.statics ?? []).forEach((s, i) => place(s, `static/${i}`));
  placements.forEach((s, i) => place(s, `placement/${i}`));

  const lights = resolved.lights ?? [];
  lights.forEach((l, i) => {
    const name = l.name ?? `light${i}`;
    nodes.push({
      id: `light/${i}`, name, light: i,
      position: l.kind === 'directional' ? undefined : l.position,
      rotation: l.kind === 'point' ? undefined : facing(`light '${name}'`, Array.from(l.direction), [0, 1, 0]),
    });
  });
  (options.cameras ?? []).forEach((c, i) => {
    const name = c.name ?? `camera${i}`;
    const position = numbers(`camera '${name}' position`, c.position, [0, 1.5, 4]);
    const target = numbers(`camera '${name}' target`, c.target, [0, 0, 0]);
    nodes.push({
      id: `camera/${i}`, name, camera: i, position,
      rotation: facing(`camera '${name}'`, target.map((v, k) => v - position[k]), numbers(`camera '${name}' up`, c.up, [0, 1, 0])),
    });
  });

  if (resolved.lightmaps) losses.once('lightmaps', 'lightmaps are not written');
  for (const kind of Object.keys(options.particles ?? {})) losses.once(`particles '${kind}'`, 'particles are not written');
  if (options.volumes) {
    const volumes = options.volumes;
    for (const [key, v] of Object.entries(volumes)) losses.once(`volume '${(v as { name?: string } | null)?.name ?? key}'`, 'volumes are not written');
  }
  return {
    nodes, meshes, materials, textures: resolved.textures, lights, cameras: options.cameras,
    losses: losses.list(),
  };
}
