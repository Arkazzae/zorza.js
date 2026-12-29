// A glTF material part that 0.8.2's packer left out, read again by this version's: a game's unchanged code still makes its
// scene, with a hook on the material or with the model added by an edit. An occlusion map on TEXCOORD_1 is the one that
// brings the mesh a second UV set, which neither a hook nor an edit takes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack, placeModel } from '../../src/asset/pack-reader.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { buildPack } from '../../src/pack/build.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { rgbaPng } from '../pack/png-encode.ts';
import { installFakeWebGpu } from './fakes.ts';

// Node has no image decoder; the fake devices take any 4 x 4 one.
(globalThis as { createImageBitmap?: unknown }).createImageBitmap ??= async () => ({ width: 4, height: 4, close() {} });

const HOOK = { name: 'dim', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }' };
const LIGHTS = [{ kind: 'directional' as const, direction: [-0.4, -1, -0.3] as const, color: [1, 1, 1] as const, intensity: 3, castShadows: true }];
type Tex = (more?: object, size?: number) => object;
const shifted = { extensions: { KHR_texture_transform: { offset: [0.25, 0], scale: [2, 2] } } };

/** What goes on a glTF material on top of a colour map and a metallic-roughness map. */
const PARTS: Record<string, (tex: Tex) => Record<string, any>> = {
  'a separate occlusion image of another size': (tex) => ({ occlusionTexture: tex({}, 8) }),
  'occlusion on the second UV set': (tex) => ({ occlusionTexture: tex({ texCoord: 1 }) }),
  'occlusion in the metallic-roughness image, second UV set': (tex) => ({ occlusionTexture: { ...tex(), texCoord: 1 }, sameImage: true }),
  sheen: (tex) => ({ extensions: { KHR_materials_sheen: { sheenColorFactor: [1, 0.5, 0.2], sheenColorTexture: tex(), sheenRoughnessFactor: 0.5 } } }),
  iridescence: (tex) => ({ extensions: { KHR_materials_iridescence: { iridescenceFactor: 1, iridescenceThicknessTexture: tex() } } }),
  anisotropy: (tex) => ({ extensions: { KHR_materials_anisotropy: { anisotropyStrength: 0.7, anisotropyRotation: 0.4, anisotropyTexture: tex() } } }),
  'diffuse roughness': (tex) => ({ extensions: { KHR_materials_diffuse_roughness: { diffuseRoughnessFactor: 0.6, diffuseRoughnessTexture: tex() } } }),
  bump: (tex) => ({ extensions: { EXT_materials_bump: { bumpTexture: tex(), bumpFactor: 0.01 } } }),
  'sheen and anisotropy placed differently': (tex) => ({ extensions: {
    KHR_materials_sheen: { sheenColorFactor: [1, 0.5, 0.2], sheenColorTexture: tex(shifted), sheenRoughnessFactor: 0.5 },
    KHR_materials_anisotropy: { anisotropyStrength: 0.7, anisotropyTexture: tex() },
  } }),
  'every one of them': (tex) => ({ occlusionTexture: tex(), extensions: {
    KHR_materials_sheen: { sheenColorFactor: [1, 0.5, 0.2], sheenColorTexture: tex(), sheenRoughnessFactor: 0.5 },
    KHR_materials_iridescence: { iridescenceFactor: 1, iridescenceTexture: tex() }, KHR_materials_anisotropy: { anisotropyStrength: 0.7, anisotropyTexture: tex() },
    KHR_materials_diffuse_roughness: { diffuseRoughnessFactor: 0.6 }, EXT_materials_bump: { bumpTexture: tex(), bumpFactor: 0.01 },
  } }),
};
const SECOND_UV = ['occlusion on the second UV set', 'occlusion in the metallic-roughness image, second UV set'];

