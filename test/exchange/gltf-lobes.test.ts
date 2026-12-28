// The KHR lobes of a material through exportGltf and back through the packer: factors, textures channel by channel,
// their one placement, and the tangents anisotropy turns from. Expected values are the input's; factors may differ by
// float32 rounding.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { openPack } from '../../src/asset/pack-reader.ts';
import { exportGltf, gltfInputFromContent } from '../../src/exchange/index.ts';
import type { GltfExportInput } from '../../src/exchange/index.ts';
import { buildPack } from '../../src/pack/index.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import type { MaterialDesc, NamedContent } from '../../src/scene-contract/content-types.ts';
import { cube, pixels } from './gltf-fixture.ts';
import { readGlb, validate } from './gltf-validate.ts';

// Every channel of every texture differs, so a swapped channel or texture shows.
const IMAGES = [
  { name: 'tint', usage: 'color', rgba: [200, 100, 50, 77] },
  { name: 'soft', usage: 'orm', rgba: [1, 2, 3, 191] },
  { name: 'matte', usage: 'orm', rgba: [90, 4, 5, 255] },
  { name: 'film', usage: 'orm', rgba: [180, 6, 7, 255] },
  { name: 'depth', usage: 'orm', rgba: [8, 60, 9, 255] },
  { name: 'brush', usage: 'orm', rgba: [220, 130, 210, 255] },
] as const;

const PLACEMENT = [2, 0, 0, 3, 0.25, 0.5];
const material: MaterialDesc = {
  name: 'all',
  sheen: { color: [1, 0.5, 0.25], roughness: 0.5, colorTexture: 0, roughnessTexture: 1, uv: PLACEMENT },
  diffuseRoughness: { roughness: 0.75, texture: 2, uv: PLACEMENT },
  iridescence: { strength: 0.625, ior: 1.75, thicknessMinimum: 150, thicknessMaximum: 550, strengthTexture: 3, thicknessTexture: 4, uv: PLACEMENT },
  anisotropy: { strength: 0.875, rotation: 1.25, texture: 5, uv: PLACEMENT },
};

const content = (m: MaterialDesc): NamedContent => ({
  meshes: [cube('c')], materials: [m], statics: [{ mesh: 0 }],
  textures: IMAGES.map((t) => ({ name: t.name, usage: t.usage, image: pixels(t.rgba) })),
});

const near = (actual: ArrayLike<number> | undefined, expected: ArrayLike<number>, what: string): void => {
  assert.equal(actual?.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual![i] - expected[i]) <= 1e-6, `${what}[${i}]: ${actual![i]} is not ${expected[i]}`);
};

test('the four lobes and their textures come back through the packer', async () => {
  const out = exportGltf(gltfInputFromContent(content(material)));
  assert.deepEqual(out.losses, []);
  const glb = out.files[0].bytes;
  const asset = readGlb(glb);
  validate(asset);
  const { json } = asset;
  assert.deepEqual(json.extensionsUsed.filter((e: string) => e.startsWith('KHR_materials_')), [
    'KHR_materials_anisotropy', 'KHR_materials_diffuse_roughness', 'KHR_materials_iridescence', 'KHR_materials_sheen']);
  assert.ok(json.meshes[0].primitives[0].attributes.TANGENT !== undefined, 'anisotropy takes the tangents along');

  const built = buildPack([{ file: 'lobes.glb', bytes: glb }]);
  assert.deepEqual(built.warnings.filter((w) => /sheen|aniso|irides|diffuse|lobe/i.test(w)), []);
  const read = await (await openPack(built.bytes.slice().buffer)).content();
  const back = read.materials.find((m) => m.name === 'all')!;
  const { sheen, diffuseRoughness: diffuse, iridescence: film, anisotropy } = back;

  near(sheen!.color as number[], [1, 0.5, 0.25], 'sheen colour');
  near([sheen!.roughness!, diffuse!.roughness!], [0.5, 0.75], 'roughness');
  near([film!.strength!, film!.ior!, film!.thicknessMinimum!, film!.thicknessMaximum!], [0.625, 1.75, 150, 550], 'film');
  near([anisotropy!.strength!, anisotropy!.rotation!], [0.875, 1.25], 'anisotropy');

  const slots = [sheen!.colorTexture, sheen!.roughnessTexture, diffuse!.texture, film!.strengthTexture, film!.thicknessTexture, anisotropy!.texture];
  slots.forEach((index, k) => {
    const texture = read.textures![index!];
    assert.equal(texture.colorSpace, k === 0 ? 'srgb' : 'linear', IMAGES[k].name);
    const image = decodePngPixels(texture.bytes!, (data) => inflateSync(data));
    assert.deepEqual(Array.from(image.rgba.subarray(0, 4)), IMAGES[k].rgba, IMAGES[k].name);
  });
  // The packer may keep the placement on the material or write it into the vertices; the pack's table has the file's.
  const toc = (await openPack(built.bytes.slice().buffer)).toc.materials[0];
  for (const ref of [toc.sheen!.colorTexture!, toc.sheen!.roughnessTexture!, toc.diffuseRoughness!.texture!, toc.iridescence!.texture!,
    toc.iridescence!.thicknessTexture!, toc.anisotropy!.texture!]) {
    near([...ref.transform!.offset, ...ref.transform!.scale], [0.25, 0.5, 2, 3], 'placement');
  }
});

