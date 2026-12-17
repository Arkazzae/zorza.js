// Screen hooks (src/render/screen-hooks.ts, RFC 20 rung 1 `screen`): the description is checked by the portable
// subset with the stage signatures and the output module's names; composing edits the output pass's text at its
// anchors only for the stages a hook declares; parameters pack into one block the scene writes; a scene with a hook
// adds one pipeline and no pass, and a scene without one keeps the engine's output pipeline.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { hookGlsl } from '../../src/gpu/hooks/wgsl-glsl.ts';
import { engineModuleNames } from '../../src/render/hooks.ts';
import {
  checkScreenHookDesc, composeScreenHook, MAX_SCREEN_HOOKS, OUTPUT_BLOOM_TAP, OUTPUT_DOF_TAP, SCREEN_ENGINE_NAMES, screenHookOf, screenParamValues, setScreenParam,
  type ScreenHookDef, type ScreenHookDesc,
} from '../../src/render/screen-hooks.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GL_OUTPUT_BLOOM_TAP, GL_OUTPUT_DOF_TAP, GL_OUTPUT_SCENE_TAP, outputFragmentGlsl } from '../../shaders/gl/output.glsl.ts';
import { composeGlScreenHook } from '../../src/render/gl/screen-hooks.ts';
import { installFakeWebGpu } from './fakes.ts';

const NAMES = engineModuleNames(outputWgsl, OUTPUT_TRANSPARENT_WGSL);
const IDENTITY: ScreenHookDesc = {
  name: 'identity',
  wgsl: `fn distort(c: ScreenHookIn) -> vec2f { return c.uv; }
fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }
fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }`,
};
const HAZE: ScreenHookDesc = {
  name: 'haze',
  params: { strength: 'f32', tint: 'vec3f', centre: 'vec2f' },
  wgsl: `fn wobble(c: ScreenHookIn) -> f32 { return sin(c.uv.y * 40.0 + c.time * 3.0); }
fn distort(c: ScreenHookIn) -> vec2f { return c.uv + vec2f(wobble(c) * c.params.strength / c.size.x, 0.0); }
fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.tint + sceneColorAt(c.params.centre) * 0.0; }`,
};

