// The level examples/stream-stretch-check streams: a wedge placed by four nodes of a model packed with
// PackInput.statics, one plain, one stretched, one mirrored and one of each, turned.
//
//   node tools/build.ts && node bench/gen/stream-stretch-check.ts dist/examples/stream-stretch-check
//
// writes level.bin there (the build prunes dist/, so write it after it).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

/** A .glb of a wedge (no mirror image of itself) with flat normals, one node for each placement. */
function wedgeGlb(): Uint8Array {
  const a = [-1, -0.8, 0.6], b = [1, -0.8, 0.6], c = [-1, 0.8, 0.6], d = [-1, -0.8, -0.6], e = [1, -0.8, -0.6], f = [-1, 0.8, -0.6];
  const faces = [[a, b, c], [e, d, f], [d, a, c], [d, c, f], [a, d, e], [a, e, b], [b, e, f], [b, f, c]];
  const positions: number[] = [], normals: number[] = [];
  for (const [p, q, r] of faces) {
    const u = q.map((v, k) => v - p[k]), v = r.map((w, k) => w - p[k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const length = Math.hypot(...n);
    for (const corner of [p, q, r]) {
      positions.push(...corner);
      normals.push(...n.map((x) => x / length));
    }
  }
  const bytes = new Float32Array([...positions, ...normals]);
  const count = positions.length / 3, half = bytes.byteLength / 2;
  const turn = [0, Math.sin(0.3), 0, Math.cos(0.3)];
  const nodes = [
    { mesh: 0, translation: [-4.5, 1.6, 0] },
    { mesh: 0, translation: [1, 1.6, 0], scale: [2.5, 1, 1] },
    { mesh: 0, translation: [-3, -1.6, 0], scale: [-1, 1, 1] },
    { mesh: 0, translation: [2, -1.6, 0], rotation: turn, scale: [-1.8, 1.3, 0.7] },
  ];
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes,
    materials: [{ name: 'wall', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.5, 0.3, 1], metallicFactor: 0, roughnessFactor: 0.6 } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: 'VEC3', min: [-1, -0.8, -0.6], max: [1, 0.8, 0.6] },
      { bufferView: 1, componentType: 5126, count, type: 'VEC3' },
    ],
    bufferViews: [{ buffer: 0, byteLength: half }, { buffer: 0, byteOffset: half, byteLength: half }],
    buffers: [{ byteLength: bytes.byteLength }],
  }));
  const jsonLength = Math.ceil(json.length / 4) * 4, total = 12 + 8 + jsonLength + 8 + bytes.byteLength;
  const out = new Uint8Array(total), view = new DataView(out.buffer);
  [0x46546c67, 2, total, jsonLength, 0x4e4f534a].forEach((word, i) => view.setUint32(i * 4, word, true));
  out.fill(32, 20, 20 + jsonLength);
  out.set(json, 20);
  view.setUint32(20 + jsonLength, bytes.byteLength, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  out.set(new Uint8Array(bytes.buffer), 28 + jsonLength);
  return out;
}

const out = process.argv[2] ?? 'dist/examples/stream-stretch-check';
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'level.bin'), buildPack([{ file: 'level.glb', bytes: wedgeGlb(), statics: () => ({ lightMask: 1 }) }], { codecs: nodeCodecs }).bytes);
