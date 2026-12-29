// The first material of the states family in a scene, brought by an edit or a streamed level: a scene built with none
// takes a separate occlusion map, a height map, alpha to coverage and a depth state as createScene does. The edit's
// prepare loads the family, and the parameter array grows the family's regions past those the build had.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack, packLevel } from '../../src/asset/pack-reader.ts';
import { createEngine, type Engine, type MaterialDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { encodeRgbaPng } from '../../src/pack/png-write.ts';
import { buildPack } from '../../src/pack/build.ts';
import { fitStateMaps } from '../../src/render/lobes.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { MATERIAL_FLOATS } from '../../src/render/material-layout.ts';
import { createSceneStreamTarget } from '../../src/scene/stream-scene.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, material = 0) => buildMesh({ name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2], uvs: [0, 1, 1, 1, 1, 0], material });
const picture = (name: string, usage: 'color' | 'orm' = 'color') => ({ name, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(200) } });
const base: SceneContent = { meshes: [quad('ground')], statics: [{ mesh: 0 }], materials: [{ name: 'ground' }] };

/** The parameter regions each needs: REGION_STATES is 12, the occlusion block in it, the height map's numbers in the next. */
const STATES: readonly [what: string, material: Partial<MaterialDesc>, regions: number][] = [
  ['an occlusion map', { occlusion: { texture: 0, uv: [2, 0, 0, 3, 0.5, 0.25] } }, 13],
  ['a height map', { bump: { texture: 0, factor: 0.5 } }, 14],
  ['alpha to coverage', { alphaMode: 'mask', alphaCutoff: 0.5, alphaToCoverage: true }, 1],
  ['a depth state', { depthBias: 4 }, 1],
];

async function rig(backend: 'webgpu' | 'webgl2') {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = fake === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 32, maxCombinedTextureImageUnits: 64 }) : null;
  const engine: Engine = await createEngine(fake?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  let now = 0;
  const frame = (scene: Scene): void => engine.frame(scene, camera, now += 16);
  const finish = async <T>(scene: Scene, work: Promise<T>): Promise<T> => {
    let done = false;
    work.then(() => { done = true; }, () => { done = true; });
    for (let k = 0; k < 500 && !done; k++) {
      await new Promise((r) => setTimeout(r, 0));
      frame(scene);
    }
    assert.ok(done, 'settled');
    return work;
  };
  return {
    engine, frame, finish,
    misuse: (): string[] => fake?.misuse ?? gl!.misuse,
    close: (): void => { engine.destroy(); fake?.restore(); },
  };
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const [what, material, regions] of STATES) {
    test(`${backend}: an edit brings ${what} to a scene built without one`, async () => {
      const r = await rig(backend);
      try {
        const scene = await r.engine.createScene(base, { editable: true });
        r.frame(scene);
        const set = scene.internal.materials;
        const before = set.data.slice(0, MATERIAL_FLOATS);
        assert.equal(set.data.length, MATERIAL_FLOATS * set.count, 'the build has the parameters alone');
        const edit = scene.edit();
        const texture = edit.addTextures([picture('map', 'orm')]);
        const m = material.occlusion ? { ...material, occlusion: { ...material.occlusion, texture } }
          : material.bump ? { ...material, bump: { ...material.bump, texture } } : material;
        const at = edit.addMaterials([{ name: 'house', ...m }]);
        const mesh = edit.addMeshes([quad('house', at)]);
        edit.addStatics([{ mesh, position: [0.5, 0, -3] }]);
        await r.finish(scene, edit.commit());
        r.frame(scene);
        r.frame(scene);
        assert.equal(set.data.length, regions * MATERIAL_FLOATS * set.count);
        assert.deepEqual([...set.data.subarray(0, MATERIAL_FLOATS)], [...before], 'the ground stays as it was');
        // The slot the edit gave the material is the first past the ground's.
        const block = (region: number): number[] => [...set.data.subarray((region * set.count + 1) * MATERIAL_FLOATS, (region * set.count + 1) * MATERIAL_FLOATS + 8)];
        if (material.occlusion) assert.deepEqual(block(12).filter((_, k) => k < 6), [2, 0, 0, 3, 0.5, 0.25]);
        if (material.bump) assert.equal(block(13)[0], 0.5);
        assert.notEqual(set.features2Of[1], 0);
        assert.equal(r.engine.stats.lateCompiles, 0);
        assert.deepEqual(r.misuse(), []);
      } finally {
        r.close();
      }
    });
  }
}