test('each stage may come alone; one with none, or with another signature, is refused', () => {
  for (const [stage, text] of [
    ['distort', 'fn distort(c: ScreenHookIn) -> vec2f { return c.uv; }'],
    ['grade', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }'],
    ['display', 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color; }'],
  ] as const) {
    const def = checkScreenHookDesc({ name: stage, wgsl: text }, NAMES);
    assert.deepEqual([def.distort, def.grade, def.display], [stage === 'distort', stage === 'grade', stage === 'display']);
    assert.equal(def.blocks, 0);
  }
  assert.throws(() => checkScreenHookDesc({ name: 'none', wgsl: 'fn helper() -> f32 { return 1.0; }' }, NAMES), /declares none of fn distort, fn grade and fn display/);
  assert.throws(() => checkScreenHookDesc({ name: 'bad', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec4f) -> vec4f { return hdr; }' }, NAMES),
    /grade must be fn grade\(c: ScreenHookIn, hdr: vec3f\) -> vec3f/);
  assert.throws(() => checkScreenHookDesc({ name: 'bad', wgsl: 'fn distort(uv: vec2f) -> vec2f { return uv; }' }, NAMES), /distort must be fn distort\(c: ScreenHookIn\) -> vec2f/);
  assert.throws(() => checkScreenHookDesc({ name: 'bad', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { discard; }' }, NAMES), /discard/);
  assert.throws(() => checkScreenHookDesc({ name: '9lives', wgsl: IDENTITY.wgsl }, NAMES), /is not a letter followed by/);
});

test('a hook may not take a name of the output shader, of the composition, or one GLSL reserves', () => {
  for (const taken of ['sceneTap', 'hash01', 'post', 'frame', 'sceneColor', 'fs_output', 'screenHookIn', 'screenParams']) {
    assert.throws(() => checkScreenHookDesc({ name: 'clash', wgsl: `fn ${taken}() -> f32 { return 1.0; }\n${IDENTITY.wgsl}` }, NAMES), /rename it|is declared/, taken);
  }
  assert.throws(() => checkScreenHookDesc({ name: 'clash', wgsl: `fn sceneColorAt(uv: vec2f) -> vec3f { return vec3f(uv, 1.0); }\n${IDENTITY.wgsl}` }, NAMES));
  assert.throws(() => checkScreenHookDesc({ name: 'clash', wgsl: `fn sample(x: f32) -> f32 { return x; }\n${IDENTITY.wgsl}` }, NAMES), /GLSL reserves/);
  assert.throws(() => checkScreenHookDesc({ name: 'clash', wgsl: IDENTITY.wgsl, params: { loop: 'f32' } }, NAMES), /screen hook clash: parameter name loop is a word WGSL reserves/);
});

test('parameters pack in declaration order within vec4f, 16 floats at most; the composed module reads them by swizzle', () => {
  const def = checkScreenHookDesc(HAZE, NAMES);
  assert.deepEqual(def.params.map((p) => [p.name, p.offset, p.width]), [['strength', 0, 1], ['tint', 1, 3], ['centre', 4, 2]]);
  assert.equal(def.blocks, 2);
  const text = composeScreenHook(outputWgsl, def);
  assert.match(text, /@group\(1\) @binding\(0\) var<uniform> screenParams: array<vec4f, 2>;/);
  assert.match(text, /ScreenHookParams\(screenParams\[0\]\.x, screenParams\[0\]\.yzw, screenParams\[1\]\.xy\)/);
  assert.throws(() => checkScreenHookDesc({ ...HAZE, params: { a: 'vec4f', b: 'vec4f', c: 'vec4f', d: 'vec4f', e: 'f32' } }, NAMES), /at most 16 floats/);
  assert.throws(() => checkScreenHookDesc({ ...HAZE, params: { Strength: 'f32' } }, NAMES), /lower-case letter/);
  // A hook without parameters binds no group 1 and its input has no params field.
  const plain = composeScreenHook(outputWgsl, checkScreenHookDesc(IDENTITY, NAMES));
  assert.ok(!plain.includes('screenParams') && !plain.includes('ScreenHookParams'));
});

test('composing edits only the stages the hook declares, at their places, in both canvas variants', () => {
  for (const base of [outputWgsl, OUTPUT_TRANSPARENT_WGSL]) {
    const all = composeScreenHook(base, checkScreenHookDesc(IDENTITY, NAMES));
    const count = (t: string, s: string): number => t.split(s).length - 1;
    assert.equal(count(all, 'let tapUv = distort(hc);'), 1);
    assert.equal(count(all, OUTPUT_DOF_TAP.replace('v.uv', 'tapUv')), 4);
    assert.equal(count(all, OUTPUT_BLOOM_TAP.replace('v.uv', 'tapUv')), 1);
    assert.equal(count(all, OUTPUT_DOF_TAP) + count(all, OUTPUT_BLOOM_TAP), 0);
    // grade after the bloom mix and before the debug ramp, vignette and exposure; display after the LUT, before grain.
    const at = (s: string): number => { const i = all.indexOf(s); assert.ok(i >= 0, s); return i; };
    assert.ok(at('FLAG_BLOOM) != 0u') < at('hdr = grade(hc, hdr);') && at('hdr = grade(hc, hdr);') < at('if (debugRampOn)'));
    assert.ok(at('hdr = grade(hc, hdr);') < at('FLAG_VIGNETTE) != 0u') && at('FLAG_LUT) != 0u') < at('srgb = display(hc, srgb);'));
    assert.ok(at('srgb = display(hc, srgb);') < at('FLAG_GRAIN) != 0u'));
    // A grade-only hook leaves the taps at the canvas uv.
    const grade = composeScreenHook(base, checkScreenHookDesc({ name: 'g', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' }, NAMES));
    assert.equal(count(grade, OUTPUT_DOF_TAP), 4);
    assert.equal(count(grade, OUTPUT_BLOOM_TAP), 1);
    assert.ok(!grade.includes('distort(') && !grade.includes('display(hc'));
    assert.ok(grade.includes('let uv = v.uv * post.sceneUv.xy;'));
  }
  // The transparent variant reads its coverage at the distorted uv too.
  assert.match(composeScreenHook(OUTPUT_TRANSPARENT_WGSL, checkScreenHookDesc(IDENTITY, NAMES)), /let uv = tapUv \* post\.sceneUv\.xy;[^]*var alpha = sceneAlpha\(uv\);/);
});

test('the written-out engine names are what the WGSL output shader declares', () => {
  assert.deepEqual([...SCREEN_ENGINE_NAMES].sort(), [...NAMES].sort());
});

test('WebGL 2 composes the stages at their places in each output variant; a GL-only name takes another spelling', () => {
  const count = (t: string, x: string): number => t.split(x).length - 1;
  const moved = (tap: string): string => tap.replace('vec2(v_uv.x, 1.0 - v_uv.y)', 'vec2(tapUv.x, 1.0 - tapUv.y)');
  for (const compressed of [false, true]) {
    for (const transparent of [false, true]) {
      const base = outputFragmentGlsl(compressed, transparent);
      const all = composeGlScreenHook(base, checkScreenHookDesc(IDENTITY, NAMES));
      assert.equal(count(all, 'vec2 tapUv = distort(hc);'), 1);
      assert.equal(count(all, '&& all(equal(tapUv, v_uv))) {'), 1, 'a moved pixel leaves the texel fetch');
      for (const tap of [GL_OUTPUT_SCENE_TAP, GL_OUTPUT_DOF_TAP, GL_OUTPUT_BLOOM_TAP]) {
        assert.equal(count(all, tap), 0);
        assert.equal(count(all, moved(tap)), 1);
      }
      const at = (x: string): number => { const i = all.indexOf(x); assert.ok(i >= 0, x); return i; };
      assert.ok(at('FLAG_BLOOM) != 0u) {\n    hdr = mix') < at('hdr = grade_(hc, hdr);') && at('hdr = grade_(hc, hdr);') < at('if (debugRampOn)'));
      assert.ok(at('FLAG_LUT) != 0u)') < at('srgb = display(hc, srgb);') && at('srgb = display(hc, srgb);') < at('FLAG_GRAIN) != 0u'));
      if (transparent) assert.match(all, /vec2 tc = vec2\(tapUv\.x, 1\.0 - tapUv\.y\)[^]*alpha = textureLod\(sceneColor, min\(tc,/);
      // A grade alone keeps the taps and the texel fetch as they are.
      const grade = composeGlScreenHook(base, checkScreenHookDesc({ name: 'g', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }' }, NAMES));
      for (const tap of [GL_OUTPUT_SCENE_TAP, GL_OUTPUT_DOF_TAP, GL_OUTPUT_BLOOM_TAP]) assert.equal(count(grade, tap), 1);
      assert.ok(!grade.includes('tapUv') && !grade.includes('display(hc'));
    }
  }
  // decodeScene is the GL shader's alone: WebGPU accepts the name, and GL spells the hook's another way.
  const def = checkScreenHookDesc({ name: 'gl', wgsl: 'fn decodeScene(x: vec3f) -> vec3f { return x * 2.0; }\nfn display(c: ScreenHookIn, color: vec3f) -> vec3f { return decodeScene(color); }' }, NAMES);
  const text = composeGlScreenHook(outputFragmentGlsl(false), def);
  assert.equal(count(text, 'vec3 decodeScene(vec3 c)'), 1, "the engine's keeps its name");
  assert.match(text, /vec3 decodeScene_\(vec3 x\)/);
  assert.match(text, /return decodeScene_\(color\);/);
});

test('the stages translate to GLSL ES 3.00 for WebGL 2', () => {
  const glsl = hookGlsl(checkScreenHookDesc(HAZE, NAMES).module);
  assert.match(glsl, /vec2 distort\(ScreenHookIn c\)/);
  assert.match(glsl, /vec3 grade\(ScreenHookIn c, vec3 hdr\)/);
  assert.match(glsl, /sceneColorAt\(c\.params\.centre\)/);
  assert.ok(!glsl.includes('struct ScreenHookIn'), 'the environment is the engine\'s to declare');
});

test('an engine keeps 64 screen hook names for its life; a known name returns its hook, another source is refused', () => {
  const registry = new Map<string, ScreenHookDef>();
  const def = (name: string, wgsl = IDENTITY.wgsl): ScreenHookDef => checkScreenHookDesc({ name, wgsl }, NAMES);
  const first = def('h0');
  assert.equal(screenHookOf(registry, first, false), null);
  assert.equal(registry.size, 0, 'a lookup registers nothing');
  assert.equal(screenHookOf(registry, first, true), first);
  for (let k = 1; k < MAX_SCREEN_HOOKS; k++) screenHookOf(registry, def(`h${k}`), true);
  assert.equal(registry.size, 64);
  assert.equal(screenHookOf(registry, def('h0'), false), first);
  assert.throws(() => screenHookOf(registry, def('h0', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr; }'), false), /keep their name for the engine's life/);
  assert.throws(() => screenHookOf(registry, def('h64'), false), /at most 64 screen hooks in its life/);
});

test('screenParams start the values; setScreenParam writes one and marks the block', () => {
  const def = checkScreenHookDesc(HAZE, NAMES);
  const v = screenParamValues(def, { tint: [1, 0.5, 0.25], centre: [0.5, 0.5] });
  assert.deepEqual([...v.data], [0, 1, 0.5, 0.25, 0.5, 0.5, 0, 0]);
  assert.equal(v.dirty, true);
  v.dirty = false;
  setScreenParam(v, 'strength', 2);
  setScreenParam(v, 'centre', 0.25, 0.75);
  assert.deepEqual([...v.data], [2, 1, 0.5, 0.25, 0.25, 0.75, 0, 0]);
  assert.equal(v.dirty, true);
  assert.throws(() => screenParamValues(def, { speed: 1 }), /'speed' is not a parameter of screen hook 'haze' \(strength, tint, centre\)/);
  assert.throws(() => screenParamValues(def, { tint: 1 }), /tint is a vec3f, which takes 3 numbers/);
  assert.throws(() => setScreenParam(v, 'tint', 1, 2), /tint is a vec3f: 3 finite numbers/);
  assert.throws(() => setScreenParam(v, 'speed', 1), /has no parameter speed/);
});

function quad(): MeshDesc {
  const stride = 24, vertices = new Uint8Array(4 * stride), dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * stride, u * 65535, true);
    dv.setUint16(k * stride + 2, v * 65535, true);
    dv.setUint16(k * stride + 6, 65535, true);
    dv.setInt16(k * stride + 12, 32767, true);
  });
  return {
    name: 'q', layout: 'static', vertexCount: 4, vertices, indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [0, 0, 0], aabbMax: [1, 1, 0], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  };
}
const MATERIAL: MaterialDesc = { name: 'm', baseColorFactor: [1, 1, 1, 1] };

test('a scene with a screen hook adds one pipeline, shared by the next scene with it; one without draws as before', async () => {
  const fake = installFakeWebGpu();
  const labels: string[] = [];
  const paramUploads: number[][] = [];
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Record<string, unknown>> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      for (const k of ['createRenderPipeline', 'createRenderPipelineAsync'] as const) {
        const f = device[k] as ((d: { label?: string }) => unknown) | undefined;
        if (f !== undefined) device[k] = (desc: { label?: string }) => { labels.push(desc.label ?? ''); return f(desc); };
      }
      const queue = device.queue as Record<string, unknown>;
      const writeBuffer = queue.writeBuffer as (...a: unknown[]) => void;
      queue.writeBuffer = (b: { label: string }, offset: number, data: Float32Array, ...rest: unknown[]) => {
        if (b.label === 'screen.params') paramUploads.push([...data]);
        writeBuffer(b, offset, data, ...rest);
      };
      return device;
    };
    return adapter;
  };
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const content: SceneContent = { meshes: [quad()], textures: [], materials: [MATERIAL], statics: [], lights: [] };
    const plain = await engine.createScene(content);
    plain.spawn('q');
    // The effects nobody asked for are issued after the first frame, one pipeline a frame: let them all go out first.
    for (let f = 1; f <= 8; f++) engine.frame(plain, camera, f * 2);
    const before = engine.stats.pipelines, made = labels.length;
    assert.ok(!labels.some((l) => l.startsWith('output.screen')));
    const hooked = await engine.createScene(content, { screen: HAZE, screenParams: { tint: [1, 1, 1] } });
    hooked.spawn('q');
    engine.frame(hooked, camera, 32);
    assert.deepEqual(labels.slice(made).filter((l) => l.startsWith('output')), ['output.screen.haze.bgra8unorm']);
    assert.equal(engine.stats.pipelines, before + 1);
    // Scene.setScreenParam: the next frame uploads the block once; an unchanged value uploads nothing.
    assert.equal(paramUploads.length, 0, 'the values given at creation went up with the buffer');
    hooked.setScreenParam('strength', 2);
    hooked.setScreenParam('centre', 0.25, 0.75);
    engine.frame(hooked, camera, 40);
    assert.deepEqual(paramUploads, [[2, 1, 1, 1, 0.25, 0.75, 0, 0]]);
    hooked.setScreenParam('strength', 2);
    engine.frame(hooked, camera, 44);
    assert.equal(paramUploads.length, 1);
    assert.throws(() => hooked.setScreenParam('tint', 1), /tint is a vec3f: 3 finite numbers/);
    assert.throws(() => plain.setScreenParam('strength', 1), /the scene has no screen hook/);
    // Another scene with the same hook takes its pipeline; one with the name and other source is refused.
    const again = await engine.createScene(content, { screen: HAZE });
    engine.frame(again, camera, 48);
    assert.equal(engine.stats.pipelines, before + 1);
    await assert.rejects(engine.createScene(content, { screen: { ...HAZE, wgsl: HAZE.wgsl.replace('40.0', '41.0') } }), /keep their name for the engine's life/);
    await assert.rejects(engine.createScene(content, { screenParams: { tint: [1, 1, 1] } }), /no screen hook/);
    await assert.rejects(engine.createScene(content, { screen: HAZE, fog: { density: 0.01, space: 'srgb' } }), /display-space fog/);
    // Display colour has no radiance to grade, but may be distorted and displayed.
    const shown = await engine.createScene(content, {
      screen: { name: 'shown', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return 1.0 - color; }' }, fog: { density: 0.01, space: 'srgb' },
    });
    engine.frame(shown, camera, 64);
    engine.frame(plain, camera, 80);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    for (const s of [plain, hooked, again, shown]) s.destroy();
    hooked.setScreenParam('strength', 3); // no-op on a destroyed scene
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('WebGL 2 draws a screen hook with a program of its own per hook, its parameter block written when it changes', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const content: SceneContent = { meshes: [quad()], textures: [], materials: [MATERIAL], statics: [], lights: [] };
    // Each program's fragment text, by the shader attached to it.
    const fragmentOf = (program: unknown): string => {
      const shaders = gl.named('attachShader').filter((c) => c[1] === program).map((c) => c[2]);
      return gl.named('shaderSource').filter((c) => shaders.includes(c[1])).map((c) => c[2] as string).find((t) => t.includes('fragColor')) ?? '';
    };
    const lastOutputProgram = (): unknown => {
      const uses = gl.named('useProgram');
      for (let k = uses.length - 1; k >= 0; k--) if (fragmentOf(uses[k][1]).includes('sceneToDisplay')) return uses[k][1];
      return null;
    };
    const plain = await engine.createScene(content);
    plain.spawn('q');
    engine.frame(plain, camera, 16);
    const engineOutput = lastOutputProgram();
    assert.ok(engineOutput !== null && !fragmentOf(engineOutput).includes('screen hook'));
    const linked = gl.named('linkProgram').length, pipelines = engine.stats.pipelines;
    const hooked = await engine.createScene(content, { screen: HAZE, screenParams: { tint: [1, 1, 1] } });
    hooked.spawn('q');
    assert.equal(gl.named('linkProgram').length, linked + 1, 'one program for the hook');
    engine.frame(hooked, camera, 32);
    assert.equal(engine.stats.pipelines, pipelines + 1);
    const program = lastOutputProgram();
    const text = fragmentOf(program);
    assert.ok(program !== engineOutput && text.includes('// ---- screen hook haze'));
    assert.match(text, /vec2 tapUv = distort\(hc\);/);
    assert.match(text, /all\(equal\(post\.sceneSize\.zw, frame\.output_\.xy\)\) && all\(equal\(tapUv, v_uv\)\)\) \{/);
    // grade takes another spelling: the post block has a field of that name.
    assert.match(text, /hdr = grade_\(hc, hdr\);/);
    assert.match(text, /vec3 grade_\(ScreenHookIn c_, vec3 hdr_\)/);
    assert.match(text, /layout\(std140\) uniform ScreenParams \{ vec4 screenParams\[2\]; \};/);
    // The block is bound for the hooked scene's pass, and written only after a change.
    const binds = gl.named('bindBufferBase').filter((c) => c[2] === 3);
    assert.equal(binds.length, 1, 'the params block at binding 3');
    const writes = (): number => gl.named('bufferSubData').filter((c) => c[1] === gl.gl.UNIFORM_BUFFER && (c[3] as Float32Array).length === 8).length;
    const before = writes();
    engine.frame(hooked, camera, 40);
    assert.equal(writes(), before, 'an unchanged block is not written');
    hooked.setScreenParam('strength', 2);
    engine.frame(hooked, camera, 48);
    assert.equal(writes(), before + 1);
    const last = gl.named('bufferSubData').filter((c) => (c[3] as Float32Array).length === 8).at(-1)!;
    assert.deepEqual([...(last[3] as Float32Array)], [2, 1, 1, 1, 0, 0, 0, 0]);
    // Another scene with the hook takes its program; a plain one draws with the engine's again.
    const again = await engine.createScene(content, { screen: HAZE });
    assert.equal(gl.named('linkProgram').length, linked + 1);
    engine.frame(plain, camera, 56);
    assert.equal(lastOutputProgram(), engineOutput);
    await assert.rejects(engine.createScene(content, { screen: HAZE, fog: { density: 0.01, space: 'srgb' } }), /display-space fog/);
    await assert.rejects(engine.createScene(content, { screenParams: { strength: 1 } }), /no screen hook/);
    await assert.rejects(engine.createScene(content, { screen: { ...HAZE, wgsl: HAZE.wgsl.replace('40.0', '41.0') } }), /keep their name for the engine's life/);
    assert.throws(() => plain.setScreenParam('strength', 1), /the scene has no screen hook/);
    for (const sc of [plain, hooked, again]) sc.destroy();
  } finally {
    engine.destroy();
  }
  assert.deepEqual(gl.misuse, []);
});
