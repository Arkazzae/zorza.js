// Drawing straight into the canvas (src/render/direct-pass.ts, FRAME_DIRECT in src/render/forward-frame.ts): the
// direct text wraps the solid entry points once in every module kind and in a light hook's composition, a variant that
// blends, is glass, additive, an impostor or in display colour keeps the HDR way, each post setting that needs the HDR
// scene colour turns the frame back to it, and on the fake WebGPU a scene draws straight in by default, goes the HDR
// way while bloom, a screen hook, a camera view, a transparent canvas, an editable scene, lines or display fog asks for
// it, comes back, and switching compiles nothing late and creates nothing once both ways have run; a resize while
// drawing straight in resizes the HDR targets the next HDR frame makes; and the direct pass's frame work allocates
// nothing on the JS heap.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  forwardModuleWgsl, loadImpostorText, MODULE_CLEARCOAT, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_GLASS, MODULE_IMPOSTOR, MODULE_MORPH, MODULE_PLACED,
  MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import { createEngine, lookAt, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/render/content-types.ts';
import { createDrawList } from '../../src/render/draw-list.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import { directSettingsOk, executeDirectPass, initDirectPass, type DirectScene } from '../../src/render/direct-pass.ts';
import type { ChunkVisibility, ForwardPass } from '../../src/render/forward-pass.ts';
import { DIRECT_NAMES, directReady, FRAME_DIRECT, FRAME_NO_SHADOWS, FRAME_TYPICAL, frameSpecializedWgsl } from '../../src/render/forward-frame.ts';
import { checkHookDesc, engineModuleNames, hookForwardWgsl, type HookDef } from '../../src/render/hooks.ts';
import type { PostChain } from '../../src/render/post-chain.ts';
import { createPostSettings, type PostSettings } from '../../src/render/post-settings.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';
import { installFakeWebGpu } from './fakes.ts';

const count = (t: string, s: string): number => t.split(s).length - 1;
const ENTRY = (name: string): string => `@fragment\nfn ${name}(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {`;
const SOLID_KINDS = [
  0, MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_SPECULAR, MODULE_FOG, MODULE_STRETCH, MODULE_CLEARCOAT,
  MODULE_PLACED | MODULE_EXTENDED | MODULE_SPECULAR | MODULE_FOG,
];

function assertDirect(text: string, what: string): void {
  const direct = frameSpecializedWgsl(text, FRAME_TYPICAL | FRAME_DIRECT, what);
  for (const [entry, inner] of [['fs_opaque', 'directSolidOpaque'], ['fs_mask', 'directSolidMask']]) {
    assert.equal(count(direct, ENTRY(entry)), 1, `${what}: one ${entry}, the wrapper`);
    assert.equal(count(direct, `fn ${inner}(in: VsOut, front: bool) -> vec4f {`), 1, `${what}: the solid entry became ${inner}`);
    assert.equal(count(direct, `let c = ${inner}(in, front);`), 1, `${what}: the wrapper calls it once`);
  }
  assert.equal(count(direct, 'directColor('), 3, `${what}: one definition, a call per wrapper`);
  // The frame set's conditions are as the HDR way's text has them: FRAME_DIRECT only appends.
  assert.ok(direct.startsWith(frameSpecializedWgsl(text, FRAME_TYPICAL, what).split(ENTRY('fs_opaque'))[0]), what);
  const names = engineModuleNames(direct);
  for (const n of DIRECT_NAMES) assert.ok(names.has(n), `${what}: declares ${n}`);
}

test('the direct text wraps the solid entry points once, in every solid module kind and a light hook\'s composition', async () => {
  await loadImpostorText();
  for (const f of SOLID_KINDS) {
    const text = forwardModuleWgsl(f);
    assert.ok(directReady(text), `module ${f}`);
    assertDirect(text, `module ${f}`);
  }
  for (const f of [MODULE_GLASS, MODULE_DISPLAY_COLOR | MODULE_FOG]) assert.ok(directReady(forwardModuleWgsl(f)), `module ${f}: its text could, its variants are refused`);
  assert.equal(directReady(forwardModuleWgsl(MODULE_IMPOSTOR)), false, 'the impostor writes its own entry points');
  const names = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
  const def: HookDef = { id: 1, ...checkHookDesc({ name: 'toon', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }' }, names) };
  assertDirect(hookForwardWgsl(forwardModuleWgsl(0), def), 'hooked');
  assertDirect(frameSpecializedWgsl(hookForwardWgsl(forwardModuleWgsl(0), def), 0, 'hooked'), 'hooked, set 0');
  assert.ok(frameSpecializedWgsl(forwardModuleWgsl(0), FRAME_NO_SHADOWS | FRAME_DIRECT, 'lean').includes('if (false) {'));
  assert.throws(() => frameSpecializedWgsl('fn f() {}', FRAME_DIRECT, 'bare'), /bare: drawing straight into the canvas expects one fs_opaque, the text has 0/);
});

test('the dither and the colour path are the output pass\'s: exposure, tone mapper and dither come from the frame uniform', () => {
  const direct = frameSpecializedWgsl(forwardModuleWgsl(0), FRAME_DIRECT, 'forward');
  assert.ok(direct.includes('noise * (frame.post.y / 255.0)'), 'the dither amount is the frame\'s');
  assert.ok(direct.includes('directIgn(p) + directIgn(p + vec2f(37.0, 17.0)) - 1.0'), 'triangular noise from two taps');
  assert.ok(/fn displaySurface\(hdr: vec3f\) -> vec3f \{[^}]*frame\.exposure\.x[^}]*frame\.post\.z/.test(direct), 'exposure and tone mapper from the frame');
  assert.ok(direct.includes('directColor(c.rgb, in.clip.xy)'), 'at the pixel centre');
});

function settings(change: Partial<PostSettings> = {}, lutNeutral = true): PostChain {
  return { settings: { ...createPostSettings(), ...change }, lutNeutral } as unknown as PostChain;
}

test('each post setting that needs the HDR scene colour sends the frame the HDR way', () => {
  assert.equal(directSettingsOk(settings(), 1), true, 'the defaults draw straight in');
  assert.equal(directSettingsOk(settings({ dither: 0, toneMapper: 'aces' }), 1), true, 'dither and the tone mapper are in the material (and scene.exposure: the frame uniform)');
  const hdr: [string, Partial<PostSettings>][] = [
    ['off', { directOutput: false }], ['bloom', { bloom: 0.04 }], ['depth of field', { depthOfField: true }], ['auto exposure', { autoExposure: true }],
    ['vignette', { vignette: 0.3 }], ['grain', { grain: 0.05 }], ['debug ramp', { debugRamp: true }], ['dynamic resolution', { dynamicResolution: true }],
    ['render scale', { renderScale: 0.75 }], ['temporal antialiasing', { taa: true }], ['screen-space reflections', { ssr: true }],
  ];
  for (const [what, change] of hdr) assert.equal(directSettingsOk(settings(change as Partial<PostSettings>), 1), false, what);
  assert.equal(directSettingsOk(settings({ lutStrength: 1 } as Partial<PostSettings>, false), 1), false, 'a colour LUT');
  assert.equal(directSettingsOk(settings({ lutStrength: 0 } as Partial<PostSettings>, false), 1), true, 'a LUT at strength 0');
  assert.equal(directSettingsOk(settings({ lutStrength: 1 } as Partial<PostSettings>, true), 1), true, 'the neutral LUT');
  assert.equal(directSettingsOk(settings(), 0.85), false, 'a tier that caps the render scale below 1');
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
const content = (material: MaterialDesc = { name: 'm', baseColorFactor: [1, 1, 1, 1] }): SceneContent => ({
  meshes: [quad()], textures: [], materials: [material], statics: [{ mesh: 0, position: [0, 0, 0] }],
  lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], intensity: 1, castShadows: true }],
} as unknown as SceneContent);
const KINDS = ['texture', 'bindGroup', 'bundle', 'pipeline', 'buffer', 'shaderModule', 'querySet', 'sampler'] as const;

test('a scene draws straight into the canvas by default, goes the HDR way while bloom is on and comes back, allocating nothing', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const scene = await engine.createScene(content());
    let t = 0;
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.direct, true, 'the default draws straight in');
    assert.ok([...fake.live].some((r) => r.kind === 'texture' && r.label === 'canvas colour msaa'), 'the MSAA target is the canvas format\'s');
    engine.post.bloom = 0.04;
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.direct, false, 'bloom needs the HDR scene colour');
    engine.post.bloom = 0;
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.direct, true, 'and back');
    // Both ways have run: switching every frame creates nothing more.
    const before = KINDS.map((k) => fake.created[k] ?? 0);
    for (let i = 0; i < 8; i++) {
      engine.post.bloom = i % 2 === 0 ? 0.04 : 0;
      engine.frame(scene, camera, t += 16);
      assert.equal(engine.stats.direct, i % 2 === 1);
    }
    assert.deepEqual(KINDS.map((k) => fake.created[k] ?? 0), before, KINDS.join());
    engine.post.directOutput = false;
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.direct, false, 'the game can turn it off');
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
    engine.destroy();
    assert.equal([...fake.live].filter((r) => r.label === 'canvas colour msaa' || r.label === 'canvas depth').length, 0, 'the targets go with the engine');
  } finally {
    fake.restore();
  }
});

