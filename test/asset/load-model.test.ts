// Loaded models (src/asset/load-model.ts): loadModel picks a pack's model, and mergeModels puts models' content after a
// scene's own with their indices moved and their names prefixed, shares one loaded model between keys, and places
// statics of a model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadModel, type ModelSceneContent } from '../../src/asset/load-model.ts';
import { mergeModels, moveMaterialTextures } from '../../src/asset/merge-models.ts';
import type { LoadedModel } from '../../src/asset/loaded-model.ts';
import { openPack, type Pack } from '../../src/asset/pack-reader.ts';
import type { MaterialDesc, MeshDesc, StaticInstanceDesc } from '../../src/scene-contract/content-types.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, tetra } from '../pack/fixtures.ts';
import { rgbaPng } from '../pack/png-encode.ts';

const IMAGE = rgbaPng(8, 8, new Uint8Array(8 * 8 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 29) & 255)));

/** A model `name` of two source meshes: a hut with a textured material 'skin' and a roof with a plain one. */
function glb(name: string): Uint8Array {
  const g = new GltfBuilder();
  const tex = g.texture(g.image(IMAGE, 'image/png', `${name}-image`));
  const skin = g.material({ name: 'skin', pbrMetallicRoughness: { baseColorTexture: { index: tex } }, emissiveTexture: { index: tex }, emissiveFactor: [1, 1, 1] });
  const plain = g.material({ name: 'plain', pbrMetallicRoughness: { baseColorFactor: [0.6, 0.4, 0.2, 1] } });
  const t = tetra([0, 1, 2, 3]);
  const prim = (material: number) => ({
    attributes: { POSITION: g.accessor(t.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(t.normals, 'VEC3'), TEXCOORD_0: g.accessor(t.uvs, 'VEC2') },
    indices: g.accessor(t.indices, 'SCALAR', { componentType: 5123 }), material,
  });
  const hut = g.mesh({ name: 'hut', primitives: [prim(skin)] });
  const roof = g.mesh({ name: 'roof', primitives: [prim(plain)] });
  g.json.asset.extras = { name };
  g.scene([g.node({ name: 'hut', mesh: hut }), g.node({ name: 'roof', mesh: roof, translation: [0, 1, 0] })]);
  return g.glb();
}

const packBytes = (...names: string[]): Uint8Array => buildPack(names.map((n) => ({ file: `${n}.glb`, bytes: glb(n) })), { codecs: nodeCodecs }).bytes;

/** A loaded model over `pack` that counts the reads of its content. */
function loaded(pack: Pack, name: string, reads: { n: number }): LoadedModel {
  const counted = Object.create(pack) as Pack;
  counted.content = (...args: Parameters<Pack['content']>) => { reads.n++; return pack.content(...args); };
  return { name, pack: counted, warnings: [], events: [] };
}

const ownMesh: MeshDesc = {
  name: 'floor', layout: 'static', vertexCount: 3, vertices: new Uint8Array(3 * 24), indices: new Uint8Array(new Uint16Array([0, 1, 2]).buffer),
  indexFormat: 'uint16', aabbMin: [0, 0, 0], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 3, material: 0 }],
};

