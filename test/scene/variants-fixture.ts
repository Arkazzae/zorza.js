// A hand-made GLB of two models with three material variants, partly mapped: what zorzajs/variants switches.
//
// 'chair' has three primitives: a seat and legs that share the default material 'wood', and a cushion of 'cloth'.
//          oak                     night           gold
//   seat   —                       'ink'           'brass'
//   legs   —                       —               'brass'   (under night the legs stay wood; the seat does not)
//   cush.  —                       —               —
// 'ink' is blended and double-sided with a texture only it uses; 'brass' is a mask. 'lamp' has one primitive of
// 'wood2' that becomes 'glow' under night.

import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, tetra } from '../pack/fixtures.ts';
import { rgbaPng } from '../pack/png-encode.ts';

export const EXT = 'KHR_materials_variants';
export const NAMES = ['oak', 'night', 'gold'];

const png = (seed: number) => rgbaPng(8, 8, new Uint8Array(8 * 8 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * seed) & 255)));
export const mapped = (material: number, ...variants: number[]) => ({ material, variants });

export interface Parts { g: GltfBuilder; chair: any; lamp: any }

export function glbs(edit: (p: Parts) => void = () => {}): { chair: Uint8Array; lamp: Uint8Array } {
  const out = {} as { chair: Uint8Array; lamp: Uint8Array };
  for (const which of ['chair', 'lamp'] as const) {
    const g = new GltfBuilder();
    g.json.extensionsUsed = [EXT];
    g.json.extensions = { [EXT]: { variants: NAMES.map((name) => ({ name })) } };
    const textured = (name: string, seed: number, more: object = {}) => {
      const index = g.texture(g.image(png(seed), 'image/png', name));
      return g.material({ name, pbrMetallicRoughness: { baseColorTexture: { index } }, ...more });
    };
    const prim = (material: number, mappings?: object[], uvs?: number[]) => {
      const t = tetra([0, 1, 2, 3]);
      return {
        attributes: {
          POSITION: g.accessor(t.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(t.normals, 'VEC3'),
          TEXCOORD_0: g.accessor(uvs ?? t.uvs, 'VEC2'),
        },
        indices: g.accessor(t.indices, 'SCALAR', { componentType: 5123 }), material,
        ...(mappings ? { extensions: { [EXT]: { mappings } } } : {}),
      };
    };
    let parts: Parts;
    if (which === 'chair') {
      const wood = textured('wood', 3);
      const cloth = g.material({ name: 'cloth' });
      const ink = textured('ink', 5, { alphaMode: 'BLEND', doubleSided: true });
      const brass = g.material({ name: 'brass', alphaMode: 'MASK' });
      const mesh = g.mesh({ name: 'chair', primitives: [
        prim(wood, [mapped(ink, 1), mapped(brass, 2)]), prim(wood, [mapped(brass, 2)]), prim(cloth),
      ] });
      parts = { g, chair: g.json.meshes[mesh], lamp: null };
      g.scene([g.node({ name: 'chair', mesh })]);
    } else {
      const wood = textured('wood2', 7), glow = g.material({ name: 'glow', emissiveFactor: [1, 1, 0] });
      const mesh = g.mesh({ name: 'lamp', primitives: [prim(wood, [mapped(glow, 1)])] });
      parts = { g, chair: null, lamp: g.json.meshes[mesh] };
      g.scene([g.node({ name: 'lamp', mesh })]);
    }
    edit(parts);
    out[which] = g.glb();
  }
  return out;
}

export function packBytes(edit?: (p: Parts) => void, options: { sharedGeometry?: boolean; authored?: boolean } = {}): Uint8Array {
  const files = glbs(edit);
  return buildPack([
    { file: 'chair.glb', bytes: files.chair, ...options }, { file: 'lamp.glb', bytes: files.lamp, ...options },
  ], { codecs: nodeCodecs }).bytes;
}