test('a frame goes the HDR way for what needs the scene colour: a screen hook, a camera view, a blended item, a transparent canvas, edits, lines, display fog', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    let t = 0;
    const way = async (options: SceneOptions | undefined, material?: MaterialDesc): Promise<boolean> => {
      const scene = await engine.createScene(content(material), options);
      engine.frame(scene, camera, t += 16);
      const direct = engine.stats.direct;
      scene.destroy();
      return direct;
    };
    assert.equal(await way(undefined), true);
    assert.equal(await way({ screen: { name: 'invert', wgsl: 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return 1.0 - color; }' } }), false, 'a screen hook');
    assert.equal(await way(undefined, { name: 'glass', baseColorFactor: [1, 1, 1, 0.5], alphaMode: 'blend' } as MaterialDesc), false, 'a blended material');
    assert.equal(await way({ editable: true }), false, 'an editable scene');
    assert.equal(await way({ lines: true }), false, 'lines');
    assert.equal(await way({ fog: { space: 'srgb', density: 0.05, color: [0.5, 0.5, 0.5] } } as SceneOptions), false, 'display fog');
    assert.equal(await way({ fog: { density: 0.05, color: [0.5, 0.5, 0.5] } } as SceneOptions), true, 'scene fog is in the material');
    const scene = await engine.createScene(content());
    const views = await engine.prepareViews(scene, [{ camera }]);
    engine.frameViews(scene, views, t += 16);
    assert.equal(engine.stats.direct, false, 'camera views');
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.direct, true, 'the same scene without views');
    views.release();
    scene.destroy();
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
    const clear = await createEngine(fake.canvas, { tier: 'high', transparent: true });
    const s = await clear.createScene(content());
    clear.frame(s, clear.createCamera(), 16);
    assert.equal(clear.stats.direct, false, 'a transparent canvas');
    s.destroy();
    clear.destroy();
    const low = await createEngine(fake.canvas, { tier: 'low' });
    const l = await low.createScene(content());
    low.frame(l, low.createCamera(), 16);
    assert.equal(low.stats.direct, false, 'a tier that renders below full size');
    l.destroy();
    low.destroy();
  } finally {
    fake.restore();
  }
});

