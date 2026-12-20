// A transparent canvas (EngineOptions.transparent): the canvas is composited premultiplied, the scene clears to alpha
// 0 in a target with an alpha channel, and the output pass takes its transparent variant on both backends. An opaque
// engine keeps everything as it was: its canvas, its scene format, its clear and its output text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { editText } from '../../shaders/edit-text.ts';
import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import exposureWgsl, { EXPOSURE_TRANSPARENT_WGSL } from '../../shaders/post-exposure.wgsl.ts';
import { bloomFragmentGlsl, EXPOSURE_FRAGMENT_GLSL, EXPOSURE_TRANSPARENT_GLSL } from '../../shaders/gl/bloom.glsl.ts';
import bloomWgsl, { BLOOM_TRANSPARENT_WGSL } from '../../shaders/bloom.wgsl.ts';
import { outputFragmentGlsl } from '../../shaders/gl/output.glsl.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({ meshes: [panel], materials: [{ name: 'grey' }], statics: [{ mesh: 0, position: [0, 0, 0] }] });

interface PassRecord { label: string; clear: number[] | null; load?: string }

/** Records shader module labels and each render pass's label and first clear colour on the fake device. */
function recordDevice(): { modules: string[]; passes: PassRecord[] } {
  const modules: string[] = [], passes: PassRecord[] = [];
  type Device = Record<string, unknown>;
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Device> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      const createModule = device.createShaderModule as (m: { label: string }) => unknown;
      device.createShaderModule = (m: { label: string }) => { modules.push(m.label); return createModule(m); };
      const createEncoder = device.createCommandEncoder as () => Record<string, unknown>;
      device.createCommandEncoder = () => {
        const encoder = createEncoder();
        const begin = encoder.beginRenderPass as (p: GPURenderPassDescriptor) => unknown;
        encoder.beginRenderPass = (p: GPURenderPassDescriptor) => {
          const color = [...p.colorAttachments][0], c = color?.clearValue as GPUColorDict | undefined;
          passes.push({ label: p.label ?? '', clear: c ? [c.r, c.g, c.b, c.a] : null, load: color?.loadOp });
          return begin(p);
        };
        return encoder;
      };
      return device;
    };
    return adapter;
  };
  return { modules, passes };
}

for (const transparent of [false, true]) {
  for (const backend of ['webgl2', 'webgpu'] as const) {
    test(`${backend} leaves the gap between views ${transparent ? 'transparent' : 'opaque'}`, async () => {
      const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
      const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
      const passes = gpu ? recordDevice().passes : [];
      const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl.gl).canvas, { backend, tier: 'high', transparent });
      try {
        const scene = await engine.createScene(content());
        const camera = engine.createCamera();
        const views = await engine.prepareViews(scene, [2, 34].map(x => ({ camera, rect: { x, y: 1, width: 20, height: 24 } })));
        const start = gl.calls.length;
        engine.frameViews(scene, views, 16);
        const clear = [0, 0, 0, transparent ? 0 : 1];
        if (gpu) {
          const output = passes.filter(p => p.label === 'output view');
          assert.deepEqual(output.map(p => p.load), ['clear', 'load']);
          assert.deepEqual(output[0].clear, clear);
        } else {
          const calls = gl.calls.slice(start);
          assert.deepEqual(calls.filter(c => c[0] === 'clearColor'), [['clearColor', ...clear]]);
          assert.equal(calls.filter(c => c[0] === 'clear' && c[1] === gl.gl.COLOR_BUFFER_BIT).length, 1);
        }
      } finally { engine.destroy(); gpu?.restore(); }
    });
  }

  test(`webgpu, ${transparent ? 'transparent' : 'opaque'} canvas: alpha mode, scene format, clear and output variant`, async () => {
    const fake = installFakeWebGpu();
    const { modules, passes } = recordDevice();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60, transparent });
      engine.post.directOutput = true; // opt-in since 0.6.0: the opaque canvas then draws straight in
      assert.equal(fake.canvasConfig()?.alphaMode, transparent ? 'premultiplied' : 'opaque');
      // The fake adapter renders rg11b10ufloat, which has no alpha channel: a transparent canvas keeps rgba16float.
      assert.equal(engine.stats.colorFormat, transparent ? 'rgba16float' : 'rg11b10ufloat');
      assert.equal(modules.includes('output.transparent'), transparent);
      assert.equal(modules.includes('output'), !transparent);
      const scene = await engine.createScene(content());
      scene.clearColor.set([0.5, 0.25, 0.125]);
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      engine.frame(scene, camera, 0);
      // The effects no setting asked for are issued after the first frame, one pipeline a frame.
      for (let f = 1; f <= 4; f++) engine.frame(scene, camera, f * 16);
      assert.equal(modules.includes('post.exposure.transparent'), transparent);
      assert.equal(modules.includes('post.exposure'), !transparent);
      assert.equal(modules.includes('bloom.transparent'), transparent);
      assert.equal(modules.includes('bloom'), !transparent);
      // An opaque canvas draws a plain scene straight into the canvas (direct-pass.ts), clearing to the clear colour as
      // the output pass would show it; the HDR way, which the transparent canvas always takes, clears the scene target.
      const direct = passes.find(p => p.label === 'forward direct');
      assert.equal(direct !== undefined, !transparent, passes.map(p => p.label).join());
      if (direct) {
        const [r, g, b, a] = direct.clear!;
        assert.ok(a === 1 && r > g && g > b && b > 0.125 && r < 1, `${direct.clear}`);
        engine.post.directOutput = false;
        engine.frame(scene, camera, 16);
      }
      const forward = passes.find(p => p.label === 'forward');
      assert.ok(forward, passes.map(p => p.label).join());
      // The scene clear: premultiplied nothing on a transparent canvas, whatever Scene.clearColor holds.
      assert.deepEqual(forward.clear, transparent ? [0, 0, 0, 0] : [0.5, 0.25, 0.125, 1]);
      assert.deepEqual(fake.misuse, []);
      engine.destroy();
    } finally {
      fake.restore();
    }
  });
}

