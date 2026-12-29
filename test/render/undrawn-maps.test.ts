// A hooked, shader-definition, glass or impostor material takes no separate occlusion map, bump map or lobe, and is
// drawn without them. A game of 0.8.2 adds a hook or glass to a material its pack gave it, and that material now holds a
// map 0.8.2's reader left out; a glb loaded or packed again gives it lobes the game never asked for.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { drawnMaterials } from '../../src/render/lobes.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';
import { OLD_OCCLUSION_PACK } from './old-occlusion-pack.ts';

// Node has no image decoder; the fake devices take any 4 x 4 one.
(globalThis as { createImageBitmap?: unknown }).createImageBitmap ??= async () => ({ width: 4, height: 4, close() {} });

const HOOK = { name: 'dim', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }' };
const SHADER = {
  name: 'flat', maxDisplacement: 0, castShadows: true, compat: 'omit',
  wgsl: `fn vertex(v: MaterialVertexIn) -> MaterialVertexOut {
  let world = toWorld(v.position);
  return MaterialVertexOut(toClip(world), world, toWorldNormal(v.normal), MaterialVaryings(v.uv));
}
fn fragment(f: MaterialFragmentIn) -> vec4f { return vec4f(shade(f, MaterialSurface(vec3f(1.0), f.normal, 0.0, 1.0, 1.0, vec3f(0.0))), 1.0); }`,
  varyings: { uv: 'vec2f' },
} as const;
const LOBES: Partial<MaterialDesc> = {
  sheen: { color: [1, 1, 1], roughness: 0.4 }, diffuseRoughness: { roughness: 0.5 },
  iridescence: { strength: 1 }, anisotropy: { strength: 0.5 },
};

const read = async (): Promise<SceneContent> => (await openPack(Buffer.from(OLD_OCCLUSION_PACK, 'base64'))).content();

/** `run` on a fresh engine of `backend`, with every warning it gave. */
async function withEngine(backend: 'webgpu' | 'webgl2', run: (engine: Engine) => Promise<void>): Promise<string[]> {
  const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
  const gpu = gl === null ? installFakeWebGpu() : null;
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

const frame = async (engine: Engine, scene: Scene, time: number): Promise<void> => {
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  engine.frame(scene, camera, time);
  await new Promise((resolve) => setTimeout(resolve, 1));
};

const CASES: Record<string, { readonly material: Partial<MaterialDesc>; readonly options?: SceneOptions; readonly lost: string }> = {
  'a hook on the pack\'s material': { material: { hook: 'dim' }, options: { hooks: [HOOK] }, lost: '(separate occlusion map)' },
  'a shader definition on the pack\'s material': { material: { shader: 'flat', ormTexture: undefined } as Partial<MaterialDesc>, options: { shaders: [SHADER] }, lost: '(separate occlusion map)' },
  'glass made of the pack\'s material': { material: { glass: { transmission: 1, thickness: 0.2 }, ormTexture: undefined }, lost: '(separate occlusion map)' },
  'a hook over a bump map and every lobe': {
    material: { hook: 'dim', bump: { texture: 0, factor: 1 }, ...LOBES }, options: { hooks: [HOOK] },
    lost: '(separate occlusion map, bump map, sheen, diffuseRoughness, iridescence, anisotropy)',
  },
};

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const [name, { material, options, lost }] of Object.entries(CASES)) {
    test(`${backend}: createScene draws ${name} without what it cannot draw, and says so once`, async () => {
      const content = await read();
      assert.ok(content.materials![0].occlusion, 'the pack\'s material holds its own occlusion map');
      const given: SceneContent = { ...content, materials: [{ ...content.materials![0], ...material }, { ...content.materials![0], ...material, name: 'n' }] };
      const warnings = await withEngine(backend, async (engine) => {
        const scene = await engine.createScene(given, options);
        await frame(engine, scene, 16);
        // A swap to such a material says nothing more and draws.
        scene.add(0, { position: [1, 0, 0] }).material = 1;
        await frame(engine, scene, 32);
      });
      assert.deepEqual(warnings.filter((w) => w.includes('drawn without')),
        [`[zorza] a hooked, shader-definition, glass or impostor material is drawn without these: 'm' ${lost}, 'n' ${lost}`]);
      assert.ok(given.materials![0].occlusion, 'the game\'s object is left as it was');
    });
  }

  test(`${backend}: an edit adds such a material the same way`, async () => {
    const content = await read();
    const warnings = await withEngine(backend, async (engine) => {
      const triangle = buildMesh({ name: 'q', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], uvs: [0, 1, 1, 1, 1, 0], indices: [0, 1, 2] });
      const scene = await engine.createScene({ meshes: [triangle], materials: [{ name: 'plain' }], statics: [{ mesh: 0 }] }, { editable: true, maxInstances: 4, hooks: [HOOK] });
      const edit = scene.edit(), first = edit.addTextures(content.textures!);
      const made = content.materials![0];
      const added = edit.addMaterials([{ name: 'm', hook: 'dim', occlusion: { ...made.occlusion!, texture: made.occlusion!.texture + first }, ...LOBES }]);
      edit.addStatics([{ mesh: 0, materials: [added] }]);
      let done = false, failure: unknown;
      const committing = edit.commit().then(() => { done = true; }, (error: unknown) => { failure = error; done = true; });
      for (let k = 0; k < 400 && !done; k++) await frame(engine, scene, 16 * k);
      await committing;
      if (failure !== undefined) throw failure;
    });
    assert.deepEqual(warnings.filter((w) => w.includes('drawn without')),
      ['[zorza] a hooked, shader-definition, glass or impostor material is drawn without these: \'m\' (separate occlusion map, sheen, diffuseRoughness, iridescence, anisotropy)']);
  });
}

test('what is kept and what goes, by what the material is', () => {
  const map: MaterialDesc = { name: 'm', occlusion: { texture: 0 }, secondaryUv: ['occlusion', 'orm'], sheen: { color: [1, 1, 1], roughness: 0.4 } };
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const other of [{ hook: 'h' }, { shader: 's' }, { glass: { transmission: 1 } }, { impostor: { grid: 8 } }]) {
      const [drawn] = drawnMaterials([{ ...map, ...other } as MaterialDesc]);
      assert.deepEqual([drawn.occlusion, drawn.sheen, drawn.secondaryUv], [undefined, undefined, ['orm']], Object.keys(other)[0]);
    }
    // A plain material, an unlit one and one with nothing to lose are the game's own objects.
    for (const same of [map, { ...map, hook: 'h', unlit: true }, { name: 'x', hook: 'h', sheen: { color: [0, 0, 0], roughness: 0 } } as MaterialDesc]) {
      assert.equal(drawnMaterials([same])[0], same);
    }
  } finally {
    console.warn = warn;
  }
});
