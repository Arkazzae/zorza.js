// What buildPack throws for inputs it cannot pack: a GlbError that names the file (docs/reference/api/packer.md), also
// for what only the writer's TOC check or a property read used to catch. The hostile-input review's cases
// (review-pack/errors.test.ts and container-headers.test.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PACK_MAX_TOC_BYTES, PACK_VERSION } from '../../src/asset/pack-format.ts';
import { buildPack, GlbError, PackError } from '../../src/pack/index.ts';
import { writePack } from '../../src/pack/writer.ts';
import { GltfBuilder } from './fixtures.ts';
import { encodeTestKtx2 } from './ktx2-encode.ts';
import { rgbaPng } from './png-encode.ts';

const tri = (g: GltfBuilder): number => g.mesh({ primitives: [{ attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3') } }] });
const refusal = (bytes: Uint8Array): unknown => { try { buildPack([{ file: 'f.glb', bytes }]); return 'packed'; } catch (e) { return e; } };

test('a node translated by 1e300 is refused as a GlbError naming the file, not by the TOC writer', () => {
  const g = new GltfBuilder();
  g.scene([g.node({ mesh: tri(g), translation: [0, 0, 1e300] })]);
  const e = refusal(g.glb());
  assert.ok(e instanceof GlbError && /f\.glb/.test(e.message), `got ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`);
  assert.equal(e.message, "f.glb: the model's bounds are not finite numbers; a node transform or a position is past the range of float32");
});

test('a texture variant 2^31 texels wide ends in a GlbError, not a bare PackError', () => {
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3'), nor = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'), uv = g.accessor([0, 0, 1, 0, 0, 1], 'VEC2');
  const material = g.material({ pbrMetallicRoughness: { baseColorTexture: { index: g.texture(g.image(rgbaPng(4, 4, new Uint8Array(64)), 'image/png', 'leaf')) } } });
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: pos, NORMAL: nor, TEXCOORD_0: uv }, material }] }) })]);
  const variant = encodeTestKtx2({ vkFormat: 146, width: 2 ** 31, height: 4, levels: [new Uint8Array(16)] });
  assert.throws(() => buildPack([{ file: 'x.glb', bytes: g.glb(), textureVariants: [{ image: 'leaf', file: 'big.ktx2', bytes: variant }] }]),
    (e: unknown) => e instanceof GlbError && /^x\.glb: /.test((e as Error).message), 'GlbError');
});

test('a primitive whose material index is [null] is refused with a message about the material, not a property read', () => {
  const g = new GltfBuilder();
  g.json.materials = [{ name: 'm' }];
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3') }, material: [null] }] }) })]);
  const e = refusal(g.glb());
  assert.ok(e instanceof GlbError, String(e));
  assert.doesNotMatch(e.message, /Cannot read properties/);
  assert.equal(e.message, 'f.glb: a primitive refers to missing material [null]');
});

test('a null texture entry is refused with a message about the texture, not a property read', () => {
  const g = new GltfBuilder();
  g.json.images = [{ uri: 'data:image/png;base64,' }];
  g.json.textures = [null];
  g.json.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3') }, material: 0 }] }) })]);
  const e = refusal(g.glb());
  assert.ok(e instanceof GlbError, String(e));
  assert.doesNotMatch(e.message, /Cannot read properties/);
  assert.match(e.message, /^f\.glb: .*texture 0 is not an object$/);
});

test('null entries elsewhere are refused by name: a scene, an image, a mesh, a sampler, an animation and its sampler', () => {
  const base = (edit: (g: GltfBuilder) => void): Uint8Array => {
    const g = new GltfBuilder();
    g.scene([g.node({ mesh: tri(g) })]);
    edit(g);
    return g.glb();
  };
  const cases: [string, (g: GltfBuilder) => void, RegExp][] = [
    ['scene', (g) => { g.json.scenes = [null]; }, /^f\.glb: scenes\[0\] is not an object$/],
    ['mesh', (g) => { g.json.meshes = [null]; }, /^f\.glb: meshes\[0\] has no primitives array$/],
    ['image', (g) => {
      g.json.images = [null];
      g.json.textures = [{ source: 0 }];
      g.json.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
      g.json.meshes[0].primitives[0].material = 0;
    }, /image 0 is not an object$/],
    ['texture sampler', (g) => {
      g.json.samplers = [null];
      g.json.images = [{ bufferView: g.bufferView(rgbaPng(4, 4, new Uint8Array(64))), mimeType: 'image/png' }];
      g.json.textures = [{ source: 0, sampler: 0 }];
      g.json.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
      g.json.meshes[0].primitives[0].material = 0;
    }, /samplers\[0\] is not an object$/],
    ['animation', (g) => { g.json.animations = [null]; }, /^f\.glb: animations\[0\] is not an object$/],
    ['animation sampler', (g) => {
      g.json.nodes.push({ name: 'lid', translation: [0, 1, 0], mesh: 0 });
      g.json.nodes[0].children = [1];
      g.json.animations = [{ channels: [{ sampler: 0, target: { node: 1, path: 'rotation' } }], samplers: [null] }];
    }, /^f\.glb: animations\[0\] \('animation0'\): sampler 0 is not an object$/],
  ];
  for (const [what, edit, message] of cases) {
    const e = refusal(base(edit));
    assert.ok(e instanceof GlbError && message.test(e.message), `${what}: ${String(e)}`);
  }
});

test('a directory larger than a reader opens is refused when the pack is written', () => {
  // One long string stands for the entries of some 46,000 authored nodes, at a fraction of their memory.
  const body = {
    format: 'zorza-pack' as const, version: PACK_VERSION, generator: 'x'.repeat(PACK_MAX_TOC_BYTES),
    models: [], meshes: [], materials: [], textures: [], skeletons: [], clips: [], nodes: [], lights: [], probes: [],
  };
  assert.throws(() => writePack([], body), (e) => e instanceof PackError && /a reader opens at most 67108864/.test(e.message));
});
