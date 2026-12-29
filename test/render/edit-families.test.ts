// A scene edit that brings the first material of an optional family (coat, sheen, iridescence, anisotropy, diffuse
// roughness, specular, texture placements) to a scene built without one, on both backends. The edit loads the family's
// code and texts and grows the material parameter regions; a scene built with the material from the start is the oracle.
// The texts stay loaded for a process, so the order here matters: the failed loads first, then the first edit of each
// family, and only then the builds that load the same texts.
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';
import { MATERIAL_FLOATS } from '../../src/render/material-layout.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

/** Modules whose next import fails, as a download that did not arrive. */
const unreachable = new Set<string>();
registerHooks({
  resolve(specifier, context, next) {
    for (const name of unreachable) {
      if (!specifier.endsWith(name)) continue;
      unreachable.delete(name);
      throw new Error(`no answer for ${name}`);
    }
    return next(specifier, context);
  },
});

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});
const pixels = (name: string, usage: TextureDesc['usage']): TextureDesc => ({ name, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(200) } });
const TEXTURES = [pixels('colour', 'color'), pixels('data', 'orm'), pixels('bumps', 'normal'), pixels('glow', 'emissive')];
const BASE: MaterialDesc = { name: 'base', colorTexture: 0 };
const FAMILIES: Record<string, MaterialDesc> = {
  coat: { name: 'added', clearcoat: { strength: 1, roughness: 0.2, strengthTexture: 1 } },
  sheen: { name: 'added', sheen: { color: [1, 0.5, 0.2], roughness: 0.4, colorTexture: 0 } },
  iridescence: { name: 'added', iridescence: { strength: 0.8, strengthTexture: 1 } },
  anisotropy: { name: 'added', anisotropy: { strength: 0.6, rotation: 0.3 } },
  'diffuse roughness': { name: 'added', diffuseRoughness: { roughness: 0.7 } },
  specular: { name: 'added', specular: { strength: 0.5, color: [0.2, 0.9, 0.4], colorTexture: 0 } },
  'texture placements': { name: 'added', colorTexture: 0, ormTexture: 1, ormUv: [2, 0, 0, 2, 0.25, 0] },
  'a coat beside an occlusion map': { name: 'added', occlusion: { texture: 1 }, clearcoat: { strength: 1 } },
  // More maps than a stage of 16 takes: the lobes give up theirs before the states, as at createScene.
  'material with more maps than a stage takes': {
    name: 'added', colorTexture: 0, normalTexture: 2, ormTexture: 1, emissiveTexture: 3, emissive: [1, 1, 1],
    sheen: { color: [1, 1, 1], roughness: 0.5, colorTexture: 0, roughnessTexture: 1 }, diffuseRoughness: { roughness: 1, texture: 1 },
    iridescence: { strength: 1, strengthTexture: 1, thicknessTexture: 1 }, anisotropy: { strength: 0.5, texture: 1 },
    clearcoat: { strength: 1, strengthTexture: 1, roughnessTexture: 1 }, occlusion: { texture: 1 }, bump: { texture: 1, factor: 0.01 },
  },
};

const content = (materials: MaterialDesc[]): SceneContent => ({ meshes: [panel], textures: TEXTURES, materials, statics: [{ mesh: 0 }] });

type Backend = 'webgpu' | 'webgl2';

