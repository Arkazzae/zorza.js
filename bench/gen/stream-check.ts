// The tiles of examples/stream-check (RFC 24's outdoor grid on a GPU): an n × n grid of 20 m tiles, each its own pack
// with BC variants beside its images. A tile is a ground quad with a border image every tile shares (base colour) and
// an image of its own (emissive), and three posts of one mesh (instanced). The shared border has the same bytes in
// every pack, so packLevel gives it one sharing key and a streamed scene keeps one texture of it.
//
//   node tools/build.ts && node bench/gen/stream-check.ts dist/examples/stream-check
//
// writes tiles.json ({ size, tile, count }) and tiles/t<i>.bin there (the build prunes dist/, so write them after it).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '../../tools/bench/png.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

export const STREAM_GRID = 6;
export const STREAM_TILE = 20;
const IMAGE = 64;

function image(seed: number, border: boolean): Uint8Array {
  const rgba = new Uint8Array(IMAGE * IMAGE * 4);
  for (let y = 0; y < IMAGE; y++) for (let x = 0; x < IMAGE; x++) {
    const o = (y * IMAGE + x) * 4, edge = Math.min(x, y, IMAGE - 1 - x, IMAGE - 1 - y) < 6;
    rgba.set(border
      ? (edge ? [40, 40, 44, 255] : [120 + ((x >> 3) & 1) * 30, 140, 90, 255])
      : [(x * 4 + seed * 37) & 255, (y * 4 + seed * 53) & 255, (seed * 91) & 255, 255], o);
  }
  return new Uint8Array(encodePng({ width: IMAGE, height: IMAGE, rgba }));
}

/**
 * Tile k of the grid as a GLB: its ground and three posts, at the tile's origin; or, `far`, its coarse level: the
 * ground alone with the shared border and no image of its own (model `tile<k>-far`).
 */
export function tileGlb(k: number, far = false): Uint8Array {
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
  const T = STREAM_TILE;
  const images = [
    { name: 'border', mimeType: 'image/png', bufferView: view(image(0, true)) },
    ...(far ? [] : [{ name: `own${k}`, mimeType: 'image/png', bufferView: view(image(k + 1, false)) }]),
  ];
  const materials = [
    far ? { name: `ground${k}-far`, pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.8 } }
      : { name: `ground${k}`, pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.8 }, emissiveTexture: { index: 1 }, emissiveFactor: [0.2, 0.2, 0.2] },
    { name: 'post', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.5, 0.4, 1], metallicFactor: 0, roughnessFactor: 0.6 } },
  ];
  const ground = {
    name: `ground${k}`,
    primitives: [{
      attributes: {
        POSITION: accessor([0, 0, 0, T, 0, 0, T, 0, T, 0, 0, T], 'VEC3', 3, true),
        NORMAL: accessor([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 'VEC3', 3),
        TEXCOORD_0: accessor([0, 0, 1, 0, 1, 1, 0, 1], 'VEC2', 2),
      },
      indices: accessor([0, 2, 1, 0, 3, 2], 'SCALAR', 1), material: 0,
    }],
  };
  const post = {
    name: 'post',
    primitives: [{
      attributes: {
        POSITION: accessor([-0.2, 0, 0, 0.2, 0, 0, 0.2, 2, 0, -0.2, 2, 0], 'VEC3', 3, true),
        NORMAL: accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3', 3),
        TEXCOORD_0: accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2', 2),
      },
      indices: accessor([0, 1, 2, 0, 2, 3], 'SCALAR', 1), material: 1,
    }],
  };
  const nodes = [
    { name: 'ground', mesh: 0 },
    ...(far ? [] : [4, 10, 16].map((x, i) => ({ name: `post${i}`, mesh: 1, translation: [x, 0, 6 + 4 * i] }))),
  ];
  const json = {
    asset: { version: '2.0', generator: 'Zorza.js bench/gen/stream-check.ts', extras: { name: far ? `tile${k}-far` : `tile${k}` } },
    scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes: far ? [ground] : [ground, post], materials: far ? materials.slice(0, 1) : materials,
    textures: images.map((_, i) => ({ source: i, sampler: 0 })), images,
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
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

/** Every tile's pack: both its levels (models `tile<k>` and `tile<k>-far`), their images and their BC variants. */
export function tilePacks(n = STREAM_GRID): Uint8Array[] {
  return Array.from({ length: n * n }, (_, k) => buildPack([
    { file: `tile${k}.glb`, bytes: tileGlb(k) }, { file: `tile${k}-far.glb`, bytes: tileGlb(k, true) },
  ], { compress: ['bc'], codecs: nodeCodecs }).bytes);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node bench/gen/stream-check.ts <dir>');
    process.exit(2);
  }
  mkdirSync(join(dir, 'tiles'), { recursive: true });
  const packs = tilePacks();
  packs.forEach((bytes, k) => writeFileSync(join(dir, 'tiles', `t${k}.bin`), bytes));
  writeFileSync(join(dir, 'tiles.json'), JSON.stringify({ size: STREAM_GRID, tile: STREAM_TILE, count: packs.length }));
  console.log(`wrote ${packs.length} tile packs (${packs.reduce((n, b) => n + b.length, 0)} B) to ${dir}`);
}