test('createEngine: transparent must be a boolean', async () => {
  const fake = installFakeWebGpu();
  try {
    await assert.rejects(createEngine(fake.canvas, { transparent: 'yes' as unknown as boolean }), /createEngine: transparent must be a boolean, not "yes"/);
  } finally {
    fake.restore();
  }
});

for (const disabled of [false, true]) {
  test(`webgl2 ${disabled ? '8-bit' : 'float'} profile, transparent canvas: context alpha, zero clear and the premultiplied output`, async () => {
    for (const transparent of [false, true]) {
      const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
      const canvas = new FakeCanvas(fake.gl, 64, 48);
      const engine = await createEngine(canvas.canvas, {
        backend: 'webgl2', fixedDt: 1 / 60, transparent, gpu: { disableFeatures: disabled ? ['EXT_color_buffer_float'] : [] },
      });
      const attributes = canvas.attributes[canvas.asked.indexOf('webgl2')] as WebGLContextAttributes;
      assert.equal(attributes.alpha, transparent);
      assert.equal(attributes.premultipliedAlpha, true);
      // A scene created with auto exposure on loads the bloom chain and its meter (gl/renderer.ts loadPost).
      engine.post.autoExposure = true;
      const scene = await engine.createScene(content());
      engine.post.autoExposure = false;
      const sources = fake.named('shaderSource').map(c => c[2] as string);
      const output = sources.filter(s => s.includes('uniform highp sampler3D lutTex;'));
      assert.deepEqual(output, [outputFragmentGlsl(disabled, transparent)]);
      // The meter exists with the bloom chain, on float colour only.
      assert.equal(sources.includes(EXPOSURE_TRANSPARENT_GLSL), transparent && !disabled);
      assert.equal(sources.includes(EXPOSURE_FRAGMENT_GLSL), !transparent && !disabled);
      for (const stage of ['first', 'down', 'up'] as const) assert.equal(sources.includes(bloomFragmentGlsl(stage, transparent)), !disabled);
      scene.clearColor.set([3, 1, 0.5]);
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      engine.frame(scene, camera, 0);
      const color = fake.named('clearBufferfv').find(c => c[1] === fake.gl.COLOR)![3] as Float32Array;
      const opaqueClear = disabled ? [0.75, 0.25, 0.125, 1] : [3, 1, 0.5, 1];
      assert.deepEqual([...color], transparent ? [0, 0, 0, 0] : opaqueClear);
      engine.destroy();
    }
  });
}