test('models go after the scene\'s own, indices moved, names prefixed, the default material kept at 0', async () => {
  const pack = await openPack(packBytes('house'));
  const reads = { n: 0 };
  const own = await pack.content();
  const house = loaded(pack, 'house', reads);
  const { content, models } = await mergeModels({ meshes: [ownMesh], models: { house, copy: house }, statics: [{ mesh: 0 }] }, {});
  assert.equal(reads.n, 1, 'one read for two keys of one loaded model');
  // No materials given: the scene's mesh keeps the default material at 0, the model's come after it.
  assert.equal(content.materials!.length, 1 + own.materials.length);
  assert.deepEqual(content.materials![0], {});
  assert.equal(content.meshes.length, 1 + own.meshes.length);
  assert.deepEqual(content.meshes.slice(1).map((m) => m.name).sort(), own.meshes.map(m => 'house/' + m.name).sort());
  assert.deepEqual(content.materials!.slice(1).map((m) => m.name).sort(), ['house/plain', 'house/skin']);
  assert.ok(content.textures!.every((t) => t.name!.startsWith('house/')));
  for (let i = 0; i < own.meshes.length; i++) {
    assert.equal(content.meshes[1 + i].submeshes[0].material, own.meshes[i].submeshes[0].material + 1);
  }
  const skin = content.materials!.find((m) => m.name === 'house/skin')!;
  const ownSkin = own.materials.find((m) => m.name === 'skin')!;
  assert.equal(skin.colorTexture, ownSkin.colorTexture! + 0, 'the scene has no textures of its own');
  assert.equal(models.length, 2);
  assert.equal(models[1].key, 'copy');
  assert.equal(models[1].owner, 'house');
  assert.ok(models[0].meshes === models[1].meshes || models[0].meshes.join() === models[1].meshes.join(), 'the second key shares the content');
  assert.deepEqual(content.statics, [{ mesh: 0 }]);
  assert.ok(!('models' in content));
});

test('a model getter is read once and the checked value is used after loading', async () => {
  const pack = await openPack(packBytes('house'));
  const reads = { n: 0 };
  let gets = 0;
  const models = { get house() { gets++; return loaded(pack, 'house', reads); } };
  const merged = await mergeModels({ models, statics: [{ model: 'house' }] }, {});
  assert.equal(gets, 1);
  assert.equal(reads.n, 1);
  assert.equal(merged.content.statics!.length, merged.models[0].meshes.length);
});

test('textures of the scene come first: a model\'s texture indices move past them', async () => {
  const pack = await openPack(packBytes('house'));
  const own = await pack.content();
  const scene: ModelSceneContent = {
    meshes: [ownMesh], materials: [{ name: 'floor' }, { name: 'wall' }],
    textures: [own.textures[0], own.textures[0]],
    models: { house: loaded(pack, 'house', { n: 0 }) },
  };
  const { content } = await mergeModels(scene, {});
  assert.deepEqual(content.materials!.slice(0, 2).map((m) => m.name), ['floor', 'wall']);
  const skin = content.materials!.find((m) => m.name === 'house/skin')!;
  const ownSkin = own.materials.find((m) => m.name === 'skin')!;
  assert.equal(skin.colorTexture, ownSkin.colorTexture! + 2);
  assert.equal(skin.emissiveTexture, ownSkin.emissiveTexture! + 2);
  assert.equal(content.textures!.length, 2 + own.textures.length);
});

test('every texture index of a material moves, nested ones and hook textures too', () => {
  const m: MaterialDesc = {
    name: 'all', colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 3,
    specular: { strengthTexture: 4, colorTexture: 5 }, clearcoat: { strengthTexture: 6, roughnessTexture: 7, normalTexture: 8 },
    glass: { transmission: 1, transmissionTexture: 9, thicknessTexture: 10 }, hookTextures: { dirt: 11 }, occlusion: { texture: 12 },
  };
  const moved = moveMaterialTextures(m, 100, 'x/all');
  // Every number under a key that names a texture, found by walking, not by the list the code keeps.
  const indices = (o: unknown, path = ''): [string, number][] => Object.entries(o as object).flatMap(([k, v]) => (
    typeof v === 'number' && (/Texture$|^texture$/.test(k) || path === 'hookTextures') ? [[`${path}.${k}`, v] as [string, number]]
      : v !== null && typeof v === 'object' && !ArrayBuffer.isView(v) ? indices(v, k) : []));
  const before = indices(m), after = new Map(indices(moved));
  assert.equal(before.length, 13);
  for (const [k, v] of before) assert.equal(after.get(k), v + 100, k);
  assert.equal(moved.name, 'x/all');
  assert.equal(m.specular!.strengthTexture, 4, 'the given material is left alone');
});