/** A one-triangle glb with both UV sets and the material part `part`, packed and read back. */
async function read(part: string): Promise<SceneContent> {
  const g = new GltfBuilder();
  let shade = 0;
  const tex: Tex = (more = {}, size = 4) => {
    const n = ++shade, pixels = Uint8Array.from({ length: size * size * 4 }, (_, i) => [n, 255 - n, 30, 255][i % 4]);
    return { index: g.texture(g.image(rgbaPng(size, size, pixels), 'image/png', `i${n}`)), ...more };
  };
  const { sameImage, ...own } = PARTS[part](tex);
  const mr = sameImage ? { index: own.occlusionTexture.index } : tex();
  const material = g.material({ name: 'm', pbrMetallicRoughness: { baseColorTexture: tex(), metallicRoughnessTexture: mr }, ...own });
  const attributes = {
    POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2'), TEXCOORD_1: g.accessor([0, 0, 0.5, 0, 0.5, 0.5], 'VEC2'),
  };
  const primitive = { attributes, indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }), material };
  g.scene([g.node({ name: 't', mesh: g.mesh({ name: 't', primitives: [primitive] }) })]);
  const built = buildPack([{ file: 'a.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  const content = await (await openPack(built.bytes)).content();
  return { ...content, statics: placeModel(content, 'a', [0, 0, 0]) };
}

/** `run` on a fresh engine of `backend`, with every warning it gave. */
async function withEngine(backend: 'webgpu' | 'webgl2', run: (engine: Engine) => Promise<void>): Promise<string[]> {
  const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
  const gpu = gl === null ? installFakeWebGpu() : null;
  if (gpu !== null) ((await navigator.gpu.requestAdapter())!.limits as unknown as Record<string, number>).maxSampledTexturesPerShaderStage = 16;
  const warnings: string[] = [], warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    const engine = await createEngine(gl !== null ? new FakeCanvas(gl.gl, 64, 64).canvas : gpu!.canvas, { backend, tier: 'high' });
    await run(engine);
    engine.destroy();
  } finally {
    console.warn = warn;
    gpu?.restore();
  }
  return warnings;
}

async function frames(engine: Engine, scene: Scene, until: () => boolean): Promise<void> {
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  for (let k = 0; k < 400 && !until(); k++) {
    engine.frame(scene, camera, 16 * k);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const editable = (engine: Engine, materials: MaterialDesc[] = []): Promise<Scene> => {
  const triangle = buildMesh({ name: 'q', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2] });
  return engine.createScene({ meshes: [triangle], materials: [{ name: 'plain' }, ...materials], statics: [{ mesh: 0 }], lights: LIGHTS }, { editable: true, maxInstances: 8, hooks: [HOOK] });
};

/** A description with its texture indices moved behind the scene's own. */
const moved = (v: any, first: number): any => (v === null || typeof v !== 'object' || Array.isArray(v) || ArrayBuffer.isView(v) ? v
  : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'number' && (k === 'texture' || k.endsWith('Texture')) ? x + first : moved(x, first)])));

async function committed(engine: Engine, scene: Scene, edit: ReturnType<Scene['edit']>): Promise<void> {
  let done = false, failure: unknown;
  const committing = edit.commit().then(() => { done = true; }, (error: unknown) => { failure = error; done = true; });
  await frames(engine, scene, () => done);
  assert.ok(done, 'the edit ends');
  await committing;
  if (failure !== undefined) throw failure;
}

/** Adds `content` to a scene of its own by an edit, as an editor adds a model it loaded. */
async function addByEdit(engine: Engine, content: SceneContent): Promise<void> {
  const scene = await editable(engine);
  const edit = scene.edit(), first = content.textures!.length > 0 ? edit.addTextures(content.textures!) : 0;
  const material = edit.addMaterials(content.materials!.map((m) => moved(m, first)));
  const mesh = edit.addMeshes(content.meshes!.map((m) => ({ ...m, submeshes: m.submeshes.map((s) => ({ ...s, material: (s.material as number) + material })) })));
  edit.addStatics(content.statics!.map((s) => ({ ...s, mesh: (s.mesh as number) + mesh, materials: s.materials?.map((m) => (m as number) + material) })));
  await committed(engine, scene, edit);
}

const onSubmeshes = (content: SceneContent, material: number) => content.meshes!.map((m) => ({ ...m, submeshes: m.submeshes.map((s) => ({ ...s, material })) }));

