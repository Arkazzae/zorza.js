// Drawing straight into the canvas (src/render/direct-pass.ts, FRAME_DIRECT in src/render/forward-frame.ts): the
// direct text wraps the solid entry points once in every module kind and in a light hook's composition, a variant that
// blends, is glass, additive, an impostor or in display colour keeps the HDR way, each post setting that needs the HDR
// scene colour turns the frame back to it, and on the fake WebGPU a scene draws straight in by default, goes the HDR
// way while bloom, a screen hook, a camera view, a transparent canvas, an editable scene, lines or display fog asks for
// it, comes back, and switching compiles nothing late and creates nothing once both ways have run; a resize while
// drawing straight in resizes the HDR targets the next HDR frame makes; the two ways share one depth target once the
// HDR way's exists at the canvas's size, and temporal antialiasing making the scene depth readable reaches the depth
// both ways draw with; and the direct pass's frame work allocates nothing on the JS heap.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  loadCoatText,
  forwardModuleWgsl, loadImpostorText, MODULE_CLEARCOAT, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_GLASS, MODULE_IMPOSTOR, MODULE_MORPH, MODULE_PLACED,
  MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import { createEngine, lookAt, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createDrawList } from '../../src/render/draw-list.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import { directSettingsOk, executeDirectPass, initDirectPass, type DirectScene } from '../../src/render/direct-pass.ts';
import type { ChunkVisibility, ForwardPass } from '../../src/render/forward-pass.ts';
import { FRAME_DIRECT, FRAME_NO_SHADOWS, FRAME_TYPICAL, frameSpecializedWgsl as specializeFrame } from '../../src/render/forward-frame.ts';
import { DIRECT_NAMES, directReady, directWgsl } from '../../src/render/forward-direct-text.ts';
import { checkHookDesc, engineModuleNames, hookForwardWgsl, type HookDef } from '../../src/render/hooks.ts';
import type { PostChain } from '../../src/render/post-chain.ts';
import { createPostSettings, type PostSettings } from '../../src/render/post-settings.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';
import { viewports } from '../../src/core/viewport.ts';
import { createBackground } from '../../src/render/background.ts';
import { installFakeWebGpu } from './fakes.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The coat text loads as a scene with a coated material loads it (renderer.ts).
await loadCoatText();

const count = (t: string, s: string): number => t.split(s).length - 1;
const ENTRY = (name: string): string => `@fragment\nfn ${name}(in: VsOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {`;
const SOLID_KINDS = [
  0, MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_SPECULAR, MODULE_FOG, MODULE_STRETCH, MODULE_CLEARCOAT,
  MODULE_PLACED | MODULE_EXTENDED | MODULE_SPECULAR | MODULE_FOG,
];

function frameSpecializedWgsl(text: string, frame: number, name: string): string {
  const specialized = specializeFrame(text, frame, name);
  return (frame & FRAME_DIRECT) !== 0 ? directWgsl(specialized, name) : specialized;
}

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
  const anchor = ENTRY('fs_opaque');
  for (const [invalid, count] of [['fn f() {}', 0], [`${anchor}\n${anchor}`, 2]] as const) {
    assert.equal(directReady(invalid), false);
    assert.throws(() => frameSpecializedWgsl(invalid, FRAME_DIRECT, 'bare'), {
      name: 'EngineError',
      message: `bare: drawing straight into the canvas: an edit expects 1 of ${JSON.stringify(anchor)}, the text has ${count}`,
    });
  }
});

test('the dither and the colour path are the output pass\'s: exposure, tone mapper and dither come from the frame uniform', () => {
  const direct = frameSpecializedWgsl(forwardModuleWgsl(0), FRAME_DIRECT, 'forward');
  assert.ok(direct.includes('noise * (frame.post.y / 255.0)'), 'the dither amount is the frame\'s');
  assert.ok(direct.includes('directIgn(p) + directIgn(p + vec2f(37.0, 17.0)) - 1.0'), 'triangular noise from two taps');
  assert.ok(/fn displaySurface\(hdr: vec3f\) -> vec3f \{[^}]*frame\.exposure\.x[^}]*frame\.post\.z/.test(direct), 'exposure and tone mapper from the frame');
  assert.ok(direct.includes('directColor(c.rgb, in.clip.xy)'), 'at the pixel centre');
});

