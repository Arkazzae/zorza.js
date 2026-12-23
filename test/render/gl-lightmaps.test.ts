// Baked lightmaps on WebGL 2 (SceneContent.lightmaps): one RGBA16F 2D array of half floats uploaded as given, read
// by the lit programs at UNIT_LIGHTMAPS through the environment's sampler, per light layer scaled by its intensity,
// for the instances whose records carry the lightmap flag, as forward.wgsl.ts does. The checks are the WebGPU ones
// (environment.ts checkLightmapSet, content-defaults.ts checkStatics) against the context's limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { F_COUNTS, FrameStruct } from '../../src/render/material-layout.ts';
import { INSTANCE_FLAG_ATLAS_SHIFT, INSTANCE_FLAG_LIGHTMAP, INSTANCE_FLOATS, I_FLAGS, I_LIGHTMAP } from '../../src/render/instance-layout.ts';
import { forwardFragmentGlsl, loadForwardText, UNIT_LIGHTMAPS } from '../../shaders/gl/forward.glsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3] });
const LM = 4, LAYERS = 2, ATLASES = 3;
const lightmaps = { width: LM, height: LM, layersPerAtlas: LAYERS, atlasCount: ATLASES, data: new Uint16Array(LM * LM * LAYERS * ATLASES * 4).fill(0x3c00) };
const content = (): SceneContent => ({
  meshes: [panel],
  statics: [
    { mesh: 0, position: [0, 0, 0], lightmap: { atlas: 2, scale: [0.5, 0.25], offset: [0.125, 0.5] } },
    { mesh: 0, position: [2, 0, 0] },
  ],
  lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1 }],
  lightmaps,
});

async function start(): Promise<{ fake: FakeGl; engine: Awaited<ReturnType<typeof createEngine>> }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  return { fake, engine };
}

/** The frame block the last frame uploaded. */
function frameWords(fake: FakeGl): Uint32Array {
  const upload = fake.named('bufferSubData').filter(c => c[1] === fake.gl.UNIFORM_BUFFER && c[5] === FrameStruct.size >> 2).at(-1)!;
  return new Uint32Array((upload[3] as Float32Array).buffer);
}