const png = (c: readonly number[]): Uint8Array => encodeRgbaPng(2, 2, Uint8Array.from({ length: 16 }, (_, i) => c[i % 4]), nodeCodecs.deflateRaw);

/** A downloaded model's occlusion map: on TEXCOORD_1, without a metallic-roughness map, or with a sampler of its own. */
function pack(kind: 'uv1' | 'alone' | 'sampler'): Uint8Array {
  const g = new GltfBuilder();
  const repeat = g.sampler({}), clamp = g.sampler({ wrapS: 33071, wrapT: 33071 });
  const ao = g.texture(g.image(png([40, 1, 2, 255]), 'image/png'), kind === 'sampler' ? clamp : repeat);
  const mr = g.texture(g.image(png([3, 101, 190, 255]), 'image/png'), repeat);
  const material = g.material({
    name: 'house', occlusionTexture: { index: ao, ...(kind === 'uv1' ? { texCoord: 1 } : {}) },
    ...(kind === 'alone' ? {} : { pbrMetallicRoughness: { metallicRoughnessTexture: { index: mr } } }),
  });
  const attributes = {
    POSITION: g.accessor([-1, -1, 0, 1, -1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TEXCOORD_0: g.accessor([0, 1, 1, 1, 0, 0], 'VEC2'), TEXCOORD_1: g.accessor([0, 0, 1, 0, 0, 1], 'VEC2'),
  };
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes, material, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }) }] }) })]);
  return buildPack([{ file: 'house.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes;
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a streamed level with a separate occlusion map shows in a scene built without one`, async (t) => {
    const warned: string[] = [];
    t.mock.method(console, 'warn', (m: string) => warned.push(m));
    const r = await rig(backend);
    try {
      for (const kind of ['uv1', 'alone', 'sampler'] as const) {
        const scene = await r.engine.createScene(base, { editable: true });
        const target = createSceneStreamTarget(scene);
        const level = await packLevel(await openPack(pack(kind)), [{ model: 'house', position: [0, 0, -3] }]);
        // Node decodes no PNG: the pictures as texels.
        const textures = level.textures.map((x) => ({ name: x.name, usage: x.usage, image: { width: 2, height: 2, data: new Uint8Array(16).fill(128) } }));
        await r.finish(scene, target.show(0, 0, { ...level, textures }, -1, new AbortController().signal));
        r.frame(scene);
        const shown = target.placement(0)!;
        assert.equal(shown.staticCount, 1, kind);
        // The map on TEXCOORD_1 is dropped with its stream (bit 12 of the second word is the occlusion map's).
        assert.equal((scene.internal.materials.features2Of[1] & (1 << 12)) !== 0, kind !== 'uv1', kind);
        await r.finish(scene, target.hide(0, 0, new AbortController().signal));
        r.frame(scene);
        scene.destroy();
      }
      assert.equal(warned.filter((w) => /material 'house' is drawn without its occlusion map, which reads TEXCOORD_1/.test(w)).length, 1, warned.join('\n'));
      assert.equal(r.engine.stats.lateCompiles, 0);
      assert.deepEqual(r.misuse(), []);
    } finally {
      r.close();
    }
  });
}

test('an added material over the stage\'s textures loses its occlusion map, then its height map, and is named', (t) => {
  const warned: string[] = [];
  t.mock.method(console, 'warn', (m: string) => warned.push(m));
  const m = resolveMaterial({ name: 'wall', occlusion: { texture: 0 }, bump: { texture: 1, factor: 1 }, secondaryUv: ['occlusion'] }, 0);
  const count = (x: typeof m): number => 14 + (x.occlusion ? 1 : 0) + (x.bump ? 1 : 0);
  assert.equal(fitStateMaps([m], count, 16, 3)[0], m);
  const one = fitStateMaps([m], count, 15, 3)[0];
  assert.deepEqual([one.occlusion, one.bump !== undefined, one.secondaryUv], [undefined, true, undefined]);
  const none = fitStateMaps([m], count, 14, 3)[0];
  assert.deepEqual([none.bump, none.occlusion, none.secondaryUv], [undefined, undefined, undefined]);
  assert.match(warned[1], /material 3 \(wall\): drawn without its separate occlusion map and its height map/);
});