async function withEngine(backend: Backend, body: (engine: Engine, commit: (scene: Scene, material: MaterialDesc, during?: (edit: ReturnType<Scene['edit']>) => void) => Promise<void>) => Promise<void>): Promise<void> {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 32, maxCombinedTextureImageUnits: 64 }) : null;
  try {
    // The fake device names no limit, and a lobe material that does not fit a stage is drawn without its lobe.
    if (fake !== null) Object.assign((await navigator.gpu.requestAdapter())!.limits, { maxSampledTexturesPerShaderStage: 16 });
    const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high' });
    const camera = engine.createCamera();
    let now = 0;
    await body(engine, async (scene, material, during) => {
      const edit = scene.edit();
      const at = edit.addMaterials([material]);
      const mesh = edit.addMeshes([{ ...panel, name: `panel ${at}`, submeshes: panel.submeshes.map((s) => ({ ...s, material: at })) }]);
      edit.addStatics([{ mesh, position: [2, 0, 0] }]);
      let done = false;
      const commit = edit.commit().finally(() => { done = true; });
      commit.catch(() => {});
      during?.(edit);
      for (let k = 0; k < 400 && !done; k++) { await new Promise((r) => setTimeout(r, 1)); engine.frame(scene, camera, now += 16); }
      try {
        await commit;
      } catch (error) {
        edit.abort();
        throw error;
      }
      engine.frame(scene, camera, now += 16);
    });
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual((fake ?? gl)!.misuse, []);
  } finally {
    fake?.restore();
  }
}

/** The names, feature words and parameter block in every region of material slot 1. */
function added(scene: Scene): { name: string; words: number[]; blocks: number[][] } {
  const set = scene.internal.materials;
  const regions = set.data.length / (MATERIAL_FLOATS * set.count);
  const blocks = Array.from({ length: regions }, (_, k) => [...set.data.subarray((k * set.count + 1) * MATERIAL_FLOATS, (k * set.count + 2) * MATERIAL_FLOATS)]);
  // A set that grew for this material may have more regions than a build's: empty ones at the end say nothing.
  while (blocks.length > 0 && blocks[blocks.length - 1].every((v) => v === 0)) blocks.pop();
  return { name: set.names[1], words: [set.featuresOf[1], set.features2Of[1], set.alphaOf[1]], blocks };
}

for (const [backend, module, family] of [['webgpu', 'lobes.wgsl.ts', 'sheen'], ['webgpu', 'coat.wgsl.ts', 'coat'], ['webgl2', 'lobes.glsl.ts', 'sheen']] as const) {
  test(`${backend}: an edit whose ${module} does not arrive is refused and keeps nothing, and the next one asks again`, async () => {
    await withEngine(backend, async (engine, commit) => {
      const scene = await engine.createScene(content([BASE]), { editable: true });
      const before = scene.internal.materials.names.filter((n) => n !== '');
      unreachable.add(module);
      await assert.rejects(commit(scene, FAMILIES[family]), new RegExp(`no answer for ${module.replace(/\./g, '\\.')}`));
      assert.equal(unreachable.size, 0, 'the edit asked for it');
      assert.deepEqual(scene.internal.materials.names.filter((n) => n !== ''), before);
      await commit(scene, FAMILIES[family]);
      assert.equal(added(scene).name, 'added');
    });
  });
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: an edit aborted while a family loads keeps nothing, and the next edit publishes`, async () => {
    await withEngine(backend, async (engine, commit) => {
      const scene = await engine.createScene(content([BASE]), { editable: true });
      await assert.rejects(commit(scene, FAMILIES.iridescence, (edit) => edit.abort()), /abort/i);
      assert.equal(scene.internal.materials.names.filter((n) => n !== '').length, 1);
      await commit(scene, FAMILIES.iridescence);
      assert.equal(added(scene).name, 'added');
    });
  });
}

for (const [family, material] of Object.entries(FAMILIES)) {
  for (const backend of ['webgpu', 'webgl2'] as const) {
    test(`${backend}: an edit brings the first ${family} to a scene built without any, as a build has it`, async () => {
      await withEngine(backend, async (engine, commit) => {
        const scene = await engine.createScene(content([BASE]), { editable: true });
        await commit(scene, material);
        const fresh = await engine.createScene(content([BASE, material]), { editable: true });
        const want = added(fresh);
        assert.ok(want.words.some((w) => w !== 0) && want.blocks.length > 1, `the build draws the ${family}`);
        assert.deepEqual(added(scene), want);
        fresh.destroy();
      });
    });
  }
}
