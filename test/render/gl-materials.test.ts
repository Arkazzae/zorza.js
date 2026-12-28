// Additive blending and KHR_materials_specular on WebGL 2 (shaders/gl/forward.glsl.ts, src/render/gl/programs.ts):
// the GLSL twins of forward.wgsl.ts fs_additive and its specular edits, programs keyed apart for each, and the
// specular textures bound at their units with the material's sampler.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import {
  FEATURE_ADDITIVE, FEATURE_BASE_UV, FEATURE_SECONDARY_UV, FEATURE_SPECULAR_SHIFT, SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP, SPECULAR_FACTORS, SPECULAR_WEIGHT_MAP, TEX_BASE, UNLIT,
} from '../../src/render/materials.ts';
import { forwardKey, optionsOf } from '../../src/render/gl/programs.ts';
import { REGION_BASE_PLACEMENT, REGION_SECONDARY_UV } from '../../src/render/material-layout.ts';
import { forwardFragmentGlsl, loadForwardText, SECONDARY_UV_LOCATION, UNIT_SPECULAR, UNIT_SPECULAR_COLOR } from '../../shaders/gl/forward.glsl.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const BLEND = 2;
const spec = (state: number) => state << FEATURE_SPECULAR_SHIFT;

test('webgl2 additive: fs_additive\'s (rgb · alpha, 0) under the blend state; a program of its own', () => {
  const additive = optionsOf(FEATURE_ADDITIVE, 0, BLEND), blended = optionsOf(0, 0, BLEND);
  assert.equal(additive.additive, true);
  assert.notEqual(forwardKey(additive), forwardKey(blended));
  const text = forwardFragmentGlsl(additive);
  assert.match(text, /#define ADDITIVE/);
  assert.ok(text.includes('#elif ALPHA == 2 && defined(ADDITIVE)\n  // forward.wgsl.ts fs_additive'));
  assert.ok(text.includes('fragColor = vec4(color * s.alpha, 0.0);'));
  assert.ok(!forwardFragmentGlsl(blended).includes('#define ADDITIVE'));
});

test('webgl2 specular: each state its own program; the factors, the textures each state samples, the specular BRDF and environment term', () => {
  const states = [0, SPECULAR_FACTORS, SPECULAR_WEIGHT_MAP, SPECULAR_COLOR_MAP, SPECULAR_BOTH_MAPS];
  const keys = new Set(states.map(st => forwardKey(optionsOf(spec(st), 0, 0))));
  assert.equal(keys.size, states.length);
  // Unlit materials have no specular state to draw: the bit changes nothing for them.
  assert.equal(forwardKey(optionsOf(spec(SPECULAR_FACTORS) | UNLIT, 0, 0)), forwardKey(optionsOf(UNLIT, 0, 0)));
  const text = (st: number) => forwardFragmentGlsl(optionsOf(spec(st) | TEX_BASE, 0, 0));
  const factors = text(SPECULAR_FACTORS);
  assert.match(factors, /#define SPECULAR\n/);
  assert.ok(!factors.includes('#define MAP_SPECULAR'));
  assert.ok(factors.includes('s.specular = vec4(min(factor.rgb * specularColor, vec3(1.0)) * specularWeight, specularWeight);'));
  assert.ok(factors.includes('brdfSpecular(N, V, L, NoV, NoL, a, s.footprint, f0, f90, d0Max, s.specular.a, diffuseColor, ms)'));
  assert.ok(factors.includes('envBRDFApproxSpecular(f0, f90, s.roughness, NoV)'));
  assert.match(text(SPECULAR_WEIGHT_MAP), /#define MAP_SPECULAR\n/);
  assert.match(text(SPECULAR_COLOR_MAP), /#define MAP_SPECULAR_COLOR/);
  const both = text(SPECULAR_BOTH_MAPS);
  assert.ok(both.includes('#define MAP_SPECULAR\n') && both.includes('#define MAP_SPECULAR_COLOR'));
});

test('webgl2 specular and additive materials load and draw; the specular textures are bound at their units', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3] });
  const pixels = { width: 2, height: 2, data: new Uint8Array(16).fill(200) };
  const content: SceneContent = {
    meshes: [panel],
    textures: [{ name: 'spec', usage: 'specular', image: pixels }],
    materials: [
      { name: 'shiny', specular: { strength: 0.5, color: [1, 0.8, 0.6], strengthTexture: 0, colorTexture: 0 } },
      { name: 'glow', alphaMode: 'additive', color: [1, 0.5, 0.2], alpha: 0.7 },
    ],
    statics: [{ mesh: 0, position: [0, 0, 0], materials: [0] }, { mesh: 0, position: [0, 0, 1], materials: [1] }],
    lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 2 }],
  };
  const scene = await engine.createScene(content);
  assert.ok(fake.calls.some(c => c[0] === 'uniform1i' && (c[1] as { uniform: string }).uniform === 'specularTex' && c[2] === UNIT_SPECULAR));
  assert.ok(fake.calls.some(c => c[0] === 'uniform1i' && (c[1] as { uniform: string }).uniform === 'specularColorTex' && c[2] === UNIT_SPECULAR_COLOR));
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  const gl = fake.gl;
  // One image holds both: the same texture on both units, each with the material's sampler.
  const onUnit = (unit: number) => fake.calls.flatMap((c, i) => c[0] === 'activeTexture' && c[1] === gl.TEXTURE0 + unit && fake.calls[i + 1]?.[0] === 'bindTexture' ? [fake.calls[i + 1][2]] : []);
  const weight = onUnit(UNIT_SPECULAR), colour = onUnit(UNIT_SPECULAR_COLOR);
  assert.equal(weight.length, 1);
  assert.deepEqual(colour, weight);
  assert.equal(engine.stats.drawCalls, 2);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 animated base colour placement: the base colour at the material\'s region-6 block; a program of its own', () => {
  const placed = optionsOf(FEATURE_BASE_UV | TEX_BASE, 0, 0), plain = optionsOf(TEX_BASE, 0, 0);
  assert.equal(placed.baseUv, true);
  assert.notEqual(forwardKey(placed), forwardKey(plain));
  // Without a base colour texture there is nothing to place: the bit changes nothing.
  assert.equal(forwardKey(optionsOf(FEATURE_BASE_UV, 0, 0)), forwardKey(optionsOf(0, 0, 0)));
  const text = forwardFragmentGlsl(placed);
  assert.ok(text.includes(`MaterialParams bp = readMaterial(${REGION_BASE_PLACEMENT}u * blocks + v_ids.x);`));
  assert.ok(text.includes('baseTex = texture(baseColorTex, vec2(dot(bl.xy, uv), dot(bl.zw, uv)) + '));
  assert.ok(!forwardFragmentGlsl(plain).includes('#define BASE_UV'));
});