test('one texture serving two channels of a lobe stays one, and a hex sheen colour is written linear', async () => {
  const out = exportGltf(gltfInputFromContent(content({
    name: 'shared', sheen: { color: '#ff0000', colorTexture: 0, roughnessTexture: 0 }, iridescence: { strength: 1, strengthTexture: 3, thicknessTexture: 3 },
  })));
  assert.deepEqual(out.losses, []);
  const { json } = readGlb(out.files[0].bytes);
  const extensions = json.materials[0].extensions;
  assert.deepEqual(extensions.KHR_materials_sheen.sheenColorFactor, [1, 0, 0]);
  assert.equal(extensions.KHR_materials_sheen.sheenColorTexture.index, extensions.KHR_materials_sheen.sheenRoughnessTexture.index);
  assert.equal(extensions.KHR_materials_iridescence.iridescenceTexture.index, extensions.KHR_materials_iridescence.iridescenceThicknessTexture.index);
  assert.equal(json.images.length, 2);
});

test('a lobe that shows nothing is not written; one on an unlit material is listed', () => {
  const off = exportGltf(gltfInputFromContent(content({
    name: 'off', sheen: { color: [0, 0, 0], roughness: 1 }, diffuseRoughness: {}, iridescence: { ior: 2 }, anisotropy: { rotation: 1 },
  })));
  assert.deepEqual(off.losses, []);
  assert.equal(readGlb(off.files[0].bytes).json.materials[0].extensions, undefined);

  const unlit = exportGltf(gltfInputFromContent(content({ ...material, unlit: true })));
  assert.deepEqual(unlit.losses.map((l) => l.element).sort(),
    ["material 'all'.anisotropy", "material 'all'.diffuseRoughness", "material 'all'.iridescence", "material 'all'.sheen"]);
  assert.deepEqual(Object.keys(readGlb(unlit.files[0].bytes).json.materials[0].extensions), ['KHR_materials_unlit']);
});

test('anisotropy on a mesh without tangents is listed', () => {
  const mesh = cube('flat');
  // No tangents: the two octahedral words are zero in every vertex.
  const vertices = mesh.vertices.slice(), stride = vertices.length / mesh.vertexCount;
  for (let v = 0; v < mesh.vertexCount; v++) vertices.fill(0, v * stride + 12, v * stride + 16);
  const input: GltfExportInput = { nodes: [{ id: 0, mesh: 0 }], meshes: [{ ...mesh, vertices }], materials: [{ name: 'brushed', anisotropy: { strength: 1 } }] };
  assert.deepEqual(exportGltf(input).losses.map((l) => l.element), ["mesh 'flat'.tangents"]);
});
