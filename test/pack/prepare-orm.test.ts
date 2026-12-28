import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareOrm } from '../../tools/pack/prepare-orm.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { bufferViewBytes, parseGlb, type GltfJson } from '../../src/pack/glb.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';
import { GltfBuilder } from './fixtures.ts';

function fixture(separate: boolean, edit?: (j: GltfJson) => void, width = 2): Uint8Array {
  const g = new GltfBuilder();
  const sampler = g.sampler({ wrapS: 33071, minFilter: 9729, magFilter: 9728 });
  function texture(w: number, colour: number[]) {
    const data = Uint8Array.from({ length: 4 * w * 2 }, (_, i) => colour[i % 4] + (i % 4 === 3 ? 0 : Math.floor(i / 4)));
    const bytes = encodeRgbaPng(w, 2, data, nodeCodecs.deflateRaw);
    return g.texture(g.image(bytes, 'image/png'), sampler);
  }
  const ao = texture(2, [13, 30, 60, 255]);
  const place = { texCoord: 1, extensions: { KHR_texture_transform: { offset: [0.25, 0.125], scale: [0.5, 0.75] } } };
  const mr = separate ? { ...place, index: texture(width, [90, 101, 190, 255]) } : undefined;
  const material = g.material({ name: 'paint', occlusionTexture: { ...place, index: ao, strength: 0.375 },
    pbrMetallicRoughness: { metallicFactor: 0.4, roughnessFactor: 0.7, metallicRoughnessTexture: mr } });
  g.material({ name: 'shared', pbrMetallicRoughness: { baseColorTexture: { index: ao } } });
  const attributes = {
    POSITION: g.accessor([-1,-1,0, 1,-1,0, 0,1,0], 'VEC3', { minMax: true }),
    NORMAL: g.accessor([0,0,1, 0,0,1, 0,0,1], 'VEC3'),
    TEXCOORD_0: g.accessor([0,1, 1,1, 0,0], 'VEC2'),
    TEXCOORD_1: g.accessor([0,0, 1,0, 0,1], 'VEC2'),
  };
  const indices = g.accessor([0,1,2], 'SCALAR', { componentType: 5123 });
  const mesh = g.mesh({ primitives: [{ attributes, material, indices }] });
  g.scene([g.node({ mesh })]);
  edit?.(g.json);
  return g.glb();
}

async function load(bytes: Uint8Array) {
  const r = buildPack([{ file: 'sample.glb', bytes }], { codecs: nodeCodecs });
  const pc = await (await openPack(r.bytes)).content();
  return { pc, material: pc.materials[pc.meshes[0].submeshes[0].material], toc: r.toc, warnings: [...r.warnings, ...pc.warnings] };
}

