// A pack written by the published zorzajs 0.7.2 (fixtures/materials-0.7.2.bin, made from
// fixtures/materials-0.7.2.source.ts) keeps the material names of the 0.7 pack file: baseColorFactor, emissiveFactor,
// specular.factor and colorFactor, clearcoat.factor and roughnessFactor, glass.transmissionFactor and thicknessFactor.
// Today's reader turns each into the name MaterialDesc has now, every field of every group, and gives the content
// today's packer gives for the same model.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { materialsGlb } from './fixtures/materials-0.7.2.source.ts';

const PACK = new Uint8Array(readFileSync(new URL('./fixtures/materials-0.7.2.bin', import.meta.url)));

const near = (got: unknown, want: number[], what: string): void => {
  const a = Array.from(got as ArrayLike<number>);
  assert.ok(a.length === want.length && a.every((v, k) => Math.abs(v - want[k]!) < 1e-6), `${what}: [${a}] is not [${want}]`);
};
const num = (got: unknown, want: number, what: string): void => assert.ok(typeof got === 'number' && Math.abs(got - want) < 1e-6, `${what}: ${String(got)} is not ${want}`);
const texture = (got: unknown, what: string): void => assert.ok(Number.isInteger(got), `${what} is a texture index, not ${String(got)}`);

test('a 0.7.2 pack stores the old names, and the reader gives every material field its new name and value', async () => {
  const pack = await openPack(PACK);
  // The file is the 0.7 format: its TOC has the old names.
  const toc = pack.toc.materials as unknown as Record<string, unknown>[];
  assert.ok(toc.every((m) => 'baseColorFactor' in m && 'roughnessFactor' in m && !('color' in m)));
  const materials = (await pack.content()).materials as MaterialDesc[];
  const by = new Map(materials.map((m) => [m.name, m]));
  const tinted = by.get('tinted')!, coat = by.get('coat')!, specular = by.get('specular')!, glass = by.get('glass')!;
  // Base: three numbers and alpha apart; emissive with its strength folded in; roughness, metallic, the colour texture.
  near(tinted.color, [0.8, 0.4, 0.2], 'color');
  num(tinted.alpha, 0.6, 'alpha');
  assert.equal(tinted.alphaMode, 'blend');
  near(tinted.emissive, [2, 1, 0.5], 'emissive');
  num(tinted.roughness, 0.7, 'roughness');
  num(tinted.metallic, 0.3, 'metallic');
  texture(tinted.colorTexture, 'colorTexture');
  // Coat.
  num(coat.clearcoat?.strength, 0.9, 'clearcoat.strength');
  num(coat.clearcoat?.roughness, 0.15, 'clearcoat.roughness');
  texture(coat.clearcoat?.strengthTexture, 'clearcoat.strengthTexture');
  texture(coat.clearcoat?.roughnessTexture, 'clearcoat.roughnessTexture');
  // Specular.
  num(specular.specular?.strength, 0.75, 'specular.strength');
  near(specular.specular?.color, [1, 0.8, 0.6], 'specular.color');
  texture(specular.specular?.strengthTexture, 'specular.strengthTexture');
  texture(specular.specular?.colorTexture, 'specular.colorTexture');
  num(specular.ior, 1.4, 'ior');
  // Glass.
  num(glass.glass?.transmission, 0.95, 'glass.transmission');
  num(glass.glass?.thickness, 0.4, 'glass.thickness');
  num(glass.glass?.attenuationDistance, 1.5, 'glass.attenuationDistance');
  near(glass.glass?.attenuationColor, [0.55, 0.86, 0.98], 'glass.attenuationColor');
  texture(glass.glass?.transmissionTexture, 'glass.transmissionTexture');
  texture(glass.glass?.thicknessTexture, 'glass.thicknessTexture');
  // No old name is left anywhere in what the reader gives.
  const text = JSON.stringify(materials);
  for (const old of ['Factor', '"factor"', '"texture"', 'baseColor']) assert.ok(!text.includes(old), `the content holds ${old}`);
});

test('its materials are those today\'s packer gives for the same model', async () => {
  const legacy = (await (await openPack(PACK)).content()).materials;
  const today = (await (await openPack(buildPack([{ file: 'materials.glb', bytes: materialsGlb() }], { codecs: nodeCodecs, compress: [] }).bytes)).content()).materials;
  assert.deepEqual(legacy, today);
});
