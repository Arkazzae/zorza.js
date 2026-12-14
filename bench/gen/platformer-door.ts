// The door of examples/platformer-room: a leaf hung on an empty hinge node, packed with the hinge selected
// (PackInput.nodes), so the game turns the leaf by posing the hinge's joint (docs/guides/attachments-and-anchors.md,
// selected nodes). The hinge stands at the doorway's left jamb; the leaf, a slab the doorway's width, reaches from it
// along +x. Model space is the room's: the game places the model at the origin.
//
//   node tools/build.ts && node bench/gen/platformer-door.ts dist/examples/platformer-room
//
// writes door.bin there (the build prunes dist/, so write it after the build).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { DOOR_HALF, DOOR_H, LEAF_T, WALL_Z } from '../../examples/platformer-room/room.ts';

/** The leaf's colour (linear). */
const LEAF_COLOR = [0.42, 0.25, 0.12, 1];

/** A box's 24 vertices (four a face, each face its own normal) from its min and max corners, and its 36 indices. */
function boxParts(min: number[], max: number[]): { positions: number[]; normals: number[]; indices: number[] } {
  const positions: number[] = [], normals: number[] = [], indices: number[] = [];
  const faces: [number, number, number][] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  for (const n of faces) {
    const a = n.findIndex((v) => v !== 0), b = (a + 1) % 3, c = (a + 2) % 3, s = n[a];
    const base = positions.length / 3;
    for (const [u, v] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const p = [0, 0, 0];
      p[a] = s > 0 ? max[a] : min[a];
      p[b] = u ? max[b] : min[b];
      p[c] = v ? max[c] : min[c];
      positions.push(...p); normals.push(...n);
    }
    // Counter-clockwise seen from outside: (b, c) is right-handed with +a, so flip the winding for −a.
    if (s > 0) indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    else indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  return { positions, normals, indices };
}

/** The door as a GLB: node 0 "Door" (the root, at the origin) holding node 1 "DoorHinge" (empty), which holds node 2 "Leaf". */
export function doorGlb(): Uint8Array {
  const leaf = boxParts([0, 0, -LEAF_T / 2], [2 * DOOR_HALF, DOOR_H, LEAF_T / 2]);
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
  const mesh = {
    name: 'leaf',
    primitives: [{ attributes: { POSITION: accessor(leaf.positions, 'VEC3', 3, true), NORMAL: accessor(leaf.normals, 'VEC3', 3) }, indices: accessor(leaf.indices, 'SCALAR', 1), material: 0 }],
  };
  const json = {
    asset: { version: '2.0', generator: 'Zorza.js bench/gen/platformer-door.ts', extras: { name: 'door' } },
    scene: 0, scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'Door', children: [1] },
      // The hinge at the left jamb, on the wall's centre line.
      { name: 'DoorHinge', translation: [-DOOR_HALF, 0, WALL_Z], children: [2] },
      { name: 'Leaf', mesh: 0 },
    ],
    meshes: [mesh],
    materials: [{ name: 'door', pbrMetallicRoughness: { baseColorFactor: LEAF_COLOR, metallicFactor: 0, roughnessFactor: 0.7 } }],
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

/** The door's pack, its hinge selected. */
export function doorPack(): Uint8Array {
  return buildPack([{ file: 'door.glb', bytes: doorGlb(), nodes: ['DoorHinge'] }], { codecs: nodeCodecs }).bytes;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node bench/gen/platformer-door.ts <dir>');
    process.exit(2);
  }
  const bytes = doorPack();
  writeFileSync(join(dir, 'door.bin'), bytes);
  console.log(`wrote the door pack (${bytes.length} B) to ${dir}`);
}