for (const separate of [false, true]) {
  test(separate ? 'merges separate AO and MR without changing the source' : 'fills unused G and B with white for AO alone', async () => {
    const input = fixture(separate);
    const original = parseGlb(input, 'before');
    const before = await load(input);
    // Unprepared, the packer merges the two compatible PNGs itself, and an occlusion map alone is bound on its own.
    assert.equal(before.material.occlusion === undefined, separate);
    assert.equal(before.material.occlusionStrength, 0.375);
    const { bytes, converted } = prepareOrm(input);
    assert.deepEqual(converted, [0]);
    const glb = parseGlb(bytes, 'after');
    const j = glb.json;
    const m = j.materials[0], mr = m.pbrMetallicRoughness.metallicRoughnessTexture;
    assert.equal(mr.index, m.occlusionTexture.index);
    assert.equal(mr.texCoord, 1);
    assert.deepEqual(mr.extensions, original.json.materials[0].occlusionTexture.extensions);
    assert.equal(j.textures[mr.index].sampler, 0);
    assert.deepEqual(j.materials[1], original.json.materials[1]);
    assert.deepEqual(j.textures.slice(0, -1), original.json.textures);
    assert.deepEqual(j.images.slice(0, -1), original.json.images);
    assert.deepEqual(Array.from(bufferViewBytes(glb, j.images[0].bufferView, 'original')),
      Array.from(bufferViewBytes(original, original.json.images[0].bufferView, 'original')));
    const loaded = await load(bytes);
    assert.ok(!loaded.warnings.some(w => /occlusion dropped|separate images/.test(w)));
    const mat = loaded.material;
    assert.equal(mat.occlusionStrength, 0.375);
    assert.equal(mat.metallic, 0.4);
    assert.equal(mat.roughness, 0.7);
    assert.equal(mat.sampler?.magFilter, 'nearest');
    assert.equal(mat.sampler?.addressModeU, 'clamp-to-edge');
    assert.ok(mat.ormTexture !== undefined);
    const image = loaded.pc.textures[mat.ormTexture];
    assert.equal(image.usage, 'orm');
    assert.ok(image.bytes);
    const { rgba } = decodePngPixels(image.bytes, nodeCodecs.inflate);
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(Array.from(rgba.slice(i * 4, i * 4 + 4)), [13 + i, separate ? 101 + i : 255, separate ? 190 + i : 255, 255]);
    }
    const packed = loaded.toc.materials.find(t => t.name === 'paint')!;
    assert.equal(packed.ormPacked, true);
    assert.equal(packed.occlusion?.texCoord, 1);
    assert.equal(packed.roughness?.texCoord, 1);
    assert.deepEqual(packed.occlusion?.transform, packed.roughness?.transform);
    assert.equal(prepareOrm(bytes).bytes, bytes);
  });
}

test('reuses one generated image and preserves unrelated animation and factors', () => {
  const input = fixture(false, j => {
    const copy = structuredClone(j.materials[0]);
    copy.occlusionTexture.strength = 0;
    j.materials.push(copy);
    j.animations = [{ channels: [{ target: { node: 0, path: 'translation' } }] }];
  });
  const result = prepareOrm(input);
  const j = parseGlb(result.bytes, 'after').json;
  assert.deepEqual(result.converted, [0, 2]);
  assert.equal(j.images.length, 2);
  assert.equal(j.materials[2].occlusionTexture.strength, 0);
  assert.deepEqual(j.animations, parseGlb(input, 'before').json.animations);
});

test('rejects incompatible sources explicitly', () => {
  const bad = (edit: (j: GltfJson) => void, message: RegExp) => assert.throws(() => prepareOrm(fixture(true, edit)), message);
  bad(j => { j.textures[1].sampler = undefined; }, /sampler/);
  bad(j => { j.materials[0].occlusionTexture.texCoord = 0; }, /UV/);
  bad(j => { j.materials[0].occlusionTexture.extensions = {}; }, /transform/);
  bad(j => { j.images[0].mimeType = 'image/jpeg'; }, /embedded PNG/);
  bad(j => { j.textures[0].extensions = { KHR_texture_basisu: { source: 0 } }; }, /Compressed/);
  bad(j => { j.bufferViews[0].extensions = { EXT_meshopt_compression: {} }; }, /Compressed/);
  bad(j => { j.bufferViews[0].byteLength -= 1; }, /PNG/);
  bad(j => { j.animations = [{ channels: [{ target: { extensions: { KHR_animation_pointer: {
    pointer: '/materials/0/pbrMetallicRoughness/metallicRoughnessTexture/extensions/KHR_texture_transform/offset',
  } } } }] }]; }, /Animated/);
  assert.throws(() => prepareOrm(fixture(true, undefined, 1)), /sizes differ/);
});

