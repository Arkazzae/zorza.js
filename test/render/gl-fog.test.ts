// Fog on WebGL 2 (SceneOptions.fog in scene-linear HDR): the GLSL twin of fog.wgsl.ts applyFog in the forward
// programs that take FEATURE_FOG, the fog frame block declared by both stages of those programs, the fog field
// uploaded only for a scene with fog, and line sets that take it unless their options say otherwise. Display-space
// fog stays refused (gl-backend.test.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { F_FOG, FrameFogStruct, FrameStruct } from '../../src/render/material-layout.ts';
import { FEATURE_ADDITIVE, FEATURE_DISPLAY_COLOR, FEATURE_FOG, UNLIT } from '../../src/render/materials.ts';
import { FLAG_BLOOM, FLAG_DISPLAY_COLOR, POST_FLOATS, PostStruct, toneMapperId } from '../../src/render/post-settings.ts';
import { sceneToDisplay } from '../../src/render/material-layout.ts';
import { f32Index } from '../../src/render/struct-layout.ts';
import { forwardKey, optionsOf } from '../../src/render/gl/programs.ts';
import { forwardFragmentGlsl, loadForwardText, forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import { linesGlsl } from '../../shaders/gl/lines.glsl.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

test('webgl2 fog text: both stages declare the fog block; the colour is mixed before the 8-bit range, additive light fades', () => {
  const fogged = optionsOf(FEATURE_FOG, 0, 0), plain = optionsOf(0, 0, 0);
  assert.notEqual(forwardKey(fogged), forwardKey(plain));
  for (const text of [forwardVertexGlsl(fogged, ''), forwardFragmentGlsl(fogged)]) assert.match(text, /vec4 fog;/);
  assert.ok(!forwardVertexGlsl(plain, '').includes('vec4 fog;'), 'a program without fog keeps the plain frame block');
  const fragment = forwardFragmentGlsl(fogged, true);
  assert.ok(fragment.indexOf('color = mix(color, frame.fog.rgb, fogF);') < fragment.indexOf('color /= 1.0 + max(color.r'));
  assert.ok(fragment.includes('float x = frame.fog.w * eyeDepth(max(gl_FragCoord.z, 1e-30));'));
  assert.ok(forwardFragmentGlsl(optionsOf(FEATURE_FOG | FEATURE_ADDITIVE, 0, 2)).includes('color *= 1.0 - fogF;'));
  // Unlit surfaces are fogged too, so the view depth is there without lighting.
  assert.match(forwardFragmentGlsl(optionsOf(FEATURE_FOG | UNLIT, 0, 0)), /#if !defined\(UNLIT\) \|\| defined\(FOG\)\n\nfloat eyeDepth|#if !defined\(UNLIT\) \|\| defined\(FOG\)\n[\s\S]*float eyeDepth/);
  const lines = linesGlsl('segment', false, true);
  assert.match(lines.vertex, /vec4 fog;/);
  assert.ok(lines.fragment.includes('color = mix(color, frame.fog.rgb, fogFactor());'));
  assert.ok(!linesGlsl('segment').fragment.includes('fogFactor'));
});

const P_MODE = f32Index(PostStruct, 'mode');
const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content: SceneContent = {
  meshes: [panel],
  materials: [{ name: 'grey' }, { name: 'clear sky', unlit: true, fog: false }],
  statics: [{ mesh: 0, position: [0, 0, 0], materials: [0] }, { mesh: 0, position: [0, 0, -5], materials: [1] }],
  lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1 }],
};

/** The frame block uploads of the last frame, by their float counts. */
const frameUploads = (fake: FakeGl) => fake.named('bufferSubData').filter(c => c[1] === fake.gl.UNIFORM_BUFFER && (c[5] === FrameStruct.size >> 2 || c[5] === FrameFogStruct.size >> 2));