test('a resize while drawing straight in: the next HDR frame makes its targets at the new size; nothing is misused', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const scene = await engine.createScene(content());
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.direct, true);
    const sized = (label: string): number[] => [...fake.live].filter((r) => r.kind === 'texture' && r.label === label)
      .map((r) => (r as unknown as { width: number }).width);
    assert.deepEqual(sized('canvas colour msaa'), [64]);
    fake.canvas.width = 96; fake.canvas.height = 72;
    engine.resize(96, 72, 1);
    engine.frame(scene, camera, 32);
    assert.equal(engine.stats.direct, true);
    assert.deepEqual(sized('canvas colour msaa'), [96], 'the direct target follows the canvas');
    engine.post.bloom = 0.04;
    engine.frame(scene, camera, 48);
    assert.equal(engine.stats.direct, false);
    const widths = [...fake.live].filter((r) => r.kind === 'texture' && (r as unknown as { sampleCount: number }).sampleCount > 1)
      .map((r) => `${r.label}:${(r as unknown as { width: number }).width}`);
    assert.ok(widths.length >= 3 && widths.every((w) => w.endsWith(':96')), widths.join());
    engine.post.bloom = 0;
    engine.frame(scene, camera, 64);
    assert.equal(engine.stats.direct, true);
    assert.deepEqual(fake.misuse, []);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a direct frame after an HDR frame at a lower render scale reports full size; the low tier compiles no direct set', async () => {
  const fake = installFakeWebGpu({ width: 200, height: 100 });
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const scene = await engine.createScene(content());
    engine.post.renderScale = 0.75;
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.direct, false);
    assert.equal(engine.stats.renderScale, 0.75);
    assert.deepEqual([engine.stats.renderWidth, engine.stats.renderHeight], [150, 75]);
    engine.post.renderScale = 1;
    engine.frame(scene, camera, 32);
    assert.equal(engine.stats.direct, true);
    assert.equal(engine.stats.renderScale, 1, 'not the last HDR frame\'s scale');
    assert.deepEqual([engine.stats.renderWidth, engine.stats.renderHeight], [200, 100]);
    scene.destroy();
    engine.destroy();
    const low = await createEngine(fake.canvas, { tier: 'low' });
    const l = await low.createScene(content());
    assert.equal((l.internal as unknown as { direct: unknown }).direct, null, 'no FRAME_DIRECT pipelines or bundles at a tier below full size');
    l.destroy();
    low.destroy();
  } finally {
    fake.restore();
  }
});