test('webgl2 lightmaps: one RGBA16F array of the given half floats, its layer count in the frame, bound for the lit programs', async () => {
  const { fake, engine } = await start();
  const gl = fake.gl;
  const scene = await engine.createScene(content());
  const at = fake.calls.findIndex(c => c[0] === 'texStorage3D' && c[1] === gl.TEXTURE_2D_ARRAY && c[3] === gl.RGBA16F && c[6] === LAYERS * ATLASES);
  assert.ok(at >= 0, 'an RGBA16F 2D array, one layer per atlas and light layer');
  assert.deepEqual([fake.calls[at][4], fake.calls[at][5]], [LM, LM]);
  const texture = fake.calls.findLast((c, i) => i < at && c[0] === 'createTexture')![1];
  const upload = fake.named('texSubImage3D').find(c => c[11] === lightmaps.data)!;
  assert.deepEqual(upload.slice(1, 11), [gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, LM, LM, LAYERS * ATLASES, gl.RGBA, gl.HALF_FLOAT]);
  // The lightmapped static's records carry the flag, its atlas and its placement; the other static's do not.
  const dyn = scene.internal.dynamic, f = dyn.records, u = dyn.recordsU32;
  const records = [0, 1].map(k => k * INSTANCE_FLOATS);
  const flagged = records.filter(o => (u[o + I_FLAGS] & INSTANCE_FLAG_LIGHTMAP) !== 0);
  assert.equal(flagged.length, 1);
  assert.equal(u[flagged[0] + I_FLAGS] >>> INSTANCE_FLAG_ATLAS_SHIFT, 2);
  assert.deepEqual([...f.subarray(flagged[0] + I_LIGHTMAP, flagged[0] + I_LIGHTMAP + 4)], [0.5, 0.25, 0.125, 0.5]);

  // Every lit program points its lightmaps sampler at the unit (linked while the scene loaded).
  assert.ok(fake.calls.some(c => c[0] === 'uniform1i' && (c[1] as { uniform: string }).uniform === 'lightmaps' && c[2] === UNIT_LIGHTMAPS));
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  assert.equal(frameWords(fake)[F_COUNTS + 1], LAYERS, 'frame.counts.y: light layers per atlas');
  const draw = fake.calls.findIndex(c => c[0] === 'drawElementsInstanced');
  const unit = fake.calls.findLastIndex((c, i) => i < draw && c[0] === 'activeTexture' && c[1] === gl.TEXTURE0 + UNIT_LIGHTMAPS);
  const bound = fake.calls.find((c, i) => i > unit && c[0] === 'bindTexture' && c[1] === gl.TEXTURE_2D_ARRAY)!;
  assert.equal(bound[2], texture, 'the scene\'s lightmaps on their unit');
  scene.destroy();

  // Without lightmaps: no layers, and an empty array stays bound so the programs' sampler is complete.
  const plain = await engine.createScene({ ...content(), statics: [{ mesh: 0, position: [0, 0, 0] }], lightmaps: undefined });
  engine.frame(plain, camera, 16);
  assert.equal(frameWords(fake)[F_COUNTS + 1], 0);
  plain.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 lightmaps: the lit text reads them per light layer for flagged instances, as forward.wgsl.ts does; unlit text does not', () => {
  const lit = forwardFragmentGlsl(optionsOf(0, 0, 0));
  assert.match(lit, /uniform highp sampler2DArray lightmaps;/);
  assert.ok(lit.includes(`bool lightmapped = (v_ids.y & ${INSTANCE_FLAG_LIGHTMAP}u) != 0u;`));
  assert.ok(lit.includes(`uint base = ((v_ids.y >> ${INSTANCE_FLAG_ATLAS_SHIFT}u) & 0xffu) * layers;`));
  assert.ok(lit.includes('lm += textureLod(lightmaps, vec3(v_uv.zw, float(base + l)), 0.0).rgb * layerIntensity(l);'));
  assert.ok(lit.includes('if (!lightmapped && frame.time.w == 0.0) { return COAT_LAYER(direct + s.emissive, coatDirect); }'));
  // Without a coat, COAT_LAYER is what lies under it (forward.glsl.ts).
  assert.ok(lit.includes('#define COAT_LAYER(under, coat) (under)'));
});

test('webgl2 lightmaps: a set past the context\'s limits or not adding up, and a lightmap on vertex colours, fail at load naming the problem', async () => {
  const { fake, engine } = await start();
  const fails = async (c: SceneContent, pattern: RegExp) => assert.rejects(engine.createScene(c), (e: unknown) => e instanceof EngineError && pattern.test(e.message));
  const set = (over: object) => ({ ...content(), lightmaps: { ...lightmaps, ...over } });
  await fails(set({ atlasCount: 100, layersPerAtlas: 4, data: new Uint16Array(LM * LM * 400 * 4) }), /lightmaps: 400 layers .* more than this device's texture arrays hold \(256\)/);
  await fails(set({ width: 9000, data: new Uint16Array(9000 * LM * LAYERS * ATLASES * 4) }), /lightmaps: 9000 × 4 is larger than this device's textures/);
  await fails(set({ data: new Uint16Array(3) }), /lightmaps: data length does not match/);
  await fails(set({ layersPerAtlas: 9 }), /lightmaps: layersPerAtlas must be 1–8/);
  const coloured = buildMesh({ name: 'coloured', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1], indices: [0, 1, 2] });
  await fails({ ...content(), meshes: [coloured], statics: [{ mesh: 0, lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } }] },
    /static 0: mesh 0 \(coloured\) has vertex colours in uv\.zw, where a lightmap UV would be/);
  assert.equal([...fake.live].filter(o => o.kind === 'Texture' && fake.named('texStorage3D').some(c => c[6] === 400)).length, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
