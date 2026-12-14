// The rooms of examples/rooms-check (RFC 24's room traversal on a GPU): a corridor of ROOMS rooms, each ROOM metres
// long, each its own pack with BC variants beside its images. A room's fine level is its floor (an image of its own),
// two walls and the frame of the door into it (an image every room shares, so a streamed scene keeps one texture of
// it across every room boundary); its coarse level (model room<k>-far) is the floor and the door frame alone.
//
//   node tools/build.ts && node bench/gen/rooms-check.ts dist/examples/rooms-check
//
// writes rooms.json ({ count, room, width }) and rooms/r<k>.bin there (the build prunes dist/, so write them after it).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '../../tools/bench/png.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

export const ROOMS = 8;
export const ROOM = 10;
export const WIDTH = 6;
const HEIGHT = 3, IMAGE = 64;

/** An image: the door's frame stripes (shared) or a room's floor tiles (its own). */
function image(k: number, door: boolean): Uint8Array {
  const rgba = new Uint8Array(IMAGE * IMAGE * 4);
  for (let y = 0; y < IMAGE; y++) for (let x = 0; x < IMAGE; x++) {
    const o = (y * IMAGE + x) * 4;
    rgba.set(door ? (((x >> 3) & 1) === 0 ? [150, 90, 40, 255] : [90, 50, 25, 255])
      : (((x >> 4) ^ (y >> 4)) & 1 ? [60 + k * 20, 120, 160 - k * 10, 255] : [200, 200, 190, 255]), o);
  }
  return new Uint8Array(encodePng({ width: IMAGE, height: IMAGE, rgba }));
}

interface Part { readonly name: string; readonly positions: number[]; readonly normal: [number, number, number]; readonly uvs: number[]; readonly material: number }

/** A quad from four corners (counter-clockwise seen from `normal`). */
const quad = (name: string, c: number[][], normal: [number, number, number], material: number): Part =>
  ({ name, positions: c.flat(), normal, uvs: [0, 0, 1, 0, 1, 1, 0, 1], material });

/** Room k as a GLB, its fine level or (`far`) its coarse one, at the room's origin (x = k · ROOM). */
export function roomGlb(k: number, far = false): Uint8Array {
  const x0 = k * ROOM, x1 = x0 + ROOM, w = WIDTH / 2;
  const parts: Part[] = [
    quad('floor', [[x0, 0, -w], [x0, 0, w], [x1, 0, w], [x1, 0, -w]], [0, 1, 0], 0),
    // The frame of the door into the room: a wall at x0 with a gap, as two jambs and a lintel.
    quad('jamb-a', [[x0, 0, -w], [x0, 0, -1], [x0, HEIGHT, -1], [x0, HEIGHT, -w]], [1, 0, 0], 1),
    quad('jamb-b', [[x0, 0, 1], [x0, 0, w], [x0, HEIGHT, w], [x0, HEIGHT, 1]], [1, 0, 0], 1),
    quad('lintel', [[x0, 2.2, -1], [x0, 2.2, 1], [x0, HEIGHT, 1], [x0, HEIGHT, -1]], [1, 0, 0], 1),
  ];
  if (!far) {
    parts.push(quad('wall-n', [[x0, 0, -w], [x0, HEIGHT, -w], [x1, HEIGHT, -w], [x1, 0, -w]], [0, 0, 1], 2));
    parts.push(quad('wall-s', [[x0, 0, w], [x1, 0, w], [x1, HEIGHT, w], [x0, HEIGHT, w]], [0, 0, -1], 2));
  }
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
    const indices = type === 'SCALAR', array = indices ? new Uint16Array(values) : new Float32Array(values);
    const extra: Record<string, number[]> = {};
    if (minMax) {
      extra.min = [0, 1, 2].map((c) => Math.min(...values.filter((_, i) => i % 3 === c)));
      extra.max = [0, 1, 2].map((c) => Math.max(...values.filter((_, i) => i % 3 === c)));
    }
    accessors.push({ bufferView: view(new Uint8Array(array.buffer)), componentType: indices ? 5123 : 5126, count: values.length / size, type, ...extra });
    return accessors.length - 1;
  };
  const meshes = parts.map((p) => ({
    name: p.name,
    primitives: [{
      attributes: {
        POSITION: accessor(p.positions, 'VEC3', 3, true), NORMAL: accessor([0, 1, 2, 3].flatMap(() => p.normal), 'VEC3', 3), TEXCOORD_0: accessor(p.uvs, 'VEC2', 2),
      },
      indices: accessor([0, 2, 1, 0, 3, 2], 'SCALAR', 1), material: p.material,
    }],
  }));
  const images = [
    { name: `floor${k}`, mimeType: 'image/png', bufferView: view(image(k, false)) },
    { name: 'door', mimeType: 'image/png', bufferView: view(image(0, true)) },
  ];
  const materials = [
    { name: `floor${k}${far ? '-far' : ''}`, pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.8 } },
    { name: `door${k}${far ? '-far' : ''}`, doubleSided: true, pbrMetallicRoughness: { baseColorTexture: { index: 1 }, metallicFactor: 0, roughnessFactor: 0.7 } },
    { name: `wall${k}`, doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [0.75, 0.72, 0.68, 1], metallicFactor: 0, roughnessFactor: 0.9 } },
  ];
  const json = {
    asset: { version: '2.0', generator: 'Zorza.js bench/gen/rooms-check.ts', extras: { name: far ? `room${k}-far` : `room${k}` } },
    scene: 0, scenes: [{ nodes: meshes.map((_, i) => i) }], nodes: meshes.map((m, i) => ({ name: m.name, mesh: i })), meshes,
    materials: far ? materials.slice(0, 2) : materials,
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

/** Every room's pack: both its levels, their images and their BC variants. */
export function roomPacks(n = ROOMS): Uint8Array[] {
  return Array.from({ length: n }, (_, k) => buildPack([
    { file: `room${k}.glb`, bytes: roomGlb(k) }, { file: `room${k}-far.glb`, bytes: roomGlb(k, true) },
  ], { compress: ['bc'], codecs: nodeCodecs }).bytes);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node bench/gen/rooms-check.ts <dir>');
    process.exit(2);
  }
  mkdirSync(join(dir, 'rooms'), { recursive: true });
  const packs = roomPacks();
  packs.forEach((bytes, k) => writeFileSync(join(dir, 'rooms', `r${k}.bin`), bytes));
  writeFileSync(join(dir, 'rooms.json'), JSON.stringify({ count: ROOMS, room: ROOM, width: WIDTH }));
  console.log(`wrote ${packs.length} room packs (${packs.reduce((n, b) => n + b.length, 0)} B) to ${dir}`);
}
