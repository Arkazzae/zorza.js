// Packed tiles streamed into a scene: packLevel's records (encoded images, merged meshes, placed statics) through the
// edit target and the scene editor. Tiles packed apart share their border image; the scene keeps one texture of it
// per use while any tile drawing it stays, and none once they all go.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack, packLevel, type Pack } from '../../src/asset/pack-reader.ts';
import type { EditPlan } from '../../src/scene-contract/edit-plan.ts';
import { countReferences, ledgerFromContent } from '../../src/scene/edit-ledger.ts';
import { createEditQueue, createSceneEditor, publishEdits, type EditApplier } from '../../src/scene/edits.ts';
import { createEditStreamTarget, type StreamLevelContent } from '../../src/scene/stream-edits.ts';
import { foliageGlb } from '../../bench/gen/compressed-pack.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { rgbaPng } from '../pack/png-encode.ts';

const pixels = (salt: number): Uint8Array => new Uint8Array(8 * 8 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 13 + salt * 71) & 255));
const BORDER = rgbaPng(8, 8, pixels(1));

/** Tile k: a quad sampling the border as base colour and as ORM, and its own image as emissive. */
function tile(k: number): Uint8Array {
  const g = new GltfBuilder();
  const border = g.texture(g.image(BORDER, 'image/png', 'border')), own = g.texture(g.image(rgbaPng(8, 8, pixels(10 + k)), 'image/png', `own${k}`));
  const material = g.material({ name: `ground${k}`, pbrMetallicRoughness: { baseColorTexture: { index: border }, metallicRoughnessTexture: { index: border } }, emissiveTexture: { index: own }, emissiveFactor: [1, 1, 1] });
  const quad = g.mesh({
    name: `ground${k}`,
    primitives: [{
      attributes: {
        POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 'VEC3'),
        TEXCOORD_0: g.accessor([0, 0, 1, 0, 1, 1, 0, 1], 'VEC2'),
      },
      indices: g.accessor([0, 2, 1, 0, 3, 2], 'SCALAR', { componentType: 5123 }), material,
    }],
  });
  g.json.asset.extras = { name: `tile${k}` };
  g.scene([g.node({ name: 'ground', mesh: quad })]);
  return g.glb();
}

function scene() {
  const queue = createEditQueue(), published: EditPlan[] = [];
  const applier: EditApplier<EditPlan> = { prepare: (plan) => Promise.resolve(plan), publish: (p) => { published.push(p); }, discard: () => {} };
  const editor = createSceneEditor(queue, ledgerFromContent({ textures: [], materials: [{ name: 'ground' }], meshes: [], statics: [] }), applier);
  const settle = async (): Promise<void> => {
    for (let k = 0; k < 4; k++) {
      await new Promise((r) => setImmediate(r));
      publishEdits(queue);
    }
  };
  return { editor, published, settle };
}

const never = new AbortController().signal;

test('tiles packed apart stream in through the editor, sharing their border image, and leave nothing behind', async () => {
  const packs: Pack[] = await Promise.all([0, 1, 2, 3].map((k) => openPack(buildPack([{ file: `tile${k}.glb`, bytes: tile(k) }], { codecs: nodeCodecs }).bytes)));
  const levels: StreamLevelContent[] = await Promise.all(packs.map((p, k) => packLevel(p, [{ model: `tile${k}`, position: [(k % 2) * 10, 0, Math.floor(k / 2) * 10] }])));
  // Encoded images, as a pack gives them.
  assert.ok(levels[0].textures.every((t) => t.bytes !== undefined && t.mime === 'image/png'));
  const s = scene(), target = createEditStreamTarget(s.editor);
  // Tile 0 first, then the others together.
  const first = target.show(0, 0, levels[0], -1, never);
  await s.settle();
  await first;
  const rest = [1, 2, 3].map((k) => target.show(k, 0, levels[k], -1, never));
  await s.settle();
  await Promise.all(rest);
  const added = s.published.flatMap((p) => p.addTextures.descs.map((t) => `${t.name}:${t.usage}`)).sort();
  // The border once per use (colour, ORM) for all four tiles; each tile's own image once.
  assert.deepEqual(added, ['border:baseColor', 'border:orm', 'own0:emissive', 'own1:emissive', 'own2:emissive', 'own3:emissive']);
  const l = s.editor.published;
  assert.equal(l.statics.size, 4);
  const fresh = countReferences(l);
  assert.deepEqual([l.meshRefs, l.materialRefs, l.textureRefs], [fresh.meshRefs, fresh.materialRefs, fresh.textureRefs]);
  // Tile 0, which brought the border, goes: the border stays for the others.
  const border = target.placement(1)!.textures;
  const gone = target.hide(0, 0, never);
  await s.settle();
  await gone;
  for (const t of border) assert.ok(s.editor.published.textures[t], `texture ${t} stays`);
  // The rest go: nothing of the tiles is left.
  const all = [1, 2, 3].map((k) => target.hide(k, 0, never));
  await s.settle();
  await Promise.all(all);
  assert.deepEqual([s.editor.published.textures.filter(Boolean).length, s.editor.published.meshes.filter(Boolean).length, s.editor.published.statics.size], [0, 0, 0]);
  assert.equal(target.shared.size, 0);
});