test('the direct pass\'s frame work (the settings test, the bundles, the dynamic draws) allocates nothing', () => {
  const pass = initDirectPass('bgra8unorm', 4, undefined);
  pass.msaaView = {} as GPUTextureView;
  const batches = [1, 2, 4, 8, 16, 32].map((n) => new Array<GPURenderBundle>(n));
  const fpass = { pending: new Array<GPURenderBundle>(64), batches } as unknown as ForwardPass;
  const rp = { executeBundles() {}, end() {}, setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, drawIndexed() {} };
  const encoder = { beginRenderPass: () => rp } as unknown as GPUCommandEncoder;
  const bundles = Array.from({ length: 40 }, (_, i) => (i % 3 === 2 ? null : ({ label: `b${i}` } as unknown as GPURenderBundle)));
  const scene = { frame: FRAME_DIRECT, bundles, resources: {} } as unknown as DirectScene;
  const vis = { visible: Int32Array.from({ length: 40 }, (_, i) => i), visibleCount: 40, blend: new Int32Array(0), blendCount: 0 } as ChunkVisibility;
  const dyn = { list: createDrawList(0) } as unknown as DynamicSet;
  const chain = settings();
  const canvas = {} as GPUTextureView;
  let drawn = 0;
  checkFrameAllocations('direct frames', (frames) => {
    for (let f = 0; f < frames; f++) {
      vis.visibleCount = 20 + (f % 21);
      if (directSettingsOk(chain, 1)) drawn += 1 + executeDirectPass(pass, fpass, encoder, canvas, scene, vis, dyn);
    }
  }, 4, { frames: 20000 });
  assert.ok(drawn > 0);
});