test('webgl2 fog: the live fog in the frame block of a scene with fog only; materials that opt out and line sets that do keep plain programs', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  // The fog scene first: programs are kept by the renderer, so a later scene links only what is new.
  const scene = await engine.createScene(content, { fog: { color: [0.3, 0.4, 0.5], density: 0.05 }, lines: true });
  const sources = fake.named('shaderSource').map(c => c[2] as string);
  assert.ok(sources.some(t => t.includes('#define FOG')), 'the fogged material\'s program');
  assert.ok(sources.some(t => t.includes('#define UNLIT') && !t.includes('#define FOG')), 'the one that opts out');
  // Line programs: each shape without and with fog.
  const lineFragments = sources.filter(t => t.includes('float band('));
  assert.deepEqual([lineFragments.filter(t => t.includes('fogFactor')).length, lineFragments.filter(t => !t.includes('fogFactor')).length], [3, 3]);
  scene.fog!.density = 0.08;
  scene.createLines({ kind: 'points', positions: [0, 0, 0] });
  scene.createLines({ kind: 'points', positions: [0, 1, 0] }, { fog: false });
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  const upload = frameUploads(fake).at(-1)!;
  assert.equal(upload[5], FrameFogStruct.size >> 2);
  const f = upload[3] as Float32Array;
  assert.deepEqual([...f.subarray(F_FOG, F_FOG + 4)].map(v => Math.round(v * 100) / 100), [0.3, 0.4, 0.5, 0.08]);
  scene.destroy();
  const plain = await engine.createScene(content);
  fake.calls.length = 0;
  engine.frame(plain, camera, 32);
  assert.deepEqual(frameUploads(fake).map(c => c[5]), [FrameStruct.size >> 2], 'no fog: the plain block only');
  plain.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 display-space fog: display RGB in the forward and line programs, the output pass told so; refused on the 8-bit profile', async () => {
  const text = forwardFragmentGlsl(optionsOf(FEATURE_FOG | FEATURE_DISPLAY_COLOR, 0, 0));
  assert.ok(text.indexOf('color = displaySurface(color);') < text.indexOf('color = mix(color, frame.fog.rgb, fogFactor());'));
  assert.notEqual(forwardKey(optionsOf(FEATURE_FOG | FEATURE_DISPLAY_COLOR, 0, 0)), forwardKey(optionsOf(FEATURE_FOG, 0, 0)));
  const plainLine = linesGlsl('round', false, false, true).fragment;
  assert.ok(plainLine.includes('color = sceneToDisplay(color, frame.exposure.x, uint(frame.post.z));') && !plainLine.includes('mix(color, frame.fog.rgb'));

  for (const float of [true, false]) {
    const fake = createFakeGl({ extensions: float ? ['EXT_color_buffer_float'] : [] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
    const fog = { space: 'srgb' as const, color: [0.6, 0.7, 0.8], density: 0.05 };
    if (!float) {
      await assert.rejects(engine.createScene(content, { fog }), /'srgb' \(display-space fog\) needs float colour targets/);
      engine.destroy();
      continue;
    }
    engine.post.bloom = 0.5;
    const scene = await engine.createScene(content, { fog, lines: true });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    fake.calls.length = 0;
    engine.frame(scene, camera, 0);
    const post = fake.named('bufferSubData').filter(c => c[1] === fake.gl.UNIFORM_BUFFER && c[5] === POST_FLOATS).at(-1)![3] as Float32Array;
    const flags = new Uint32Array(post.buffer)[P_MODE + 1];
    assert.equal(flags & FLAG_DISPLAY_COLOR, FLAG_DISPLAY_COLOR);
    assert.equal(flags & FLAG_BLOOM, 0, 'bloom needs scene-linear colour');
    function assertClear(now: number): void {
      fake.calls.length = 0;
      engine.frame(scene, camera, now);
      const upload = fake.named('clearBufferfv').find(c => c[1] === fake.gl.COLOR)![3];
      const rgb = scene.clearColor;
      const expected = sceneToDisplay(new Float64Array(3), toneMapperId(engine.post.toneMapper), scene.exposure, rgb[0], rgb[1], rgb[2]);
      assert.deepEqual(upload, Float32Array.of(expected[0], expected[1], expected[2], 1));
    }
    assertClear(16);
    scene.exposure = 1.5;
    assertClear(32);
    engine.post.toneMapper = 'aces';
    assertClear(48);
    scene.clearColor.set([0.1, 0.2, 0.3]);
    assertClear(64);
    assertClear(80);
    scene.destroy();
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  }
});