test('output variants: the transparent texts straighten the scene taps and write premultiplied coverage', () => {
  assert.notEqual(OUTPUT_TRANSPARENT_WGSL, outputWgsl);
  assert.match(OUTPUT_TRANSPARENT_WGSL, /return select\(vec3f\(0\.0\), c\.rgb \/ c\.a, c\.a > 0\.0\);/);
  assert.match(OUTPUT_TRANSPARENT_WGSL, /var alpha = sceneAlpha\(uv\);/);
  assert.match(OUTPUT_TRANSPARENT_WGSL, /hdr = debugRamp\(v\.uv\); alpha = 1\.0;/);
  assert.match(OUTPUT_TRANSPARENT_WGSL, /return vec4f\(clamp\(srgb, vec3f\(0\.0\), vec3f\(1\.0\)\) \* alpha, alpha\);/);
  assert.doesNotMatch(outputWgsl, /alpha/);
  for (const compressed of [false, true]) {
    const opaque = outputFragmentGlsl(compressed), clear = outputFragmentGlsl(compressed, true);
    assert.equal(outputFragmentGlsl(compressed, false), opaque);
    assert.doesNotMatch(opaque, /straight\(/);
    // Straight before decoding: the 8-bit target premultiplied the compressed range.
    assert.match(clear, /decodeScene\(straight\(textureLod\(sceneColor/);
    assert.match(clear, /hdr = decodeScene\(straight\(texel\)\);\n {4}alpha = texel\.a;/);
    assert.match(clear, /alpha = textureLod\(sceneColor, min\(tc, post\.sceneUv\.zw\), 0\.0\)\.a;/);
    assert.match(clear, /fragColor = vec4\(clamp\(srgb, 0\.0, 1\.0\) \* alpha, alpha\);/);
  }
  assert.throws(() => editText('a b', [['c', 'd', 1]], 'probe'), /probe: an edit expects 1 of "c", the text has 0/);
});

test('exposure meters: a transparent canvas weights each bloom texel by its coverage and holds the adapted value when nothing is drawn', () => {
  for (const [opaque, clear] of [[exposureWgsl, EXPOSURE_TRANSPARENT_WGSL], [EXPOSURE_FRAGMENT_GLSL, EXPOSURE_TRANSPARENT_GLSL]]) {
    assert.doesNotMatch(opaque, /texel\.a/);
    // The straight luminance of the premultiplied texel, weighted by what covers it.
    assert.match(clear, /if \(texel\.a > 0\.0\) \{\n {8}sum \+= log2\(clamp\(l \/ texel\.a, 1e-5, 6e4\)\) \* w \* texel\.a;\n {8}wsum \+= w \* texel\.a;\n {6}\}/);
  }
  assert.match(EXPOSURE_TRANSPARENT_WGSL, /let metered = select\(state\[0\], sum \/ wsum, wsum > 0\.0\);/);
  assert.match(EXPOSURE_TRANSPARENT_GLSL, /vec4 s = texelFetch\(state, ivec2\(0\), 0\);\n {2}float metered = wsum > 0\.0 \? sum \/ wsum : s\.x;/);
});

test('bloom chains: a transparent canvas carries the coverage in the downsamples alpha; the colour and the upsample are unchanged', () => {
  assert.doesNotMatch(bloomWgsl, /down13Alpha/);
  assert.match(BLOOM_TRANSPARENT_WGSL, /return vec4f\(safe, down13Alpha\(v\.uv \* post\.sceneUv\.xy, post\.bloom\.zw, post\.sceneUv\.zw\)\);/);
  assert.match(BLOOM_TRANSPARENT_WGSL, /return vec4f\(down13\(v\.uv, o, vec2f\(1\.0\), false\), down13Alpha\(v\.uv, o, vec2f\(1\.0\)\)\);/);
  assert.match(BLOOM_TRANSPARENT_WGSL, /return vec4f\(up9\(v\.uv, o\), 1\.0\);/);
  assert.match(BLOOM_TRANSPARENT_WGSL, /return s \* \(1\.0 \/ 16\.0\);/);
  assert.equal(bloomFragmentGlsl('up', true), bloomFragmentGlsl('up'));
  assert.match(bloomFragmentGlsl('first', true), /finite\(c\.b, m\.b\), down13Alpha\(uv \* post\.sceneUv\.xy, post\.bloom\.zw, post\.sceneUv\.zw\)\);/);
  assert.match(bloomFragmentGlsl('down', true), /fragColor = vec4\(down13\(uv, o, vec2\(1\.0\), false\), down13Alpha\(uv, o, vec2\(1\.0\)\)\);/);
  for (const stage of ['first', 'down'] as const) assert.doesNotMatch(bloomFragmentGlsl(stage), /down13Alpha/);
  // down13's box weights: four centre taps of 1/8, then 1/32, 2/32 and 4/32 for the outer corners, edges and centre.
  const weights = 4 * 0.125 + 4 / 32 + 4 * 2 / 32 + 4 / 32;
  assert.equal(weights, 1);
});
