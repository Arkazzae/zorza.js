// The compressed-texture example pack (plan-0.6.0 row "GPU-compressed textures in packs"): a masked leaf sheet in sRGB
// and a normal map from a height field, each on a row of quads that halve in size, so that one view samples the
// textures at mips 0 to 5. Packed with BC7/BC5 variants beside the images (foliage.bin), which a device with BC
// loads while any other loads the images, and without the images (foliage-lean.bin), which only a device with BC
// can load. Everything is computed here, so the files are the same on every run.
//
//   node bench/gen/compressed-pack.ts <dir>     writes foliage.glb, foliage.bin and foliage-lean.bin into <dir>
//
// The viewer draws a pack with scene=pack&file=<url>; after `node tools/build.ts`, write the files under dist/ to
// serve them (the build prunes dist/, so write them after it).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '../../tools/bench/png.ts';
import { buildPack, type PackResult } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

export const FOLIAGE_SIZE = 512;
/** Quad sides in metres along each row: each half the last, so each samples the next mip. */
export const FOLIAGE_QUADS = [1, 0.5, 0.25, 0.125, 0.0625, 0.03125];

/** A small deterministic generator (xorshift32). */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/**
 * The leaf sheet, RGBA8 sRGB: leaves (rotated ellipses with a midrib and a colour of their own) on alpha 0, with a
 * one-texel soft rim the material cuts at 0.5.
 */
export function leafSheet(size = FOLIAGE_SIZE): Uint8Array {
  const rand = rng(17), out = new Uint8Array(size * size * 4);
  const leaves = Array.from({ length: 14 }, () => ({
    x: (0.1 + rand() * 0.8) * size, y: (0.1 + rand() * 0.8) * size, a: (0.12 + rand() * 0.1) * size, b: (0.04 + rand() * 0.04) * size,
    angle: rand() * Math.PI, tint: [40 + rand() * 60, 110 + rand() * 80, 20 + rand() * 40],
  }));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let alpha = 0, colour = [0, 0, 0];
      for (const l of leaves) {
        const c = Math.cos(l.angle), s = Math.sin(l.angle), dx = x + 0.5 - l.x, dy = y + 0.5 - l.y;
        const u = (dx * c + dy * s) / l.a, v = (-dx * s + dy * c) / l.b, r = Math.hypot(u, v);
        // Coverage over a one-texel rim: the distance to the ellipse edge in texels, roughly.
        const cover = Math.min(1, Math.max(0, (1 - r) * l.b + 0.5));
        if (cover <= 0) continue;
        const vein = Math.abs(v) < 0.08 ? 0.75 : 1, shade = 0.8 + 0.2 * Math.cos(u * 9);
        colour = l.tint.map((t) => t * vein * shade);
        alpha = Math.max(alpha, cover);
      }
      out.set([...colour.map((c) => Math.round(c)), Math.round(alpha * 255)], (y * size + x) * 4);
    }
  }
  return out;
}

/** The normal map, RGBA8 linear (A 255): bumps and ridges of a height field, X and Y in R and G. */
export function normalMap(size = FOLIAGE_SIZE): Uint8Array {
  const rand = rng(29);
  const bumps = Array.from({ length: 40 }, () => ({ x: rand() * size, y: rand() * size, r: (0.02 + rand() * 0.06) * size, h: (rand() - 0.3) * 6 }));
  const height = (x: number, y: number): number => {
    let h = 2 * Math.sin((x / size) * Math.PI * 12) * Math.cos((y / size) * Math.PI * 4);
    for (const b of bumps) {
      const d2 = ((x - b.x) ** 2 + (y - b.y) ** 2) / (b.r * b.r);
      if (d2 < 9) h += b.h * Math.exp(-d2);
    }
    return h;
  };
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (height(x + 1, y) - height(x - 1, y)) / 2, dy = (height(x, y + 1) - height(x, y - 1)) / 2, len = Math.hypot(dx, dy, 1);
      out.set([-dx / len, -dy / len, 1 / len].map((c) => Math.round((c * 0.5 + 0.5) * 255)).concat(255), (y * size + x) * 4);
    }
  }
  return out;
}

/**
 * The GLB: a row of leaf quads (base colour, normal map, alpha cut at 0.5) above a row of white normal-mapped quads,
 * the textures `size` texels square (smaller ones for tests).
 */
