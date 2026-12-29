// What zorzajs/decals and zorzajs/reflection-probes add to every surface's textures, against what a stage takes (16
// on the fake device): createDecals and createReflectionProbes refuse by the
// material's name before anything is made, and a scene edit gives up occlusion and bump maps or refuses, the scene
// as it was.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createDecals } from '../../src/decals/index.ts';
import { createEngine, lookAt, type Engine, type MaterialDesc, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { createReflectionProbes } from '../../src/reflection-probes/index.ts';
import { installFakeWebGpu } from './fakes.ts';

const corners = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs = [0, 1, 1, 1, 1, 0, 0, 0];
const quad = buildMesh({ name: 'quad', positions: corners, uvs, indices: [0, 1, 2, 0, 2, 3] });
const image = { width: 4, height: 4, data: new Uint8Array(64).fill(128) };
const textures: NonNullable<SceneContent['textures']> = (['color', 'normal', 'orm', 'specular', 'transmission', 'orm'] as const).map((usage, k) => ({ name: `${usage} ${k}`, usage, image }));
const maps = { colorTexture: 0, normalTexture: 1, ormTexture: 2, emissiveTexture: 0, emissive: [1, 1, 1], specular: { strength: 0.5, strengthTexture: 3, colorTexture: 3 } } as const;

const names = (n: number): string[] => Array.from({ length: n }, (_, k) => `p${k}`);
const hook = (n: number): HookDesc => ({
  name: `t${n}`, textures: names(n),
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = ${names(n).map((p) => `textureSample(${p}, hookSampler, s.uv).rgb`).join(' + ')}; return o; }`,
});
/** 11 textures of the engine's and `n` of its hook's. */
const hooked = (n: number): MaterialDesc => ({ name: `hook of ${n}`, ...maps, hook: `t${n}`, hookTextures: Object.fromEntries(names(n).map((p) => [p, 0])) });
/** 14 textures, and 16 with its occlusion and height maps. */
const layered: MaterialDesc = { name: 'layered', ...maps, clearcoat: { strength: 1, roughness: 0.2, strengthTexture: 5, roughnessTexture: 5, normalTexture: 1 }, occlusion: { texture: 2 }, bump: { texture: 2, factor: 0.01 } };
const marks = { materials: [{ name: 'soot', color: [0, 0, 0, 1] as const }], textureSize: 4 };
const probeSet = { max: 2, size: 64 };

interface Rig {
  readonly fake: ReturnType<typeof installFakeWebGpu>;
  readonly engine: Engine;
  readonly scene: Scene;
  frames(): Promise<void>;
}

const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

async function withScene(materials: MaterialDesc[], run: (rig: Rig) => Promise<void>, options: SceneOptions = {}): Promise<void> {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    (fake.device()!.limits as unknown as Record<string, number>).maxTextureDimension3D = 2048;
    const scene = await engine.createScene(
      { meshes: [quad], textures, materials, statics: materials.map((_, m) => ({ mesh: 0, materials: [m] })), lights: [{ kind: 'directional', direction: [0, -1, -1] }] },
      { editable: true, hooks: [hook(4), hook(5)], ...options },
    );
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    let time = 0;
    const frames = async (): Promise<void> => {
      for (let k = 0; k < 3; k++) { engine.frame(scene, camera, time += 16); await turn(); }
    };
    await frames();
    await run({ fake, engine, scene, frames });
    await frames();
    assert.equal(engine.stats.gpuErrors, 0);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
}

/** Adds `material` and a static of it by an edit, frames running until it is published or refused. */
async function add(rig: Rig, material: MaterialDesc): Promise<void> {
  const edit = rig.scene.edit(), slot = edit.addMaterials([material]) as unknown as number;
  edit.addStatics([{ mesh: 0, materials: [slot], position: [1, 0, 0] }]);
  let state: 'open' | 'done' | 'failed' = 'open';
  const committed = edit.commit().then(() => { state = 'done'; }, (error: unknown) => { state = 'failed'; throw error; });
  committed.catch(() => {});
  for (let k = 0; k < 200 && state === 'open'; k++) await rig.frames();
  await committed;
}

/** What a call made: none of it where it is refused first. */
const made = ({ fake }: Rig): string => JSON.stringify(['pipeline', 'buffer', 'texture', 'shaderModule', 'bindGroup'].map((kind) => fake.created[kind]));

test('webgpu: createDecals and createReflectionProbes refuse by name before anything is made', async () => {
  await withScene([{ name: 'plain' }, hooked(5)], async (rig) => {
    const before = made(rig);
    await assert.rejects(createDecals(rig.scene, marks), /createDecals: material 1 \(hook of 5\) would sample 17 textures with the decals, more than the 16/);
    await assert.rejects(createReflectionProbes(rig.scene, probeSet), /createReflectionProbes: material 1 \(hook of 5\) would sample 17 textures with the reflection probes/);
    assert.equal(made(rig), before);
  });
});

test('webgpu: the probes of a scene with decals count both', async () => {
  await withScene([{ name: 'plain' }, hooked(4)], async (rig) => {
    await createDecals(rig.scene, marks);
    await assert.rejects(createReflectionProbes(rig.scene, probeSet), /material 1 \(hook of 4\) would sample 17 textures with the reflection probes and the decals/);
  });
});

test('webgpu: a scene edit beside decals gives up occlusion and bump, or refuses with the scene as it was', async () => {
  await withScene([{ name: 'plain' }], async (rig) => {
    await createDecals(rig.scene, marks);
    await createReflectionProbes(rig.scene, probeSet);
    const warned: string[] = [], warn = console.warn;
    console.warn = (message: string) => { warned.push(message); };
    try {
      await add(rig, layered);
    } finally {
      console.warn = warn;
    }
    assert.match(warned.join('\n'), /material 1 \(layered\): drawn without its separate occlusion map and its height map/);
    await assert.rejects(add(rig, hooked(4)), /scene edit: material 2 \(hook of 4\) would sample 17 textures with the reflection probes and the decals/);
    await add(rig, { name: 'another', ...maps });
  });
});

test('webgpu: decals are refused where volumetric glass leaves them no texture', async () => {
  const glass: MaterialDesc = { name: 'pane', ...maps, glass: { transmission: 1, thickness: 0.2, transmissionTexture: 4, thicknessTexture: 4 } };
  const volume = { size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0] as const, halfSize: [3, 3, 3] as const, glass: true, medium: { scattering: [0.1, 0.1, 0.1] as const, extinction: 0.5 }, density: new Uint8Array(8).fill(200) };
  await withScene([{ name: 'plain' }, glass], async (rig) => {
    await assert.rejects(createDecals(rig.scene, marks), /material 1 \(pane\) would sample 17 textures with the decals/);
  }, { volumes: [volume] });
});