test('webgl2 secondary UVs: the stream at its own attribute, re-pointed with the base vertex; the marked slots read it', async () => {
  const o = optionsOf(FEATURE_SECONDARY_UV | TEX_BASE, 0, 0);
  assert.equal(o.secondaryUv, true);
  assert.notEqual(forwardKey(o), forwardKey(optionsOf(TEX_BASE, 0, 0)));
  const fragment = forwardFragmentGlsl(o);
  assert.ok(fragment.includes(`MaterialParams alt = readMaterial(${REGION_SECONDARY_UV}u * blocks + v_ids.x);`));
  assert.ok(fragment.includes('vec2 uvNormal = normalInput;') && fragment.includes('vec2 colorUv = vec2(dot(colorLinear.xy, colorInput)'));

  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const q = buildMesh({ name: 'q', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
  const uv1 = new Uint8Array(Float32Array.of(0, 0, 0, 2, 2, 2, 2, 0).buffer);
  const scene = await engine.createScene({
    // The first mesh has no second set, so it draws a material that reads none.
    meshes: [{ ...q, submeshes: q.submeshes.map(s => ({ ...s, material: 1 })) }, { ...q, name: 'q1', secondaryUv: uv1 }],
    textures: [{ name: 'n', usage: 'normal', image: { width: 2, height: 2, data: new Uint8Array(16).fill(128) } }],
    materials: [{ name: 'm', normalTexture: 0, secondaryUv: ['normal'] }, { name: 'p' }],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [2, 0, 0] }],
    // Unmerged: the first mesh keeps its own vertices, ahead of the second's in the layout's stream.
  }, { mergeStatics: false });
  const gl = fake.gl;
  // The layout's secondary stream: every vertex of the static layout, the first mesh's four left zero.
  const stream = fake.named('bufferSubData').find(c => c[1] === gl.ARRAY_BUFFER && (c[3] as Uint8Array).byteLength === 8 * 8)!;
  assert.deepEqual([...new Float32Array((stream[3] as Uint8Array).slice().buffer)].slice(8), [0, 0, 0, 2, 2, 2, 2, 0]);
  const camera = engine.createCamera();
  lookAt(camera, 1, 0.5, 5, 1, 0.5, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  // Attribute 5 is pointed at 8 bytes a vertex, from each geometry's base vertex.
  const pointers = fake.named('vertexAttribPointer').filter(c => c[1] === SECONDARY_UV_LOCATION).map(c => c[6]);
  assert.ok(pointers.includes(4 * 8), 'the second mesh starts at vertex 4');
  scene.destroy();
  // A mesh without the stream under a material that reads it is refused, as on WebGPU.
  await assert.rejects(engine.createScene({
    meshes: [q], textures: [{ name: 'n', usage: 'normal', image: { width: 2, height: 2, data: new Uint8Array(16).fill(128) } }],
    materials: [{ name: 'm', normalTexture: 0, secondaryUv: ['normal'] }], statics: [{ mesh: 0, position: [0, 0, 0] }],
  }), /mesh 0 \(q\): material 0 needs the mesh's secondary UV stream/);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 additive on the 8-bit profile: alpha applied before the range is compressed, so one layer restores exactly', () => {
  const text = forwardFragmentGlsl(optionsOf(FEATURE_ADDITIVE, 0, 2), true);
  const weight = text.indexOf('  color *= s.alpha;'), compress = text.indexOf('color /= 1.0 + max(color.r');
  assert.ok(weight > 0 && weight < compress);
  assert.ok(text.includes('#if ALPHA == 2 && defined(ADDITIVE) && defined(RANGE_COMPRESSED)\n  fragColor = vec4(color, 0.0);'));
  // The C(c · a) a layer writes over black restores to c · a: (c·a / (1 + m)) / (1 − m / (1 + m)) with m = max(c·a).
  const ca = [2, 1, 0.5], m = Math.max(...ca), stored = ca.map(v => v / (1 + m)), back = stored.map(v => v / (1 - Math.max(...stored)));
  assert.deepEqual(back.map(v => Math.round(v * 1e9) / 1e9), ca);
});