const hooked = (content: SceneContent): SceneContent => ({ ...content, materials: content.materials!.map((m) => ({ ...m, hook: 'dim' })), lights: LIGHTS });

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const part of Object.keys(PARTS)) {
    test(`${backend}: a hook on the material of a model with ${part} draws`, async () => {
      const content = await read(part);
      await withEngine(backend, async (engine) => {
        const scene = await engine.createScene(hooked(content), { hooks: [HOOK] });
        let drawn = 0;
        await frames(engine, scene, () => drawn++ > 1);
      });
    });
  }

  for (const part of SECOND_UV) {
    test(`${backend}: an edit adds a model with ${part}, without the map, and says so`, async () => {
      const content = await read(part);
      assert.ok(content.meshes![0].secondaryUv, 'the pack\'s mesh holds its second set');
      const warnings = await withEngine(backend, (engine) => addByEdit(engine, content));
      const said = warnings.filter((w) => w.includes('drawn without'));
      assert.equal(said.length, 1, said.join('\n'));
      assert.match(said[0], /material 'm' is drawn without its occlusion map, which reads TEXCOORD_1/);
      assert.ok(content.meshes![0].secondaryUv && content.materials![0].occlusion, 'the game\'s objects are left as they were');
    });
  }

  // A game that puts a material of its own on the model's mesh: it never had the occlusion map.
  const own: MaterialDesc = { name: 'own', hook: 'dim' };
  const OWN: Record<string, (content: SceneContent) => SceneContent> = {
    'its statics\' override': (c) => ({ ...c, materials: [...c.materials!, own], statics: c.statics!.map((s) => ({ ...s, materials: [c.materials!.length] })) }),
    'the submesh': (c) => ({ ...c, materials: [...c.materials!, own], meshes: onSubmeshes(c, c.materials!.length) }),
    'the submesh, the model\'s material left out': (c) => ({ ...c, materials: [own], textures: [] }),
  };
  for (const [where, give] of Object.entries(OWN)) {
    test(`${backend}: createScene draws a model under the game's own hooked material on ${where}`, async () => {
      const content = give(await read(SECOND_UV[0]));
      await withEngine(backend, async (engine) => {
        const scene = await engine.createScene({ ...content, lights: LIGHTS }, { hooks: [HOOK] });
        let drawn = 0;
        await frames(engine, scene, () => drawn++ > 1);
      });
      assert.ok(content.meshes![0].secondaryUv, 'the game\'s objects are left as they were');
    });
  }

  test(`${backend}: an edit adds a model under the game's own plain material`, async () => {
    const content = await read(SECOND_UV[0]);
    const plain: SceneContent = { ...content, textures: [], materials: [{ name: 'own' }] };
    await withEngine(backend, (engine) => addByEdit(engine, plain));
  });

  for (const [name, build] of Object.entries({ 'createScene\'s own material': 'scene', 'a material of an earlier edit': 'edit' } as const)) {
    test(`${backend}: a mesh an edit adds goes on ${name}`, async () => {
      const content = await read(SECOND_UV[0]);
      await withEngine(backend, async (engine) => {
        const scene = await editable(engine, [{ name: 'own', hook: 'dim' }]);
        let material = 1;
        if (build === 'edit') {
          const first = scene.edit(), textures = first.addTextures(content.textures!);
          material = first.addMaterials(content.materials!.map((m) => ({ ...moved(m, textures), hook: 'dim' })));
          await committed(engine, scene, first);
        }
        const second = scene.edit();
        const mesh = second.addMeshes(content.meshes!.map((m) => ({ ...m, submeshes: m.submeshes.map((s) => ({ ...s, material })) })));
        second.addStatics([{ mesh, position: [0, 0, 0] }]);
        await committed(engine, scene, second);
      });
    });
  }

  // One mesh, as the packer joins a file's static parts: one material reads the set, another is hooked.
  const beside = async (hooks: Partial<MaterialDesc> = {}): Promise<SceneContent> => {
    const content = await read(SECOND_UV[0]);
    const m = content.materials![0];
    const reader: MaterialDesc = { name: 'lit', ormTexture: m.ormTexture, secondaryUv: ['orm'] };
    return { ...content, materials: [reader, { name: 'own', hook: 'dim', ...hooks }], lights: LIGHTS };
  };

  test(`${backend}: a hooked material draws on a mesh whose second set another material reads`, async () => {
    const content = await beside();
    const warnings = await withEngine(backend, async (engine) => {
      const scene = await engine.createScene({ ...content, statics: [{ mesh: 0 }, { mesh: 0, materials: [1] }] }, { hooks: [HOOK] });
      // At run time too: a spawn with it, and a swap to it and back.
      scene.add(0, { position: [1, 0, 0], material: 1 });
      const swapped = scene.add(0, { position: [2, 0, 0] });
      let drawn = 0;
      await frames(engine, scene, () => drawn++ > 1);
      swapped.material = 1;
      await frames(engine, scene, () => drawn++ > 3);
      swapped.material = 0;
      await frames(engine, scene, () => drawn++ > 5);
    });
    assert.deepEqual(warnings.filter((w) => w.includes('drawn without')), []);
  });

  test(`${backend}: a hooked material that reads the second set itself is still refused by name`, async () => {
    const content = await beside();
    const own: MaterialDesc = { name: 'own', hook: 'dim', ormTexture: content.materials![0].ormTexture, secondaryUv: ['orm'] };
    await withEngine(backend, async (engine) => {
      await assert.rejects(engine.createScene({ ...content, materials: [own] }, { hooks: [HOOK] }), /has a hook, which cannot draw a mesh with a secondary UV set yet/);
    });
  });

  test(`${backend}: an edit adds no mesh whose second set a material reads for another map`, async () => {
    const content = await beside();
    await withEngine(backend, async (engine) => {
      await assert.rejects(addByEdit(engine, content), /mesh 1 \(.*\) has a secondary UV set/);
    });
  });
}
