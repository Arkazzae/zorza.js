// The model of the check, written as JSON glTF: one "door" of three panels and two variants. Every material is unlit,
// so its pixels are its colour.
//
//            default      red                      holes
//   top      white        a red texture            an alpha-tested texture, clear on the left half
//   middle   white        —                        blue at half opacity, blended
//   bottom   white, its   yellow, double-sided     —
//            back to us
//
// Each variant changes something a draw cannot switch without a pipeline of its own: a texture, the alpha mode, the
// sidedness.

import { glbFromGltf } from '../../src/pack/index.ts';

/** A 16 × 16 PNG of one colour, its left column clear when `holes` is set. */
async function png(rgb: readonly number[], holes = false): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(16, 16), ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = `rgb(${rgb.join()})`;
  ctx.fillRect(holes ? 8 : 0, 0, holes ? 8 : 16, 16);
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
}

export async function doorGlb(): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const bufferViews: object[] = [], accessors: object[] = [];
  let length = 0;
  const view = (bytes: Uint8Array): number => {
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length });
    const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
    padded.set(bytes);
    chunks.push(padded);
    length += padded.length;
    return bufferViews.length - 1;
  };
  const accessor = (values: number[], type: string, size: number): number => {
    const count = values.length / size;
    const min = Array.from({ length: size }, (_, k) => Math.min(...values.filter((_, i) => i % size === k)));
    const max = Array.from({ length: size }, (_, k) => Math.max(...values.filter((_, i) => i % size === k)));
    accessors.push({ bufferView: view(new Uint8Array(new Float32Array(values).buffer)), componentType: 5126, count, type, min, max });
    return accessors.length - 1;
  };
  const panel = (y: number, material: number, mappings: object[], back = false): object => {
    const corners = [[0, 0], [1, 0], [1, 1], [0, 0], [1, 1], [0, 1]];
    if (back) corners.reverse();
    return {
      attributes: {
        POSITION: accessor(corners.flatMap(([u, v]) => [u - 0.5, y + (v - 0.5) * 0.6, 0]), 'VEC3', 3),
        NORMAL: accessor(corners.flatMap(() => [0, 0, 1]), 'VEC3', 3),
        TEXCOORD_0: accessor(corners.flatMap(([u, v]) => [u, 1 - v]), 'VEC2', 2),
      },
      material,
      extensions: { KHR_materials_variants: { mappings } },
    };
  };
  const unlit = (name: string, color: number[], more: object = {}, texture?: number) => ({
    name, ...more, extensions: { KHR_materials_unlit: {} },
    pbrMetallicRoughness: { baseColorFactor: color, ...(texture === undefined ? {} : { baseColorTexture: { index: texture } }) },
  });
  const images = [await png([255, 0, 0]), await png([0, 255, 0], true)].map((bytes) => ({ bufferView: view(bytes), mimeType: 'image/png' }));
  const meshes = [{ name: 'door', primitives: [
    panel(0.8, 0, [{ material: 1, variants: [0] }, { material: 2, variants: [1] }]),
    panel(0, 0, [{ material: 3, variants: [1] }]),
    panel(-0.8, 0, [{ material: 4, variants: [0] }], true),
  ] }];
  const json = {
    asset: { version: '2.0', extras: { name: 'door' } },
    extensionsUsed: ['KHR_materials_variants', 'KHR_materials_unlit'],
    extensions: { KHR_materials_variants: { variants: [{ name: 'red' }, { name: 'holes' }] } },
    materials: [
      unlit('white', [1, 1, 1, 1]),
      unlit('red', [1, 1, 1, 1], {}, 0),
      unlit('holes', [1, 1, 1, 1], { alphaMode: 'MASK' }, 1),
      unlit('veil', [0, 0, 1, 0.5], { alphaMode: 'BLEND' }),
      unlit('yellow', [1, 1, 0, 1], { doubleSided: true }),
    ],
    images, textures: [{ source: 0, sampler: 0 }, { source: 1, sampler: 0 }],
    samplers: [{ magFilter: 9728 }],
    meshes, accessors, bufferViews,
    buffers: [{ uri: 'door.bin', byteLength: length }],
    nodes: [{ name: 'door', mesh: 0 }], scene: 0, scenes: [{ nodes: [0] }],
  };
  const bytes = new Uint8Array(length);
  chunks.reduce((at, c) => (bytes.set(c, at), at + c.length), 0);
  return glbFromGltf(JSON.stringify(json), { resolve: () => bytes });
}