test('a static of a model places each of its meshes; a skinned or unknown model, or a bad entry, throws', async () => {
  const pack = await openPack(packBytes('house'));
  const house = loaded(pack, 'house', { n: 0 });
  const { content, models } = await mergeModels({ models: { house }, statics: [{ model: 'house', position: [1, 2, 3], scale: 2 }] }, {});
  assert.deepEqual(content.materials!.length, (await pack.content()).materials.length, 'no default material without meshes of its own');
  assert.deepEqual((content.statics as StaticInstanceDesc[]).map((s) => s.mesh).sort(), [...models[0].meshes].sort());
  for (const s of content.statics!) { assert.deepEqual(s.position, [1, 2, 3]); assert.equal(s.scale, 2); }
  await assert.rejects(mergeModels({ models: { house }, statics: [{ model: 'hose' }] }, {}), /names model 'hose'; the models are 'house'/);
  await assert.rejects(mergeModels({ statics: [{ model: 'house' }] }, {}), /the content has no models/);
  await assert.rejects(mergeModels({ models: { house: {} as LoadedModel } }, {}), /models.house is not a loaded model/);
  await assert.rejects(mergeModels({ models: { 'a/b': house } }, {}), /must be a name without a slash/);
  await assert.rejects(mergeModels({ models: { house }, statics: [{ model: 'house', materials: [0] } as never] }, {}), /takes no materials/);
  // A model with a clip is animated: a static would never move.
  const animated: LoadedModel = { ...house, pack: Object.assign(Object.create(pack) as Pack, {
    content: async (...a: Parameters<Pack['content']>) => {
      const c = await pack.content(...a);
      const e = c.models.get('house')!;
      c.models.set('house', { ...e, clips: [0] });
      return c;
    },
  }) };
  await assert.rejects(mergeModels({ models: { door: animated }, statics: [{ model: 'door' }] }, {}), /model 'door' is animated, and a static never moves; place it with scene.add\('door'\)/);
});

test('loadModel opens a pack and picks its model: by name, the only one, or it lists them', async () => {
  const bytes = { one: packBytes('house'), two: packBytes('house', 'barn') };
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const key = String(url).replace(/^.*\//, '').replace('.zpack', '') as keyof typeof bytes;
    return key in bytes ? new Response(bytes[key].slice()) : new Response('no', { status: 404 });
  }) as typeof fetch;
  try {
    const one = await loadModel('/m/one.zpack');
    assert.equal(one.name, 'house');
    assert.deepEqual(one.events, []);
    assert.deepEqual(one.warnings, []);
    const barn = await loadModel(new URL('http://x/m/two.zpack'), { name: 'barn' });
    assert.equal(barn.name, 'barn');
    await assert.rejects(loadModel('/m/two.zpack'), /holds 2 models \('house', 'barn'\); pick one with \{ name \}|holds 2 models \('barn', 'house'\)/);
    await assert.rejects(loadModel('/m/two.zpack', { name: 'shed' }), /has no model 'shed'; its models are/);
    await assert.rejects(loadModel('/m/none.zpack'), /404/);
  } finally {
    globalThis.fetch = real;
  }
});

test('a failed model choice stops the unfinished request without aborting the caller', async () => {
  const bytes = packBytes('house', 'barn');
  const { header } = await openPack(bytes);
  const caller = new AbortController();
  const real = globalThis.fetch;
  let stopped = 0;
  globalThis.fetch = async (_, init) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, header.tocOffset + header.tocLength));
      init?.signal?.addEventListener('abort', () => {
        stopped++;
        controller.error(init.signal?.reason);
      }, { once: true });
    },
    cancel() { stopped++; },
  }));
  try {
    await assert.rejects(loadModel('/two.zpack', { name: 'shed', init: { signal: caller.signal } }), /has no model/);
    assert.equal(stopped, 1);
    assert.ok(!caller.signal.aborted);
  } finally {
    globalThis.fetch = real;
    caller.abort();
  }
});
