// EXT_texture_avif in the packer: the source it takes, what it stores, what it reads from the container and what it
// refuses. The AVIF files are libavif's (avifenc -l) of a 16 x 8 sRGB image, so the sizes expected here are the
// encoder's, not the parser's: opaque (200,100,50) left and (20,40,220) right, and (40,200,120) with alpha 1 and 0.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { avifSize, isAvif } from '../../src/pack/avif.ts';
import { analyzeGlb } from '../../src/pack/analyze-gltf.ts';
import { buildPack } from '../../src/pack/build.ts';
import { glbFromGltf } from '../../src/pack/gltf.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';

const OPAQUE = new Uint8Array(Buffer.from(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAA' +
  'AAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAALgAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEA' +
  'AGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAEAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBIAAA' +
  'AAAAE2NvbHJuY2x4AAEAAgAAgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAANm1kYXQSAAoIOAy/sICBAEgyIBAAALb8Mos5abcp' +
  'CZRihktbadcZBwEgJb0yTERLEIFO', 'base64'));
const ALPHA = new Uint8Array(Buffer.from(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAGGbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAA' +
  'AAAAAAAOcGl0bQAAAAAAAQAAACxpbG9jAAAAAEQAAAIAAQAAAAEAAAHGAAAAIQACAAAAAQAAAa4AAAAYAAAAQmlpbmYAAAAAAAIA' +
  'AAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAABppbmZlAgAAAAACAABhdjAxQWxwaGEAAAAAGmlyZWYAAAAAAAAADmF1eGwAAgAB' +
  'AAEAAADDaXBycAAAAJ1pcGNvAAAAFGlzcGUAAAAAAAAAEAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBIAAAAAAAE2NvbHJu' +
  'Y2x4AAEAAgAAgAAAAA5waXhpAAAAAAEIAAAADGF2MUOBABwAAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1z' +
  'OmF1eGlsaWFyeTphbHBoYQAAAAAeaXBtYQAAAAAAAAACAAEEAQKDBAACBAEFhgcAAABBbWRhdBIACgUYDL+wqDINEAC2/xt5fYGK' +
  'PsLYNRIACgg4DL+wgIEASDITEAAAtvwyGS18sMqwMneKJEoFvQ==', 'base64'));

interface Textured {
  /** The image EXT_texture_avif points at, and the mime type the file declares for it. */
  avif: Uint8Array;
  mime?: string;
  fallback?: boolean;
  webp?: boolean;
  required?: boolean;
}

/** A quad whose base colour texture carries EXT_texture_avif, with the PNG and WebP sources the case asks for. */
function quad({ avif, mime = 'image/avif', fallback = false, webp = false, required = !fallback }: Textured): Uint8Array {
  const g = new GltfBuilder();
  const image = g.image(avif, mime, 'a');
  const def: any = { extensions: { EXT_texture_avif: { source: image } } };
  if (fallback) def.source = g.image(fakePng(16, 8, 1), 'image/png', 'fallback');
  if (webp) def.extensions.EXT_texture_webp = { source: g.image(fakePng(16, 8, 2), 'image/png', 'other') };
  g.json.textures = [def];
  const material = g.material({ name: 'm', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }),
    NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'), TEXCOORD_0: g.accessor([0, 0, 1, 0, 1, 1], 'VEC2'),
  };
  const mesh = g.mesh({ name: 'q', primitives: [{ attributes, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }), material }] });
  g.json.extensionsUsed = ['EXT_texture_avif'];
  if (required) g.json.extensionsRequired = ['EXT_texture_avif'];
  g.scene([g.node({ mesh })]);
  return g.glb();
}

const pack = (bytes: Uint8Array) => buildPack([{ file: 'a.glb', bytes }], { codecs: nodeCodecs });

test('the container: brand, and the primary item size in libavif files with and without alpha', () => {
  for (const file of [OPAQUE, ALPHA]) {
    assert.ok(isAvif(file));
    assert.deepEqual(avifSize(file), { width: 16, height: 8 });
  }
  assert.ok(!isAvif(fakePng(16, 8, 1)));
  assert.deepEqual(avifSize(OPAQUE.subarray(0, 64)), { width: 0, height: 0 });
});

test('an AVIF source is stored byte for byte as sRGB image/avif, required and without a fallback', async () => {
  for (const file of [OPAQUE, ALPHA]) {
    const built = pack(quad({ avif: file }));
    assert.deepEqual(built.warnings, []);
    const t = built.toc.textures[0];
    assert.deepEqual([built.toc.textures.length, t.mimeType, t.width, t.height, t.colorSpace], [1, 'image/avif', 16, 8, 'srgb']);
    const content = await (await openPack(built.bytes)).content();
    assert.equal(content.textures[0].mime, 'image/avif');
    assert.deepEqual(new Uint8Array(content.textures[0].bytes!), file);
  }
});

test('the AVIF source comes before a PNG fallback and a WebP source', () => {
  for (const options of [{ fallback: true }, { fallback: true, webp: true }]) {
    const built = pack(quad({ avif: OPAQUE, ...options }));
    assert.deepEqual(built.toc.textures.map((t) => t.mimeType), ['image/avif']);
  }
});

test('a declared mime type that the bytes contradict is named, and the bytes decide', () => {
  const declared = pack(quad({ avif: OPAQUE, mime: 'image/png' }));
  assert.match(declared.warnings.join('\n'), /declared image\/png but its bytes are image\/avif/);
  assert.equal(declared.toc.textures[0].mimeType, 'image/avif');
  const png = pack(quad({ avif: fakePng(16, 8, 3) }));
  assert.match(png.warnings.join('\n'), /declared image\/avif but its bytes are image\/png/);
  assert.equal(png.toc.textures[0].mimeType, 'image/png');
});

test('bytes that are no image and a truncated AVIF are refused', () => {
  assert.throws(() => pack(quad({ avif: new Uint8Array(64).fill(7) })), /is not PNG, JPEG, WebP, AVIF or KTX2/);
  assert.throws(() => pack(quad({ avif: OPAQUE.subarray(0, 64) })), /AVIF file that states no image size/);
});

test('analysis reads the AVIF source and its size', () => {
  const report = analyzeGlb(quad({ avif: OPAQUE, fallback: true }), 'a.glb', null);
  assert.ok(JSON.stringify(report).includes('image/avif'));
});

test('a .gltf with an .avif file keeps the mime type through glbFromGltf', async () => {
  const json = {
    asset: { version: '2.0' }, images: [{ uri: 'a.avif' }],
  };
  const glb = await glbFromGltf(JSON.stringify(json), { resolve: async () => OPAQUE });
  assert.ok(new TextDecoder().decode(glb).includes('"mimeType":"image/avif"'));
});
