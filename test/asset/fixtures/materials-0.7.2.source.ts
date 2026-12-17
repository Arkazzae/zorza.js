// The source of materials-0.7.2.bin, a pack written by the packer of the published zorzajs 0.7.2 (npm), kept unchanged
// so that the reader is tested on the material names of a 0.7 pack file (baseColorFactor, specular.factor,
// clearcoat.roughnessFactor, glass.transmissionFactor and the rest), which it turns into today's MaterialDesc. One
// quad a material: a translucent tinted base with an emissive strength and a placed colour texture, a coat, a
// specular layer and a glass. To remake the pack:
//
//   node test/asset/fixtures/materials-0.7.2.source.ts materials.glb
//   npm pack zorzajs@0.7.2 && tar xzf zorzajs-0.7.2.tgz
//   node --input-type=module -e "import { buildPack } from './package/dist/src/pack/build.js'; import fs from 'node:fs'; \
//     fs.writeFileSync('materials-0.7.2.bin', buildPack([{ file: 'materials.glb', bytes: new Uint8Array(fs.readFileSync('materials.glb')) }], { compress: [] }).bytes)"
//
// (the path is the 0.7.2 tarball's; the remake is done once and the .bin is kept byte for byte.)

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GltfBuilder } from '../../pack/fixtures.ts';
import { rgbaPng } from '../../pack/png-encode.ts';

/** A 8 × 8 RGBA PNG filled by `texel`. */
function png(texel: (x: number, y: number) => number[]): Uint8Array {
  const rgba = new Uint8Array(8 * 8 * 4);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) rgba.set(texel(x, y), (y * 8 + x) * 4);
  return rgbaPng(8, 8, rgba);
}

export function materialsGlb(): Uint8Array {
  const g = new GltfBuilder();
  const tex = (bytes: Uint8Array, name: string): number => g.texture(g.image(bytes, 'image/png', name));
  const base = tex(png((x, y) => [200, 120 + x * 8, 40 + y * 8, 255]), 'base');
  const coat = tex(png((x) => [x * 32, 0, 0, 255]), 'coat');
  const coatRoughness = tex(png((_, y) => [0, y * 32, 0, 255]), 'coatRoughness');
  const specular = tex(png((x, y) => [255, 255, 255, (x + y) * 16]), 'specular');
  const specularColor = tex(png((x) => [255, 128 + x * 8, 64, 255]), 'specularColor');
  const transmission = tex(png((x) => [x * 32, 0, 0, 255]), 'transmission');
  const thickness = tex(png((_, y) => [0, y * 32, 0, 255]), 'thickness');
  const materials = [
    {
      name: 'tinted', alphaMode: 'BLEND', emissiveFactor: [0.5, 0.25, 0.125], extensions: { KHR_materials_emissive_strength: { emissiveStrength: 4 } },
      pbrMetallicRoughness: {
        baseColorFactor: [0.8, 0.4, 0.2, 0.6], metallicFactor: 0.3, roughnessFactor: 0.7,
        baseColorTexture: { index: base, extensions: { KHR_texture_transform: { offset: [0.25, 0.5], scale: [2, 2] } } },
      },
    },
    {
      name: 'coat', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.2, 0.9, 1], metallicFactor: 0, roughnessFactor: 0.6 },
      extensions: {
        KHR_materials_clearcoat: {
          clearcoatFactor: 0.9, clearcoatRoughnessFactor: 0.15,
          clearcoatTexture: { index: coat }, clearcoatRoughnessTexture: { index: coatRoughness },
        },
      },
    },
    {
      name: 'specular', pbrMetallicRoughness: { baseColorFactor: [0.5, 0.5, 0.5, 1], metallicFactor: 0, roughnessFactor: 0.4 },
      extensions: {
        KHR_materials_specular: {
          specularFactor: 0.75, specularColorFactor: [1, 0.8, 0.6],
          specularTexture: { index: specular }, specularColorTexture: { index: specularColor },
        },
        KHR_materials_ior: { ior: 1.4 },
      },
    },
    {
      name: 'glass', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.05 },
      extensions: {
        KHR_materials_transmission: { transmissionFactor: 0.95, transmissionTexture: { index: transmission } },
        KHR_materials_volume: {
          thicknessFactor: 0.4, thicknessTexture: { index: thickness }, attenuationDistance: 1.5, attenuationColor: [0.55, 0.86, 0.98],
        },
        KHR_materials_ior: { ior: 1.5 },
      },
    },
  ];
  const nodes = materials.map((def, i) => {
    const material = g.material(def);
    const mesh = g.mesh({
      name: `quad${i}`,
      primitives: [{
        attributes: {
          POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
          TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2'),
        },
        indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }), material,
      }],
    });
    return g.node({ name: def.name, mesh, translation: [i * 2, 0, 0] });
  });
  g.json.extensionsUsed = [
    'KHR_materials_emissive_strength', 'KHR_texture_transform', 'KHR_materials_clearcoat', 'KHR_materials_specular', 'KHR_materials_ior',
    'KHR_materials_transmission', 'KHR_materials_volume',
  ];
  g.scene(nodes);
  return g.glb();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) writeFileSync(process.argv[2] ?? 'materials.glb', materialsGlb());