test('CLI refuses to overwrite a file and creates no output after an incompatible input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prepare-orm-'));
  try {
    const source = join(dir, 'source.glb'), output = join(dir, 'output.glb');
    const run = (destination = output) => spawnSync(process.execPath, ['tools/pack/prepare-orm.ts', source, destination], { encoding: 'utf8' });
    writeFileSync(source, fixture(true, undefined, 1));
    assert.match(run().stderr, /sizes differ/);
    assert.equal(existsSync(output), false);
    const bytes = fixture(false);
    writeFileSync(source, bytes);
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readFileSync(output), Buffer.from(prepareOrm(bytes).bytes));
    writeFileSync(output, 'keep');
    assert.match(run().stderr, /EEXIST/);
    assert.equal(readFileSync(output, 'utf8'), 'keep');
    assert.match(run(source).stderr, /EEXIST/);
    const alias = join(dir, 'alias.glb');
    linkSync(source, alias);
    assert.match(run(alias).stderr, /EEXIST/);
    assert.deepEqual(readFileSync(source), Buffer.from(bytes));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AO-only defaults survive GLB, pack and reader, including an omitted sampler', async () => {
  const input = fixture(false, j => {
    delete j.materials[0].pbrMetallicRoughness;
    j.materials[0].occlusionTexture = { index: 0 };
    delete j.textures[0].sampler;
  });
  const result = prepareOrm(input);
  const j = parseGlb(result.bytes, 'after').json;
  assert.equal(j.materials[0].occlusionTexture.strength, undefined);
  assert.equal(j.textures.at(-1).sampler, undefined);
  const { material } = await load(result.bytes);
  assert.equal(material.occlusionStrength, 1);
  assert.equal(material.roughness, 1);
  assert.equal(material.metallic, 1);
  assert.equal(material.sampler, undefined);
});

test('effective UV overrides and equivalent samplers can share one map', () => {
  const input = fixture(true, j => {
    const ao = j.materials[0].occlusionTexture;
    ao.texCoord = 0;
    ao.extensions.KHR_texture_transform.texCoord = 1;
    j.textures[1].sampler = j.samplers.push({ ...j.samplers[0], wrapT: 10497 }) - 1;
  });
  const result = prepareOrm(input);
  assert.deepEqual(result.converted, [0]);
  const m = parseGlb(result.bytes, 'after').json.materials[0];
  assert.equal(m.occlusionTexture.extensions.KHR_texture_transform.texCoord, 1);
  assert.equal(m.pbrMetallicRoughness.metallicRoughnessTexture.texCoord, 1);
});

test('rejects invalid strength, extended sources, incompatible slots and dangling input indices', () => {
  const bad = (edit: (j: GltfJson) => void, message: RegExp) => assert.throws(() => prepareOrm(fixture(false, edit)), message);
  for (const strength of [-0.01, 1.01, null, '1']) bad(j => { j.materials[0].occlusionTexture.strength = strength; }, /strength/);
  bad(j => { j.materials[0].occlusionTexture.extensions.EXT_unknown = {}; }, /extension/);
  bad(j => { j.textures[0].extensions = { EXT_texture_webp: { source: 0 } }; }, /extended/);
  bad(j => { j.samplers[0].wrapT = 99; }, /sampler/);
  bad(j => {
    j.textures.push({ source: 0 });
    j.materials[0].normalTexture = { index: 1 };
  }, /sampler on normalTexture/);
  bad(j => { j.materials[1].occlusionTexture = { index: 1 }; }, /Missing texture 1/);
  bad(j => { j.animations = [{ channels: [{ target: { extensions: { KHR_animation_pointer: {
    pointer: '/materials/0/occlusionTexture/strength',
  } } } }] }]; }, /Animated/);
});

test('appending ORM cannot resolve a missing base colour texture on a material without AO', () => {
  const input = fixture(false, j => {
    j.materials[1].pbrMetallicRoughness.baseColorTexture.index = j.textures.length;
  });
  assert.throws(() => prepareOrm(input), /Missing texture 1/);
});

