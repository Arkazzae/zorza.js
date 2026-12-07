// The source of legacy-0.5.0.bin, a pack written by Zorza 0.5.0's packer, kept unchanged so that every later reader
// is tested on it: a textured quad (PNG base colour with an alpha mask, normal map, ORM) and a hatch whose flap a
// clip turns (rigid node animation, packed as a skeleton and a clip). To remake the pack:
//
//   node test/asset/fixtures/legacy-0.5.0.source.ts legacy.glb
//   git worktree add --detach ../v050 v0.5.0 && (cd ../v050 && node tools/pack.ts <path>/legacy.glb --out <path>/legacy-0.5.0.bin)

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GltfBuilder, tetra } from '../../pack/fixtures.ts';
import { encodeTestPng, rgbaPng } from '../../pack/png-encode.ts';

/** The base colour image: a colour ramp, alpha 255 inside a disc and 0 outside it. */
export function leafPixels(): Uint8Array {
  const out = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) out.set([40 + x * 12, 90 + y * 9, 60, (x - 7.5) ** 2 + (y - 7.5) ** 2 < 49 ? 255 : 0], (y * 16 + x) * 4);
  return out;
}

export function legacyGlb(): Uint8Array {
  const g = new GltfBuilder();
  const tex = (bytes: Uint8Array, name: string): { index: number } => ({ index: g.texture(g.image(bytes, 'image/png', name)) });
  const base = tex(rgbaPng(16, 16, leafPixels()), 'leaf');
  const normal = tex(encodeTestPng({ width: 8, height: 8, type: 2, depth: 8, pixel: (x, y) => [128 + x * 4, 128 - y * 4, 250] }), 'leaf_normal');
  const orm = tex(encodeTestPng({ width: 8, height: 8, type: 2, depth: 8, pixel: (x, y) => [255, 80 + y * 10, x * 30] }), 'leaf_orm');
  const material = g.material({
    name: 'leaf', alphaMode: 'MASK', alphaCutoff: 0.5,
    pbrMetallicRoughness: { baseColorTexture: base, metallicRoughnessTexture: orm }, normalTexture: normal, occlusionTexture: orm,
  });
  const quad = g.mesh({
    name: 'quad',
    primitives: [{
      attributes: {
        POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
        TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2'),
      },
      indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }), material,
    }],
  });
  const m = tetra([0, 1, 2, 3]);
  const hull = g.mesh({
    name: 'hull',
    primitives: [{ attributes: { POSITION: g.accessor(m.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(m.normals, 'VEC3') }, indices: g.accessor(m.indices, 'SCALAR', { componentType: 5123 }) }],
  });
  const leaf = g.node({ name: 'leaf', mesh: quad, translation: [-2, 0, 0] });
  const body = g.node({ name: 'body', mesh: hull });
  const flap = g.node({ name: 'flap', mesh: hull, translation: [4, 0, 0] });
  const times = g.accessor([0, 1], 'SCALAR', { minMax: true });
  g.animation({
    name: 'open',
    samplers: [{ input: times, output: g.accessor([0, 0, 0, 1, 0, 0, Math.SQRT1_2, Math.SQRT1_2], 'VEC4') }],
    channels: [{ sampler: 0, target: { node: flap, path: 'rotation' } }],
  });
  g.scene([leaf, body, flap]);
  return g.glb();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) writeFileSync(process.argv[2] ?? 'legacy.glb', legacyGlb());