function settings(change: Partial<PostSettings> = {}, lutNeutral = true): PostChain {
  // The defaults with the direct path turned on (it is opt-in since 0.6.0): what each other setting does to it.
  return { settings: { ...createPostSettings(), directOutput: true, ...change }, lutNeutral } as unknown as PostChain;
}

// Every PostSettings field, by what it means to a frame drawn straight into the canvas. A field added to PostSettings
// fails the test below until it is placed: one whose pass reads the HDR scene colour, the scene depth or an earlier
// frame goes in HDR with a value that turns it on, and directSettingsOk (src/render/direct-pass.ts) tests it.
/** The direct way does these itself, in the material. */
const HONOURED: (keyof PostSettings)[] = ['toneMapper', 'dither'];
/** A value of each that needs the HDR way; lutStrength too, with a LUT other than the neutral one (tested apart). */
const HDR: Partial<PostSettings> = {
  directOutput: false, bloom: 0.04, depthOfField: true, autoExposure: true, vignette: 0.3, grain: 0.05, debugRamp: true, dynamicResolution: true,
  renderScale: 0.75, taa: true,
};
/** Parameters of an effect that is itself in HDR, read only while it is on. */
const PARAMETERS: (keyof PostSettings)[] = [
  'bloomRadius', 'grainSeed', 'exposureCompensation', 'autoExposureMin', 'autoExposureMax', 'adaptBrighter', 'adaptDarker', 'focusDistance', 'aperture',
  'maxBlur', 'targetGpuMs', 'sharpen', 'passRepeat', 'taaBlend',
];

test('each post setting that needs the HDR scene colour sends the frame the HDR way; every setting is placed', () => {
  assert.deepEqual(
    Object.keys(createPostSettings()).sort(), [...HONOURED, ...Object.keys(HDR), 'lutStrength', ...PARAMETERS].sort(),
    'a PostSettings field is not placed: does its pass need the HDR way? (directSettingsOk, and the lists above)',
  );
  assert.equal(directSettingsOk(settings(), 1), true, 'the defaults, with directOutput on, draw straight in');
  assert.equal(directSettingsOk(settings({ dither: 0, toneMapper: 'aces' }), 1), true, 'dither and the tone mapper are in the material (and scene.exposure: the frame uniform)');
  for (const [field, on] of Object.entries(HDR)) assert.equal(directSettingsOk(settings({ [field]: on } as Partial<PostSettings>), 1), false, field);
  // A parameter alone, its effect off, changes nothing.
  const other = { ...createPostSettings(), bloomRadius: 0.2, grainSeed: 7, exposureCompensation: 1, autoExposureMin: -1, autoExposureMax: 1, adaptBrighter: 1, adaptDarker: 2,
    focusDistance: 2, aperture: 0.1, maxBlur: 0.05, targetGpuMs: 8, sharpen: 1, passRepeat: 4, taaBlend: 0.3 };
  assert.deepEqual(Object.keys(other).filter((k) => (other as Record<string, unknown>)[k] !== (createPostSettings() as unknown as Record<string, unknown>)[k]).sort(), [...PARAMETERS].sort());
  assert.equal(directSettingsOk(settings({ ...other, directOutput: true }), 1), true, 'parameters of effects that are off');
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
const content = (material: MaterialDesc = { name: 'm', color: [1, 1, 1] }): SceneContent => ({
  meshes: [quad()], textures: [], materials: [material], statics: [{ mesh: 0, position: [0, 0, 0] }],
  lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], intensity: 1, castShadows: true }],
} as unknown as SceneContent);
const KINDS = ['texture', 'bindGroup', 'bundle', 'pipeline', 'buffer', 'shaderModule', 'querySet', 'sampler'] as const;