export function foliageGlb(size = FOLIAGE_SIZE): Uint8Array {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const bufferViews: object[] = [], accessors: object[] = [];
  const view = (bytes: Uint8Array): number => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); offset += pad; }
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    chunks.push(bytes); offset += bytes.length;
    return bufferViews.length - 1;
  };
  const accessor = (values: number[], type: string, size: number, minMax = false): number => {
    const indices = type === 'SCALAR';
    const array = indices ? new Uint16Array(values) : new Float32Array(values);
    const extra: Record<string, number[]> = {};
    if (minMax) {
      extra.min = [0, 1, 2].map((c) => Math.min(...values.filter((_, i) => i % 3 === c)));
      extra.max = [0, 1, 2].map((c) => Math.max(...values.filter((_, i) => i % 3 === c)));
    }
    accessors.push({ bufferView: view(new Uint8Array(array.buffer)), componentType: indices ? 5123 : 5126, count: values.length / size, type, ...extra });
    return accessors.length - 1;
  };
  const png = (rgba: Uint8Array, alpha: boolean): Uint8Array => {
    if (alpha) return new Uint8Array(encodePng({ width: size, height: size, rgba }));
    const rgb = new Uint8Array(size * size * 3);
    for (let i = 0; i < size * size; i++) rgb.set(rgba.subarray(i * 4, i * 4 + 3), i * 3);
    return new Uint8Array(encodePng({ width: size, height: size, rgb }));
  };
  const images = [
    { name: 'leaf_sheet', mimeType: 'image/png', bufferView: view(png(leafSheet(size), true)) },
    { name: 'bark_normal', mimeType: 'image/png', bufferView: view(png(normalMap(size), false)) },
  ];
  const materials = [
    { name: 'leaves', alphaMode: 'MASK', alphaCutoff: 0.5, doubleSided: true, pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.7 }, normalTexture: { index: 1 } },
    { name: 'bumps', pbrMetallicRoughness: { baseColorFactor: [0.9, 0.9, 0.9, 1], metallicFactor: 0, roughnessFactor: 0.5 }, normalTexture: { index: 1 } },
  ];
  const meshes: object[] = [], nodes: object[] = [];
  materials.forEach((_, m) => {
    // One unit quad facing +Z, UVs top-left at (0, 0), and a tangent along +X.
    const attributes = {
      POSITION: accessor([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 'VEC3', 3, true),
      NORMAL: accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3', 3),
      TANGENT: accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4', 4),
      TEXCOORD_0: accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2', 2),
    };
    meshes.push({ name: materials[m].name, primitives: [{ attributes, indices: accessor([0, 1, 2, 0, 2, 3], 'SCALAR', 1), material: m }] });
    let x = 0;
    FOLIAGE_QUADS.forEach((side, k) => {
      nodes.push({ name: `${materials[m].name}${k}`, mesh: m, translation: [x + side / 2, m === 0 ? 1.6 : 0.5, 0], scale: [side, side, side] });
      x += side + 0.1;
    });
  });
  const json = {
    asset: { version: '2.0', generator: 'Zorza.js bench/gen/compressed-pack.ts', extras: { name: 'foliage' } },
    scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, materials,
    textures: images.map((_, i) => ({ source: i, sampler: 0 })), images,
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
    accessors, bufferViews, buffers: [{ byteLength: 0 }],
  };
  const binLength = offset + ((4 - (offset % 4)) % 4);
  json.buffers[0].byteLength = binLength;
  const text = new TextEncoder().encode(JSON.stringify(json)), jsonLength = text.length + ((4 - (text.length % 4)) % 4);
  const out = new Uint8Array(12 + 8 + jsonLength + 8 + binLength), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, jsonLength, true); dv.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonLength); out.set(text, 20);
  let o = 20 + jsonLength;
  dv.setUint32(o, binLength, true); dv.setUint32(o + 4, 0x004e4942, true);
  o += 8;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** The two packs: variants beside the images, and variants alone. */
export function foliagePacks(glb = foliageGlb()): { fallback: PackResult; lean: PackResult } {
  const input = [{ file: 'foliage.glb', bytes: glb }];
  return { fallback: buildPack(input, { compress: ['bc'], codecs: nodeCodecs }), lean: buildPack(input, { compress: ['bc'], imageFallback: false, codecs: nodeCodecs }) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node bench/gen/compressed-pack.ts <dir>');
    process.exit(2);
  }
  mkdirSync(dir, { recursive: true });
  const glb = foliageGlb(), { fallback, lean } = foliagePacks(glb);
  for (const w of [...fallback.warnings, ...lean.warnings]) console.warn(`warning: ${w}`);
  writeFileSync(join(dir, 'foliage.glb'), glb);
  writeFileSync(join(dir, 'foliage.bin'), fallback.bytes);
  writeFileSync(join(dir, 'foliage-lean.bin'), lean.bytes);
  console.log(`wrote foliage.glb (${glb.length} B), foliage.bin (${fallback.bytes.length} B), foliage-lean.bin (${lean.bytes.length} B) to ${dir}`);
}
