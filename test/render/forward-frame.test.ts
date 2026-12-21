// Frame sets (src/render/forward-frame.ts): what a scene can never take becomes a constant condition in its forward
// pipelines' text, set 0 is the engine's text unchanged, every module kind and a light hook's composition keep the
// conditions as often as expected, and a scene builds with the set its content and options give.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import forwardWgsl, {
  loadCoatText,
  forwardModuleWgsl, MODULE_ADDITIVE, MODULE_CLEARCOAT, MODULE_DISPLAY_COLOR, MODULE_EXTENDED, MODULE_FOG, MODULE_GLASS, MODULE_IMPOSTOR,
  MODULE_MORPH, MODULE_PLACED, MODULE_SPECULAR, MODULE_STRETCH, loadImpostorText,
} from '../../shaders/forward.wgsl.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import {
  FRAME_ENV_GGX, FRAME_ENV_LEGACY, FRAME_NO_CLUSTERS, FRAME_NO_LIGHTMAPS, FRAME_NO_SHADOWS, FRAME_TYPICAL, frameSetName, frameSpecializedWgsl,
  sceneFrameSet,
} from '../../src/render/forward-frame.ts';
import { checkHookDesc, engineModuleNames, hookForwardWgsl, type HookDef } from '../../src/render/hooks.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { installFakeWebGpu } from './fakes.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The coat text loads as a scene with a coated material loads it (renderer.ts).
await loadCoatText();

const KINDS = [
  0, MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_SPECULAR, MODULE_FOG, MODULE_STRETCH, MODULE_ADDITIVE, MODULE_DISPLAY_COLOR | MODULE_FOG,
  MODULE_GLASS, MODULE_CLEARCOAT, MODULE_IMPOSTOR, MODULE_PLACED | MODULE_EXTENDED | MODULE_SPECULAR | MODULE_FOG,
];
const count = (t: string, s: string): number => t.split(s).length - 1;

test('set 0 is the text as written; each set makes its conditions constant, in every module kind', async () => {
  await loadImpostorText(); // MODULE_IMPOSTOR's text loads on demand
  assert.equal(frameSpecializedWgsl(forwardWgsl, 0, 'forward'), forwardWgsl);
  for (const f of KINDS) {
    const text = forwardModuleWgsl(f);
    const all = frameSpecializedWgsl(text, FRAME_NO_CLUSTERS | FRAME_NO_SHADOWS | FRAME_NO_LIGHTMAPS | FRAME_ENV_LEGACY, `module ${f}`);
    assert.equal(count(all, '  if (true) {\n  for (var li'), 1, `module ${f}: the flat walk is the one`);
    assert.equal(count(all, 'if (light.info.z != 0u) {'), 0, `module ${f}: no shadow lookup is kept`);
    assert.equal(count(all, 'if (false) {'), 3 + count(text, '  if (frame.post.w > 0.0) {\n'), `module ${f}`);
    assert.equal(count(all, '  let lightmapped = false;\n'), 1);
    // Only the conditions change: the same lines, the same names.
    assert.equal(all.split('\n').length, text.split('\n').length, `module ${f}`);
    assert.deepEqual([...engineModuleNames(all)], [...engineModuleNames(text)]);
    const ggx = frameSpecializedWgsl(text, FRAME_ENV_GGX, `module ${f}`);
    assert.ok(count(ggx, '  if (true) {\n') >= 1 && !ggx.includes('frame.post.w > 0.0'), `module ${f}: the GGX path is the one`);
  }
  // The engine's base text, as forward-pipelines.ts compiles it at start-up, keeps its module-scope names.
  assert.deepEqual([...engineModuleNames(frameSpecializedWgsl(forwardWgsl, FRAME_TYPICAL, 'forward'))], [...engineModuleNames(forwardWgsl)]);
  assert.throws(() => frameSpecializedWgsl('fn f() {}', FRAME_NO_SHADOWS, 'bare'), /bare: frame set 2: an edit expects 3 of/);
});

test('a light hook\'s composed loops keep the shadow conditions, so a set without shadows drops them there too', () => {
  const names = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
  const def: HookDef = { id: 1, ...checkHookDesc({ name: 'toon', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.brdf * (l.color * l.shadow); }' }, names) };
  const text = hookForwardWgsl(forwardModuleWgsl(0), def);
  const lean = frameSpecializedWgsl(text, FRAME_NO_SHADOWS | FRAME_NO_CLUSTERS, 'hooked');
  assert.equal(count(lean, 'if (false) { hookShadow ='), 3);
  assert.equal(count(lean, 'direct += hookLightApply('), 3, 'the hook still runs in every loop');
});

test('a scene\'s frame set comes from what it can take', () => {
  assert.equal(sceneFrameSet({ clusters: true, shadows: true, lightmaps: false, ggx: false }), FRAME_TYPICAL);
  assert.equal(sceneFrameSet({ clusters: false, shadows: false, lightmaps: false, ggx: true }), FRAME_NO_CLUSTERS | FRAME_NO_SHADOWS | FRAME_NO_LIGHTMAPS | FRAME_ENV_GGX);
  assert.equal(frameSetName(0), '');
  assert.equal(frameSetName(FRAME_TYPICAL), `.f${FRAME_TYPICAL}`);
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
const MATERIAL: MaterialDesc = { name: 'm', color: [1, 1, 1] };

test('scenes draw with their frame set\'s pipelines: few lights and no casters leave clusters and shadows out; equal sets share', async () => {
  const fake = installFakeWebGpu();
  const labels: string[] = [];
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
      return device;
    };
    return adapter;
  };
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 5, 0, 0, 0);
    const point = { kind: 'point', position: [0, 2, 0], color: [1, 1, 1], intensity: 10, range: 20 } as const;
    const content = (castShadows: boolean): SceneContent => ({
      meshes: [quad()], textures: [], materials: [MATERIAL], statics: [{ mesh: 0, position: [0, 0, 0] }],
      lights: [{ kind: 'directional', direction: [0, -1, 0], color: [1, 1, 1], intensity: 1, castShadows }, point],
    } as unknown as SceneContent);
    const typical = await engine.createScene(content(true));
    engine.frame(typical, camera, 16);
    assert.equal(typical.internal.frameSet, FRAME_TYPICAL, 'up to 64 lights, a caster, no lightmaps, the default environment');
    const lean = await engine.createScene(content(false), { maxLights: 4 });
    engine.frame(lean, camera, 32);
    const set = FRAME_NO_CLUSTERS | FRAME_NO_SHADOWS | FRAME_NO_LIGHTMAPS | FRAME_ENV_LEGACY;
    assert.equal(lean.internal.frameSet, set);
    assert.ok(labels.some((l) => l.startsWith('forward.') && l.endsWith(frameSetName(set))), labels.join());
    const made = labels.length;
    const again = await engine.createScene(content(false), { maxLights: 4 });
    engine.frame(again, camera, 48);
    assert.equal(labels.filter((l) => l.startsWith('forward.')).length, labels.slice(0, made).filter((l) => l.startsWith('forward.')).length, 'a second scene of the set compiles no forward pipeline');
    const flat = await engine.createScene(content(true), { lightCulling: 'flat' });
    assert.equal(flat.internal.frameSet, FRAME_TYPICAL | FRAME_NO_CLUSTERS);
    engine.frame(flat, camera, 64);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.gpuErrors, 0);
    for (const s of [typical, lean, again, flat]) s.destroy();
    engine.destroy();
  } finally {
    fake.restore();
  }
});