test('a scene draws straight into the canvas when directOutput is on, goes the HDR way while bloom is on and comes back, allocating nothing', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    engine.post.directOutput = true; // opt-in since 0.6.0 (createPostSettings)
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const scene = await engine.createScene(content());
    let t = 0;
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.direct, true, 'drawn straight in once directOutput is on');
    assert.ok([...fake.live].some((r) => r.kind === 'texture' && r.label === 'canvas colour msaa'), 'the MSAA target is the canvas format\'s');
    const textures = (label: string): number => [...fake.live].filter((r) => r.kind === 'texture' && r.label === label).length;
    assert.deepEqual([textures('canvas depth'), textures('depth')], [1, 0], 'before any HDR frame the pass has a depth of its own');
    engine.post.bloom = 0.04;
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.direct, false, 'bloom needs the HDR scene colour');
    const both = engine.stats.targetBytes;
    engine.post.bloom = 0;
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.direct, true, 'and back');
    // One depth for both ways from here on: the HDR way's, at the canvas's size. 64 × 48, 4 samples, 4 bytes.
    assert.deepEqual([textures('canvas depth'), textures('depth')], [0, 1], 'the pass draws with the HDR way\'s depth and gave its own back');
    assert.equal(both - engine.stats.targetBytes, 64 * 48 * 4 * 4, 'a depth target less');
    // Both ways have run: switching every frame creates nothing more.
    // The effects nobody asked for are issued after the first frame, one pipeline a frame: let them all go out first.
    for (let i = 0; i < 8; i++) engine.frame(scene, camera, t += 16);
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
    engine.post.directOutput = true; // opt-in since 0.6.0 (createPostSettings)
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
    assert.equal(await way(undefined, { name: 'glass', color: [1, 1, 1], alpha: 0.5, alphaMode: 'blend' } as MaterialDesc), false, 'a blended material');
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
    clear.post.directOutput = true; // opt-in since 0.6.0 (createPostSettings)
    const s = await clear.createScene(content());
    clear.frame(s, clear.createCamera(), 16);
    assert.equal(clear.stats.direct, false, 'a transparent canvas');
    s.destroy();
    clear.destroy();
    const low = await createEngine(fake.canvas, { tier: 'low' });
    low.post.directOutput = true; // opt-in since 0.6.0 (createPostSettings)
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
    engine.post.directOutput = true; // opt-in since 0.6.0 (createPostSettings)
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
    assert.deepEqual([sized('canvas depth'), sized('depth')], [[], [96]], 'one depth, the HDR way\'s');
    // A resize the HDR way has not seen: its depth is of the old size, so the pass draws with one of its own until an
    // HDR frame has made the new one, and never with the one that frame replaced.
    fake.canvas.width = 128; fake.canvas.height = 96;
    engine.resize(128, 96, 1);
    engine.frame(scene, camera, 80);
    assert.equal(engine.stats.direct, true);
    assert.deepEqual([sized('canvas depth'), sized('depth')], [[128], [96]]);
    engine.post.bloom = 0.04;
    engine.frame(scene, camera, 96);
    engine.post.bloom = 0;
    engine.frame(scene, camera, 112);
    assert.equal(engine.stats.direct, true);
    assert.deepEqual([sized('canvas depth'), sized('depth')], [[], [128]]);
    engine.frame(scene, camera, 128);
    assert.deepEqual(fake.misuse, []);
    assert.equal(engine.stats.lateCompiles, 0);
    scene.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('temporal antialiasing makes the shared depth readable for both ways: the HDR way\'s, and a depth the direct way makes later', async () => {
  // Medium: no depth of field, so the scene depth starts without TEXTURE_BINDING until TAA asks for it (renderer.ts).
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium' });
    engine.post.directOutput = true; // opt-in since 0.6.0 (createPostSettings)
    const dev = fake.device() as unknown as { createTexture: (d: GPUTextureDescriptor) => unknown };
    const made: { label: string; usage: number; texture: unknown }[] = [];
    const create = dev.createTexture.bind(dev);
    dev.createTexture = (d) => { const texture = create(d); made.push({ label: String(d.label), usage: d.usage, texture }); return texture; };
    const live = new Set<unknown>();
    const readable = (label: string): boolean[] => {
      live.clear();
      for (const r of fake.live) live.add(r);
      return made.filter((m) => m.label === label && live.has(m.texture)).map((m) => (m.usage & GPUTextureUsage.TEXTURE_BINDING) !== 0);
    };
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const scene = await engine.createScene(content());
    let t = 0;
    const frame = (): void => { engine.frame(scene, camera, t += 16); };
    frame();
    assert.equal(engine.stats.direct, true);
    assert.deepEqual([readable('canvas depth'), readable('depth')], [[false], []], 'the direct way\'s own depth, not readable');
    engine.post.bloom = 0.04;
    frame();
    engine.post.bloom = 0;
    frame();
    assert.equal(engine.stats.direct, true);
    assert.deepEqual([readable('canvas depth'), readable('depth')], [[], [false]], 'one depth, the HDR way\'s, not readable yet');
    // TAA: an HDR frame; once its passes have loaded, the targets are made again with readable depth.
    engine.post.taa = true;
    frame();
    assert.equal(engine.stats.direct, false, 'temporal antialiasing draws the HDR way');
    for (let i = 0; i < 50 && engine.stats.taa.jitterX === 0; i++) {
      await new Promise((r) => setTimeout(r, 1));
      frame();
    }
    assert.notEqual(engine.stats.taa.jitterX, 0, 'TAA loaded and drawing');
    assert.deepEqual([readable('canvas depth'), readable('depth')], [[], [true]], 'the HDR way\'s depth is readable');
    // Back to the direct way: it draws with that readable depth.
    engine.post.taa = false;
    frame();
    assert.equal(engine.stats.direct, true);
    assert.deepEqual([readable('canvas depth'), readable('depth')], [[], [true]], 'the direct way shares the readable depth');
    // A resize the HDR way has not seen: the direct way's own depth is made from the same descriptor, readable too.
    fake.canvas.width = 96; fake.canvas.height = 72;
    engine.resize(96, 72, 1);
    frame();
    assert.equal(engine.stats.direct, true);
    assert.deepEqual(readable('canvas depth'), [true], 'the direct way\'s own depth takes the readable usage');
    engine.post.taa = true;
    for (let i = 0; i < 3; i++) frame();
    engine.post.taa = false;
    frame();
    assert.deepEqual([readable('canvas depth'), readable('depth')], [[], [true]], 'shared again at the new size, still readable');
    assert.deepEqual(fake.misuse, []);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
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
    engine.post.directOutput = true; // opt-in since 0.6.0 (createPostSettings)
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
    low.post.directOutput = true; // opt-in since 0.6.0 (createPostSettings)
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

/** Draws frames until one goes straight into the canvas; the pipelines for that compile in the background. */
async function untilDirect(frame: () => void, direct: () => boolean): Promise<number> {
  for (let n = 1; n <= 200; n++) {
    frame();
    if (direct()) return n;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return assert.fail('no frame went straight into the canvas');
}

/** An engine with one plain scene, its camera and a frame to draw. */
async function lateOptIn(fake: ReturnType<typeof installFakeWebGpu>, directOutput = false) {
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  engine.post.directOutput = directOutput;
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 5, 0, 0, 0);
  let t = 0;
  const open = async () => {
    const scene = await engine.createScene(content());
    return { scene, frame: (): void => engine.frame(scene, camera, t += 16), internal: scene.internal as unknown as { direct: unknown } };
  };
  return { engine, open };
}

test('directOutput is off by default: a scene then builds nothing for it, and turning it on later takes effect with nothing late', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, open } = await lateOptIn(fake);
    assert.equal(engine.post.directOutput, false);
    const { frame, internal } = await open();
    assert.equal(internal.direct, null, 'no FRAME_DIRECT pipelines or bundles with the setting off');
    for (let i = 0; i < 8; i++) frame();
    assert.equal(internal.direct, null);
    assert.equal(engine.stats.direct, false, 'off by default');
    const before = engine.stats.pipelines, bundles = fake.created.bundle ?? 0;
    engine.post.directOutput = true;
    frame();
    assert.equal(engine.stats.direct, false, 'the HDR way until they are ready');
    await untilDirect(frame, () => engine.stats.direct);
    assert.ok(engine.stats.pipelines > before, 'the variants for the canvas');
    assert.ok((fake.created.bundle ?? 0) > bundles, 'the chunks\' own bundles');
    engine.post.directOutput = false;
    frame();
    assert.equal(engine.stats.direct, false);
    const made = [engine.stats.pipelines, fake.created.bundle];
    engine.post.directOutput = true;
    frame();
    assert.equal(engine.stats.direct, true, 'on again at once');
    assert.deepEqual([engine.stats.pipelines, fake.created.bundle], made);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('directOutput turned on and off again before the pipelines are ready leaves the frames on the HDR path', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, open } = await lateOptIn(fake);
    const { frame, internal } = await open();
    frame();
    engine.post.directOutput = true;
    frame();
    engine.post.directOutput = false;
    for (let i = 0; i < 100 && internal.direct === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      frame();
    }
    assert.notEqual(internal.direct, null, 'the preparation finishes');
    frame();
    assert.equal(engine.stats.direct, false);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a scene destroyed while its direct pipelines compile gets nothing, and the next scene draws straight in', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, open } = await lateOptIn(fake);
    const first = await open();
    for (let i = 0; i < 8; i++) first.frame();
    const device = viewports.get(engine)!.device as unknown as { device: GPUDevice };
    const create = device.device.createRenderPipelineAsync.bind(device.device);
    const held: (() => void)[] = [];
    device.device.createRenderPipelineAsync = (d) => new Promise((resolve, reject) => held.push(() => { create(d).then(resolve, reject); }));
    engine.post.directOutput = true;
    first.frame();
    for (let i = 0; i < 100 && held.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(held.length > 0, 'compiles are pending');
    device.device.createRenderPipelineAsync = create;
    first.scene.destroy();
    const bundles = fake.created.bundle;
    for (const release of held) release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(first.internal.direct, null);
    assert.equal(fake.created.bundle, bundles, 'no bundle was recorded for it');
    // Its pipelines are the engine's: a second scene built with the setting on draws straight in at once.
    const second = await open();
    second.frame();
    assert.equal(engine.stats.direct, true);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a second scene, built with the setting off, prepares its own when it first meets it on', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, open } = await lateOptIn(fake);
    const first = await open(), second = await open();
    engine.post.directOutput = true;
    await untilDirect(first.frame, () => engine.stats.direct);
    assert.equal(second.internal.direct, null, 'not drawn, so not prepared');
    second.frame();
    assert.equal(engine.stats.direct, false);
    await untilDirect(second.frame, () => engine.stats.direct);
    first.scene.destroy();
    second.frame();
    assert.equal(engine.stats.direct, true);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a scene with a background keeps the HDR way, whenever directOutput comes on, and remove() gives the canvas back', async () => {
  const sky = { image: { width: 2, height: 2, data: new Uint8Array(16) } };
  for (const onAtLoad of [false, true]) {
    const fake = installFakeWebGpu();
    try {
      const { engine, open } = await lateOptIn(fake, onAtLoad);
      const { scene, frame } = await open();
      const background = await createBackground(scene, sky);
      engine.post.directOutput = true;
      for (let i = 0; i < 20; i++) {
        frame();
        assert.equal(engine.stats.direct, false, `on at load ${onAtLoad}: only the HDR way draws a background`);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      background.remove();
      await untilDirect(frame, () => engine.stats.direct);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.deepEqual(fake.misuse, []);
      engine.destroy();
    } finally {
      fake.restore();
    }
  }
});

/** Holds every render pipeline the engine asks for from now on; `release` builds them. */
function holdPipelines(engine: Awaited<ReturnType<typeof createEngine>>) {
  const { device } = viewports.get(engine)!.device as unknown as { device: GPUDevice };
  const create = device.createRenderPipelineAsync.bind(device);
  const held: ((lost?: boolean) => void)[] = [];
  device.createRenderPipelineAsync = (d) => new Promise((resolve, reject) => held.push((lost) => {
    if (lost) reject(new Error('device destroyed'));
    else create(d).then(resolve, reject);
  }));
  return {
    held,
    async pending(): Promise<void> {
      for (let i = 0; i < 100 && held.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 2));
      assert.ok(held.length > 0, 'compiles are pending');
    },
    release(lost = false): void {
      device.createRenderPipelineAsync = create;
      for (const go of held.splice(0)) go(lost);
    },
  };
}

test('settings and the canvas size changing while the direct pipelines compile: every frame stays on the HDR path, then one switch', async () => {
  const fake = installFakeWebGpu();
  try {
    const { engine, open } = await lateOptIn(fake);
    const { frame, internal } = await open();
    frame();
    const hold = holdPipelines(engine);
    engine.post.directOutput = true;
    frame();
    await hold.pending();
    const changes: (() => void)[] = [
      () => { engine.post.bloom = 0.05; },
      () => { engine.post.bloom = 0; engine.post.taa = true; },
      () => { engine.post.taa = false; engine.post.toneMapper = 'aces'; },
      () => { fake.canvas.width = 96; fake.canvas.height = 72; engine.resize(96, 72, 1); },
      () => { engine.post.vignette = 0.3; },
      () => { engine.post.vignette = 0; },
    ];
    for (const change of changes) {
      change();
      for (let i = 0; i < 3; i++) {
        frame();
        assert.equal(engine.stats.direct, false);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
    assert.equal(internal.direct, null);
    hold.release();
    await untilDirect(frame, () => engine.stats.direct);
    // Once ready it stays: no frame goes back and forth.
    for (let i = 0; i < 10; i++) { frame(); assert.equal(engine.stats.direct, true); }
    assert.deepEqual([...fake.live].filter((r) => r.label === 'canvas colour msaa').map((r) => (r as unknown as { width: number }).width), [96]);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a scene that cannot draw straight in ignores the setting turned on late: no pipelines, no bundles, no report', async (t) => {
  const fake = installFakeWebGpu();
  const errors = t.mock.method(console, 'error', () => {});
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const scene = await engine.createScene(content({ name: 'glass', color: [1, 1, 1], alpha: 0.5, alphaMode: 'blend' } as MaterialDesc));
    // The background effects the first frame queues compile first.
    for (let i = 0; i < 20; i++) {
      engine.frame(scene, camera, 16 + i);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const made = [engine.stats.pipelines, fake.created.bundle, fake.created.shaderModule];
    engine.post.directOutput = true;
    for (let i = 0; i < 20; i++) {
      engine.frame(scene, camera, 32 + i * 16);
      assert.equal(engine.stats.direct, false);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.deepEqual([engine.stats.pipelines, fake.created.bundle, fake.created.shaderModule], made);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a failed background compile is reported once and the frames keep drawing the HDR way', async (t) => {
  const fake = installFakeWebGpu();
  const errors = t.mock.method(console, 'error', () => {});
  try {
    const { engine, open } = await lateOptIn(fake);
    const { frame } = await open();
    frame();
    const { device } = viewports.get(engine)!.device as unknown as { device: GPUDevice };
    device.createRenderPipelineAsync = () => Promise.reject(new Error('out of memory'));
    engine.post.directOutput = true;
    for (let i = 0; i < 20; i++) {
      frame();
      assert.equal(engine.stats.direct, false);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const reports = errors.mock.calls.filter((c) => String(c.arguments.join(' ')).includes('directOutput'));
    assert.equal(reports.length, 1);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('an engine destroyed while its direct pipelines compile records and reports nothing', async (t) => {
  const fake = installFakeWebGpu();
  const errors = t.mock.method(console, 'error', () => {});
  try {
    const { engine, open } = await lateOptIn(fake);
    const { frame } = await open();
    frame();
    const hold = holdPipelines(engine);
    engine.post.directOutput = true;
    frame();
    await hold.pending();
    const bundles = fake.created.bundle;
    engine.destroy();
    hold.release(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.bundle, bundles);
    assert.equal(errors.mock.callCount(), 0);
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('directOutput turned on for a scene already drawn records its chunks over several tasks', async () => {
  const fake = installFakeWebGpu();
  const now = performance.now.bind(performance);
  try {
    const { engine } = await lateOptIn(fake);
    const camera = engine.createCamera();
    lookAt(camera, 0, 40, 60, 0, 0, 0);
    const statics = Array.from({ length: 12 }, (_, i) => ({ mesh: 0, position: [i * 64, 0, 0] as [number, number, number] }));
    const scene = await engine.createScene({ ...content(), statics } as SceneContent);
    const internal = scene.internal as unknown as { direct: { bundles: unknown[] } | null };
    let t = 0;
    engine.frame(scene, camera, t += 16);
    // Each bundle of the canvas's costs 3 ms on this clock; a task counter tells the slices apart.
    let clock = now(), task = 0, running = true;
    performance.now = () => clock;
    const tick = (): void => { task++; if (running) setTimeout(tick, 0); };
    tick();
    const device = (viewports.get(engine)!.device as unknown as { device: GPUDevice }).device;
    const create = device.createRenderBundleEncoder.bind(device), recorded: number[] = [];
    device.createRenderBundleEncoder = (d) => {
      if (d.label?.endsWith('.direct')) { clock += 3; recorded.push(task); }
      return create(d);
    };
    engine.post.directOutput = true;
    await untilDirect(() => engine.frame(scene, camera, t += 16), () => engine.stats.direct);
    running = false;
    assert.equal(recorded.length, 12, 'a bundle a chunk');
    assert.equal(internal.direct!.bundles.length, 12);
    assert.ok(new Set(recorded).size >= 6, `two chunks a slice at most: ${recorded.join()}`);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    engine.destroy();
  } finally {
    performance.now = now;
    fake.restore();
  }
});
