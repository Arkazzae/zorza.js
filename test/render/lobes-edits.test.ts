// The KHR lobes and scene edits: a scene built with a lobe takes another lobe material; one built without refuses its
// first by name, as its parameter array has no lobe regions.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';
import { preprocess, samplersOf } from './glsl-text.ts';

beforeEach(holdEditTimer);

const panel = buildMesh({
  name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});
const content = (materials: MaterialDesc[]): SceneContent => ({ meshes: [panel], materials, statics: [{ mesh: 0 }] });
const cloth: MaterialDesc = { name: 'cloth', sheen: { color: [1, 1, 1], roughness: 0.5 } };

async function check(engine: Awaited<ReturnType<typeof createEngine>>): Promise<void> {
  const camera = engine.createCamera();
  let time = 0;
  const add = async (scene: Scene, material: MaterialDesc): Promise<Promise<unknown>> => {
    const edit = scene.edit();
    edit.addMaterials([material]);
    const done = edit.commit();
    done.catch(() => {});
    for (let k = 0; k < 40 && edit.state !== 'ready'; k++) await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, time += 16);
    return done;
  };
  const plain = await engine.createScene(content([{ name: 'plain' }]), { editable: true });
  await assert.rejects(async () => { await (await add(plain, cloth)); }, /material 1 \(cloth\) needs parameter regions.*add it at createScene/);
  assert.equal(plain.internal.materials.names.filter((n) => n === 'cloth').length, 0);
  const lobed = await engine.createScene(content([cloth]), { editable: true });
  await (await add(lobed, { ...cloth, name: 'velvet' }));
  assert.ok(lobed.internal.materials.names.includes('velvet'));
}

test('webgpu: the first lobe by an edit is refused by name; a scene with one takes another', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    await check(engine);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgl2: the first lobe by an edit is refused by name; a scene with one takes another', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' });
  await check(engine);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

const image = { width: 1, height: 1, data: new Uint8Array(4).fill(200) };
const TEXTURES = (['color', 'orm', 'orm', 'orm', 'orm', 'orm', 'color', 'normal', 'orm', 'emissive'] as const).map((usage, i) => ({ name: `t${i}`, usage, image }));
const TINT: HookDesc = {
  name: 'tint', castShadows: true, textures: ['colour'],
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * textureSample(colour, hookSampler, s.uv).rgb; return o; }',
};
/** Six lobe maps, the four base maps and a coat with two: more textures than a stage of 16 takes. */
const full: MaterialDesc = {
  name: 'full', colorTexture: 6, normalTexture: 7, ormTexture: 8, emissiveTexture: 9, emissive: [1, 1, 1], sheen: { color: [1, 1, 1], roughness: 0.5, colorTexture: 0, roughnessTexture: 1 },
  diffuseRoughness: { roughness: 1, texture: 2 }, iridescence: { strength: 1, strengthTexture: 3, thicknessTexture: 4 },
  anisotropy: { strength: 0.5, texture: 5 }, clearcoat: { strength: 1, strengthTexture: 1, roughnessTexture: 1 },
};

/**
 * Builds `full` with a scene, then adds it by an edit of a scene that has a lobe: what each was warned of and draws with.
 * The edit adds a hooked material before it, whose own check of the stage must not stand in for the lobe's.
 */
async function fitBoth(engine: Awaited<ReturnType<typeof createEngine>>, warnings: string[]): Promise<void> {
  const built = await engine.createScene({ ...content([full]), textures: TEXTURES });
  const fromBuild = warnings.splice(0);
  assert.equal(fromBuild.length, 1, fromBuild.join('\n'));
  assert.match(fromBuild[0], /material 0 \(full\): drawn without .*, as one shader stage samples at most 16 textures here/);
  const scene = await engine.createScene({ ...content([{ ...cloth, clearcoat: { strength: 1 } }]), textures: TEXTURES }, { editable: true, hooks: [TINT] });
  assert.deepEqual(warnings.splice(0), []);
  const edit = scene.edit();
  edit.addMaterials([{ name: 'tinted', hook: 'tint' }, full]);
  const done = edit.commit();
  let settled = false;
  done.finally(() => { settled = true; }).catch(() => {}); // awaited below
  const camera = engine.createCamera();
  for (let k = 0; k < 60 && !settled; k++) {
    await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, k * 16);
  }
  await done;
  // The same maps go, named by the material's place in this scene, and the same features are left.
  assert.deepEqual(warnings.splice(0), [fromBuild[0].replace('material 0 ', 'material 2 ')]);
  const features = (of: Scene, name: string): number => of.internal.materials.features2Of[of.internal.materials.names.indexOf(name)];
  assert.equal(features(scene, 'full'), features(built, 'full'));
}

test('webgpu: a lobe material an edit adds is fitted to the stage\'s textures as at createScene', async (t) => {
  const fake = installFakeWebGpu();
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (s: string) => warnings.push(s));
  try {
    const adapter = await navigator.gpu.requestAdapter();
    (adapter!.limits as unknown as Record<string, number>).maxSampledTexturesPerShaderStage = 16;
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    await fitBoth(engine, warnings);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

// With 12 vertex units the context is one of those below WebGL 2's promise (gl/low-limits.ts), though its fragment stage is not.
for (const vertex of [16, 12]) test(`webgl2 at 16 units and ${vertex} in the vertex stage: a lobe material an edit adds is fitted as at createScene, and no program samples more`, async (t) => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 16, maxVertexTextureImageUnits: vertex });
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (s: string) => warnings.push(s));
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' });
  await fitBoth(engine, warnings);
  const most = Math.max(...fake.named('shaderSource').map((c) => samplersOf(preprocess(c[2] as string)).length));
  assert.ok(most <= 16, `a fragment stage declares ${most} samplers`);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
