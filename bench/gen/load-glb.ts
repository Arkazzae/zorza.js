// Generates the `load` scene (Node only, run by tools/bench.ts): eight dense
// sculptures (≈62k vertices, ≈123k triangles each, position/normal/tangent/uv)
// and four PBR materials, each with base-colour, normal and occlusion-
// roughness-metallic 2048² PNG textures — ≈50 MB as one GLB, the way the other
// engines normally load content. The same models are also written as four
// part GLBs (two models and one material each), which tools/pack.ts turns into
// four packs at or below 16 MiB (ARCHITECTURE §8: keep each pack ≤ 16 MiB).
// Deterministic: same bytes on every run.

import { deflateSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LOAD_MODELS, LOAD_RING } from '../shared/load-scene.ts';
import { createRng } from '../shared/rng.ts';

export const GENERATOR_VERSION = 'load-glb v2';
const TEX = 2048;
const SEG_U = 256, SEG_V = 240;

// ---- PNG ----

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bufs: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const b of bufs) for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  const t = new TextEncoder().encode(type);
  out.set(t, 4); out.set(data, 8);
  dv.setUint32(8 + data.length, crc32([t, data]));
  return out;
}
/** RGB8 PNG, filter "Up" on every row (good for smooth images). */
function png(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const stride = width * 3;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 2;
    for (let i = 0; i < stride; i++) raw[y * (stride + 1) + 1 + i] = (rgb[y * stride + i] - (y > 0 ? rgb[(y - 1) * stride + i] : 0)) & 255;
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height); ihdr[8] = 8; ihdr[9] = 2;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---- textures ----