test('appended ORM entries cannot satisfy unrelated texture, image or view references', () => {
  const bad = (edit: (j: GltfJson) => void, message: RegExp) => assert.throws(() => prepareOrm(fixture(false, edit)), message);
  bad(j => {
    j.materials[1].extensions = { KHR_materials_unlit: {} };
    j.materials[1].occlusionTexture = { index: j.textures.length };
  }, /Missing texture 1/);
  bad(j => {
    j.materials[1].extensions = { KHR_materials_clearcoat: { clearcoatNormalTexture: { index: j.textures.length } } };
  }, /Missing texture 1/);
  bad(j => {
    j.materials[1].normalTexture = { index: j.textures.push({ source: j.images.length }) - 1 };
  }, /Missing image 1/);
  bad(j => {
    const source = j.images.push({ mimeType: 'image/png', bufferView: j.bufferViews.length }) - 1;
    j.materials[1].emissiveTexture = { index: j.textures.push({ source }) - 1 };
  }, /Missing bufferView/);
  for (const name of ['EXT_texture_webp', 'KHR_texture_basisu']) {
    bad(j => {
      j.textures.push({ source: 0, extensions: { [name]: { source: j.images.length } } });
    }, /Missing image 1/);
  }
  bad(j => { j.accessors[0].bufferView = j.bufferViews.length; }, /Missing bufferView/);
  bad(j => { j.accessors[0].sparse = { indices: { bufferView: j.bufferViews.length } }; }, /Missing bufferView/);
  bad(j => {
    j.meshes[0].primitives[0].extensions = { KHR_draco_mesh_compression: { bufferView: j.bufferViews.length } };
  }, /Missing bufferView/);
});

test('unconverted slots keep their own samplers and may use extension-only image sources', () => {
  const input = fixture(false, j => {
    const source = j.images.push({ uri: 'other.webp' }) - 1;
    const index = j.textures.push({ extensions: { EXT_texture_webp: { source } } }) - 1;
    j.materials[1].normalTexture = { index };
    j.materials.push({ occlusionTexture: { index: 0 }, normalTexture: { index },
      pbrMetallicRoughness: { metallicRoughnessTexture: { index: 0 } } });
  });
  const result = prepareOrm(input);
  assert.deepEqual(result.converted, [0]);
  assert.deepEqual(parseGlb(result.bytes, 'after').json.materials.slice(1), parseGlb(input, 'before').json.materials.slice(1));
});

test('a corrupt PNG CRC and an oversized IHDR are refused before decompression', () => {
  for (const oversized of [false, true]) {
    const input = fixture(false);
    const glb = parseGlb(input, 'before');
    const data = bufferViewBytes(glb, glb.json.images[0].bufferView, 'PNG');
    if (oversized) data[16] = 1;
    else data[29] ^= 1;
    assert.throws(() => prepareOrm(input), oversized ? /pixel budget/ : /CRC/);
  }
});

test('two appended images have aligned views after an unaligned BIN and preserve all previous bytes', () => {
  const input = fixture(true, j => {
    j.materials[1] = { name: 'solo', occlusionTexture: { index: 1 } };
  });
  // The final accessor holds three uint16 indices, ending two bytes before the GLB padding.
  const before = parseGlb(input, 'before');
  assert.equal(before.buffers[0].length % 4, 2);
  const result = prepareOrm(input);
  assert.deepEqual(result.converted, [0, 1]);
  const after = parseGlb(result.bytes, 'after');
  const bin = after.buffers[0];
  assert.deepEqual(Array.from(bin.subarray(0, before.buffers[0].length)), Array.from(before.buffers[0]));
  let end = before.buffers[0].length;
  for (const image of after.json.images.slice(-2)) {
    const view = after.json.bufferViews[image.bufferView];
    assert.equal(view.byteOffset, Math.ceil(end / 4) * 4);
    assert.ok(bin.subarray(end, view.byteOffset).every(v => v === 0));
    const pixels = decodePngPixels(bufferViewBytes(after, image.bufferView, 'PNG'), nodeCodecs.inflate);
    assert.equal(pixels.rgba[0], image.name === 'ORM-0' ? 13 : 90);
    end = view.byteOffset + view.byteLength;
  }
  assert.equal(bin.length, end);
  assert.equal(result.bytes.length % 4, 0);
});