test('the compressed-texture example pack streams in as a level: a masked leaf sheet and a normal map', async () => {
  const pack = await openPack(buildPack([{ file: 'foliage.glb', bytes: foliageGlb() }], { codecs: nodeCodecs }).bytes);
  const level = await packLevel(pack, [{ model: 'foliage', position: [0, 0, 0] }]);
  const s = scene(), target = createEditStreamTarget(s.editor);
  const shown = target.show(0, 0, level, -1, never);
  await s.settle();
  await shown;
  const l = s.editor.published, p = target.placement(0)!;
  assert.deepEqual(p.textures.map((t) => [l.textures[t]!.desc.name, l.textures[t]!.desc.usage]), [['leaf_sheet', 'baseColor'], ['bark_normal', 'normal']]);
  // Their images on the GPU: the leaf sheet as RGBA8, the normal map as R and G, each with its mip chain to 1 × 1.
  let chain = 0;
  for (let side = 512; side >= 1; side >>= 1) chain += side * side;
  assert.deepEqual(level.textureBytes, [chain * 4, chain * 2]);
  assert.equal(l.statics.size, level.statics.length);
  assert.equal(l.materials[p.materials[0]]!.desc.alphaMode, 'mask');
});

test('levels loaded as block-compressed variants stream in as them, shared by key and format, counted at their bytes', async () => {
  const packs = await Promise.all([0, 1].map((k) => openPack(buildPack([{ file: `tile${k}.glb`, bytes: tile(k) }], { compress: ['bc'], codecs: nodeCodecs }).bytes)));
  const [a, b] = await Promise.all(packs.map((p, k) => packLevel(p, [{ model: `tile${k}`, position: [k * 10, 0, 0] }], { compression: { bc: true } })));
  // Tile 1 again, where the device samples no BC: its images.
  const plain = await packLevel(packs[1], [{ model: 'tile1', position: [0, 0, 10] }]);
  const named = (l: typeof a): string[] => l.textures.map((t) => `${t.name}:${t.usage}:${t.compressed?.format ?? t.mime}`);
  assert.deepEqual(named(a).sort(), ['border:baseColor:bc7-rgba-unorm-srgb', 'border:orm:bc7-rgba-unorm', 'own0:emissive:bc7-rgba-unorm-srgb']);
  assert.deepEqual(named(plain).sort(), ['border:baseColor:image/png', 'border:orm:image/png', 'own1:emissive:image/png']);
  // A variant at its levels' bytes; an 8 × 8 image at its RGBA8 chain down to 1 × 1 (256 + 64 + 16 + 4).
  assert.deepEqual(a.textureBytes, a.textures.map((t) => t.compressed!.levels.reduce((n, l) => n + l.byteLength, 0)));
  assert.ok(a.textureBytes.every((n) => n > 0 && n < 340));
  assert.deepEqual(plain.textureBytes, [340, 340, 340]);

  const s = scene(), target = createEditStreamTarget(s.editor);
  const sum = (ns: readonly number[]): number => ns.reduce((n, x) => n + x, 0);
  const meshBytes = (l: typeof a): number => sum(l.meshes.map((m) => m.vertices.byteLength + m.indices.byteLength));
  assert.equal(target.uploadBytes(a), meshBytes(a) + sum(a.textureBytes));
  const first = target.show(0, 0, a, -1, never);
  await s.settle();
  await first;
  // Tile 1 claims the border variants tile 0 brought: its own image and its mesh upload. Its images do not match them.
  const own1 = b.textures.findIndex((t) => t.name === 'own1');
  assert.equal(target.uploadBytes(b), meshBytes(b) + b.textureBytes[own1]);
  assert.equal(target.uploadBytes(plain), meshBytes(plain) + 3 * 340);
  const rest = [target.show(1, 0, b, -1, never), target.show(2, 0, plain, -1, never)];
  await s.settle();
  await Promise.all(rest);
  const live = (): string[] => s.editor.published.textures.flatMap((t) => (t ? [`${t.desc.name}:${t.desc.usage}:${t.desc.compressed?.format ?? t.desc.mime}`] : [])).sort();
  assert.deepEqual(live(), [...named(a), 'own1:emissive:bc7-rgba-unorm-srgb', ...named(plain)].sort());
  // Tile 0 goes: the border variants stay for tile 1. Then tile 1: they go, and the images stay for the third region.
  for (const [region, left] of [[0, 6], [1, 3], [2, 0]] as const) {
    const gone = target.hide(region, 0, never);
    await s.settle();
    await gone;
    assert.equal(live().length, left, `after region ${region} goes`);
  }
  assert.deepEqual(live(), []);
});