/** Tileable value noise on a `cells`² lattice. */
function noise(seed: number, cells: number): (u: number, v: number) => number {
  const rng = createRng(seed);
  const lattice = new Float32Array(cells * cells).map(() => rng());
  const at = (x: number, y: number): number => lattice[((y % cells + cells) % cells) * cells + ((x % cells + cells) % cells)];
  return (u, v) => {
    const x = u * cells, y = v * cells, xi = Math.floor(x), yi = Math.floor(y);
    const fx = x - xi, fy = y - yi, sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const a = at(xi, yi), b = at(xi + 1, yi), c = at(xi, yi + 1), d = at(xi + 1, yi + 1);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
}

function materialTextures(index: number): { base: Uint8Array; normal: Uint8Array; orm: Uint8Array } {
  const n1 = noise(100 + index, 8), n2 = noise(200 + index, 32), n3 = noise(300 + index, 128);
  const palette = [[180, 120, 80], [90, 120, 150], [160, 150, 130], [120, 140, 90]][index];
  const height = new Float32Array(TEX * TEX);
  for (let y = 0; y < TEX; y++) for (let x = 0; x < TEX; x++) {
    const u = x / TEX, v = y / TEX;
    height[y * TEX + x] = 0.5 * n1(u, v) + 0.32 * n2(u, v) + 0.18 * n3(u, v);
  }
  const base = new Uint8Array(TEX * TEX * 3), normal = new Uint8Array(TEX * TEX * 3), orm = new Uint8Array(TEX * TEX * 3);
  for (let y = 0; y < TEX; y++) for (let x = 0; x < TEX; x++) {
    const i = y * TEX + x, h = height[i];
    const shade = 0.55 + 0.7 * h;
    for (let k = 0; k < 3; k++) base[i * 3 + k] = Math.max(0, Math.min(255, palette[k] * shade));
    const hx = height[y * TEX + ((x + 1) % TEX)] - height[y * TEX + ((x + TEX - 1) % TEX)];
    const hy = height[((y + 1) % TEX) * TEX + x] - height[((y + TEX - 1) % TEX) * TEX + x];
    const nx = -hx * 12, ny = hy * 12, l = Math.hypot(nx, ny, 1);
    normal[i * 3] = Math.round((nx / l * 0.5 + 0.5) * 255);
    normal[i * 3 + 1] = Math.round((ny / l * 0.5 + 0.5) * 255);
    normal[i * 3 + 2] = Math.round((1 / l * 0.5 + 0.5) * 255);
    orm[i * 3] = Math.max(0, Math.min(255, 140 + 115 * h)); // occlusion
    orm[i * 3 + 1] = Math.max(0, Math.min(255, 90 + 150 * (1 - h))); // roughness
    orm[i * 3 + 2] = index === 1 ? Math.max(0, Math.min(255, 200 * h)) : 0; // metallic
  }
  return { base: png(TEX, TEX, base), normal: png(TEX, TEX, normal), orm: png(TEX, TEX, orm) };
}

// ---- meshes ----

interface Model { positions: Float32Array; normals: Float32Array; tangents: Float32Array; uvs: Float32Array; indices: Uint16Array; min: number[]; max: number[] }

function sculpture(k: number): Model {
  const rng = createRng(900 + k);
  const waves = Array.from({ length: 6 }, () => ({ a: 0.04 + rng() * 0.08, fu: 1 + Math.floor(rng() * 7), fv: 1 + Math.floor(rng() * 6), p: rng() * 6.28 }));
  const R = 1.1;
  const surf = (u: number, v: number): [number, number, number] => {
    const th = v * Math.PI, ph = u * Math.PI * 2;
    let r = R;
    for (const w of waves) r += w.a * Math.sin(w.fu * ph + w.p) * Math.sin(w.fv * th);
    r *= 0.85 + 0.15 * Math.sin(th);
    return [r * Math.sin(th) * Math.sin(ph), r * Math.cos(th) * 1.25, r * Math.sin(th) * Math.cos(ph)];
  };
  const nu = SEG_U + 1, nv = SEG_V + 1, count = nu * nv;
  const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), tangents = new Float32Array(count * 4), uvs = new Float32Array(count * 2);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const e = 1e-4;
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const u = i / SEG_U, v = Math.min(1 - 1e-4, Math.max(1e-4, j / SEG_V)), o = j * nu + i;
    const p = surf(u, j / SEG_V);
    const pu1 = surf(u + e, v), pu0 = surf(u - e, v), pv1 = surf(u, v + e), pv0 = surf(u, v - e);
    const du = [pu1[0] - pu0[0], pu1[1] - pu0[1], pu1[2] - pu0[2]], dv = [pv1[0] - pv0[0], pv1[1] - pv0[1], pv1[2] - pv0[2]];
    // Outward normal: dv × du for this parameterisation (v runs top to bottom).
    let n = [dv[1] * du[2] - dv[2] * du[1], dv[2] * du[0] - dv[0] * du[2], dv[0] * du[1] - dv[1] * du[0]];
    let l = Math.hypot(n[0], n[1], n[2]) || 1;
    n = [n[0] / l, n[1] / l, n[2] / l];
    if (n[0] * p[0] + n[1] * p[1] + n[2] * p[2] < 0) n = [-n[0], -n[1], -n[2]];
    l = Math.hypot(du[0], du[1], du[2]) || 1;
    const t = [du[0] / l, du[1] / l, du[2] / l];
    for (let c = 0; c < 3; c++) { positions[o * 3 + c] = p[c]; normals[o * 3 + c] = n[c]; tangents[o * 4 + c] = t[c]; if (p[c] < min[c]) min[c] = p[c]; if (p[c] > max[c]) max[c] = p[c]; }
    tangents[o * 4 + 3] = 1;
    uvs[o * 2] = u * 4; uvs[o * 2 + 1] = (j / SEG_V) * 2;
  }
  const idx: number[] = [];
  for (let j = 0; j < SEG_V; j++) for (let i = 0; i < SEG_U; i++) {
    const a = j * nu + i, b = a + 1, c = a + nu + 1, d = a + nu;
    // Counter-clockwise seen from outside (checked against the normal of the first quad below).
    if (j > 0) idx.push(a, d, b);
    if (j < SEG_V - 1) idx.push(b, d, c);
  }
  return { positions, normals, tangents, uvs, indices: Uint16Array.from(idx), min, max };
}

// ---- GLB writer ----

interface Placed { model: Model; material: number; translation: number[]; yaw: number }
type MaterialTextures = ReturnType<typeof materialTextures>;
const MATERIAL_IDS = [0, 1, 2, 3];
const BASISU = 'KHR_texture_basisu';

function writeGlb(placed: Placed[], textures: MaterialTextures[], materialIds: number[], ktx2 = false): Uint8Array {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const bufferViews: any[] = [], accessors: any[] = [];
  const view = (bytes: Uint8Array, target?: number): number => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); offset += pad; }
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...(target ? { target } : {}) });
    chunks.push(bytes); offset += bytes.length;
    return bufferViews.length - 1;
  };
  const accessor = (arr: Float32Array | Uint16Array, type: string, comps: number, target: number, minmax?: { min: number[]; max: number[] }): number => {
    const bv = view(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength), target);
    accessors.push({ bufferView: bv, componentType: arr instanceof Float32Array ? 5126 : 5123, count: arr.length / comps, type, ...(minmax ?? {}) });
    return accessors.length - 1;
  };
  const images: any[] = [], gltfTextures: any[] = [], materials: any[] = [];
  const matIndex = new Map<number, number>();
  for (const m of materialIds) {
    const t = textures[m];
    const img = (bytes: Uint8Array): number => {
      const source = images.length;
      images.push({ bufferView: view(bytes), mimeType: ktx2 ? 'image/ktx2' : 'image/png' });
      gltfTextures.push(ktx2 ? { extensions: { [BASISU]: { source } }, sampler: 0 } : { source, sampler: 0 });
      return gltfTextures.length - 1;
    };
    const base = img(t.base), normal = img(t.normal), orm = img(t.orm);
    materials.push({
      name: `material${m}`,
      pbrMetallicRoughness: { baseColorTexture: { index: base }, metallicRoughnessTexture: { index: orm }, metallicFactor: 1, roughnessFactor: 1 },
      normalTexture: { index: normal }, occlusionTexture: { index: orm },
    });
    matIndex.set(m, materials.length - 1);
  }
  const meshes: any[] = [], nodes: any[] = [];
  placed.forEach((p, i) => {
    const m = p.model;
    const attributes = {
      POSITION: accessor(m.positions, 'VEC3', 3, 34962, { min: m.min, max: m.max }),
      NORMAL: accessor(m.normals, 'VEC3', 3, 34962),
      TANGENT: accessor(m.tangents, 'VEC4', 4, 34962),
      TEXCOORD_0: accessor(m.uvs, 'VEC2', 2, 34962),
    };
    const indices = accessor(m.indices, 'SCALAR', 1, 34963);
    meshes.push({ name: `sculpture${i}`, primitives: [{ attributes, indices, material: matIndex.get(p.material) }] });
    nodes.push({ name: `sculpture${i}`, mesh: meshes.length - 1, translation: p.translation, rotation: [0, Math.sin(p.yaw / 2), 0, Math.cos(p.yaw / 2)] });
  });
  const json = {
    asset: { version: '2.0', generator: `Zorza.js bench ${GENERATOR_VERSION}` },
    scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, materials, textures: gltfTextures, images,
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    accessors, bufferViews, buffers: [{ byteLength: 0 }],
    ...(ktx2 ? { extensionsUsed: [BASISU], extensionsRequired: [BASISU] } : {}),
  };
  const binLength = offset + ((4 - (offset % 4)) % 4);
  json.buffers[0].byteLength = binLength;
  let jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunk = new Uint8Array(jsonBytes.length + jsonPad).fill(0x20);
  jsonChunk.set(jsonBytes);
  jsonBytes = jsonChunk;
  const total = 12 + 8 + jsonBytes.length + 8 + binLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jsonBytes.length, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  let o = 20 + jsonBytes.length;
  dv.setUint32(o, binLength, true); dv.setUint32(o + 4, 0x004e4942, true);
  o += 8;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function placedModels(): Placed[] {
  return Array.from({ length: LOAD_MODELS }, (_, k) => {
    const a = (k / LOAD_MODELS) * Math.PI * 2;
    return { model: sculpture(k), material: k >> 1, translation: [Math.sin(a) * LOAD_RING, 1.4, Math.cos(a) * LOAD_RING], yaw: a };
  });
}

export async function writeLoadScene(dir: string): Promise<{ combined: string; parts: string[]; groups: string[][] }> {
  await mkdir(dir, { recursive: true });
  const textures = MATERIAL_IDS.map(materialTextures);
  const placed = placedModels();
  const combined = join(dir, 'load.glb');
  await writeFile(combined, writeGlb(placed, textures, MATERIAL_IDS));
  const parts: string[] = [];
  for (let g = 0; g < 4; g++) {
    const file = join(dir, `load-part${g}.glb`);
    await writeFile(file, writeGlb(placed.slice(g * 2, g * 2 + 2), textures, [g]));
    parts.push(file);
  }
  return { combined, parts, groups: parts.map(p => [p]) };
}

export async function writeKtx2LoadScene(file: string, encode: (png: Uint8Array, texture: keyof MaterialTextures) => Promise<Uint8Array>): Promise<void> {
  const textures: MaterialTextures[] = [];
  for (const id of MATERIAL_IDS) {
    const { base, normal, orm } = materialTextures(id);
    textures.push({ base: await encode(base, 'base'), normal: await encode(normal, 'normal'), orm: await encode(orm, 'orm') });
  }
  await writeFile(file, writeGlb(placedModels(), textures, MATERIAL_IDS, true));
}
