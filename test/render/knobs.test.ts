import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { mergeKnobs } from '../../src/render/knobs.ts';
import { TIERS, type QualityKnobs } from '../../src/render/quality.ts';
import { installFakeWebGpu } from './fakes.ts';

const merge = (changes: object, tier: keyof typeof TIERS = 'low', msaa?: 1): QualityKnobs => mergeKnobs(TIERS[tier], changes, msaa);
const sunOnLow = { shadowMapSize: 512, shadowCascades: 1 } as const;

test('knobs: the changes lie over the tier and leave its record alone', () => {
  const knobs = merge(sunOnLow);
  assert.equal(knobs.shadowMapSize, 512);
  assert.equal(knobs.shadowCascades, 1);
  assert.equal(knobs.shadowCasters, 0);
  assert.equal(knobs.textureMaxSize, 1024);
  assert.equal(TIERS.low.shadowMapSize, 0);
  assert.equal(merge({ maxDpr: undefined }).maxDpr, 1);
});

test('knobs: every tier\'s own values pass the rules', () => {
  for (const knobs of Object.values(TIERS)) assert.equal(Object.keys(mergeKnobs(knobs, knobs, undefined)).length, Object.keys(knobs).length);
});

test('knobs: unknown names, values out of range and settings that do not fit are refused', () => {
  assert.throws(() => merge({ shadowmapSize: 512 }), /no 'shadowmapSize'; did you mean 'shadowMapSize'\?/);
  assert.throws(() => merge({ shadows: true }), /no 'shadows'; the knobs are msaa, shadowMapSize/);
  const bad: [string, unknown][] = [
    ['msaa', 2], ['shadowMapSize', 500], ['shadowMapSize', 8], ['shadowCasters', -1], ['shadowCasters', 33], ['shadowCascades', 5],
    ['shadowCascades', 1.5], ['bloomMips', 9], ['bloomDivisor', 3], ['depthOfField', 1], ['dofSamples', 65], ['minRenderScale', 0.05],
    ['maxRenderScale', 1.5], ['maxRenderScale', NaN], ['textureMaxSize', 1000], ['environmentSize', 512], ['anisotropy', 0],
    ['maxDpr', 0], ['maxDpr', Infinity], ['opaqueColor', 'none'], ['maxDpr', '2'],
  ];
  for (const [name, value] of bad) assert.throws(() => merge({ [name]: value }), new RegExp(`knobs\\.${name} must be`), `${name} ${String(value)}`);
  assert.throws(() => merge({ minRenderScale: 0.9, maxRenderScale: 0.8 }), /minRenderScale 0\.9 is above maxRenderScale 0\.8/);
  assert.throws(() => merge({ shadowCascades: 1 }), /shadowMapSize 0 draws no shadows/);
  assert.throws(() => merge({ shadowMapSize: 0 }, 'high'), /shadowMapSize 0 draws no shadows/);
  assert.equal(merge({ shadowMapSize: 0, shadowCasters: 0, shadowCascades: 0 }, 'high').shadowMapSize, 0);
  assert.throws(() => merge({ depthOfField: true }), /depthOfField needs dofSamples/);
  assert.throws(() => mergeKnobs(TIERS.low, null as unknown as object, undefined), /knobs must be an object/);
});

test('knobs: msaa is set in one place', () => {
  assert.equal(merge({ msaa: 1 }, 'high').msaa, 1);
  assert.throws(() => merge({ msaa: 4 }, 'high', 1), /set msaa once/);
});

const content = {
  meshes: [{
    name: 'q', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  }],
  textures: [], materials: [{ name: 'plain', color: [1, 1, 1] }], statics: [{ mesh: 0, position: [0, 0, 0] }],
  lights: [{ kind: 'directional', direction: [0, -1, 0.2], color: [1, 1, 1], intensity: 2, castShadows: true }],
} as unknown as SceneContent;

test('createEngine: low with one cascade shows the merged record and draws a shadow view', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'low', knobs: sunOnLow, fixedDt: 1 / 60 });
    assert.equal(engine.knobs.shadowMapSize, 512);
    assert.equal(engine.knobs.msaa, 1);
    const scene = await engine.createScene(content);
    engine.frame(scene, engine.createCamera(), 0);
    assert.equal(engine.stats.tier, 'low');
    assert.equal(engine.stats.shadowViews, 1);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('createEngine refuses bad knobs before it starts a device, and sizes above the device\'s after', async () => {
  const fake = installFakeWebGpu();
  let adapters = 0;
  const gpu = (navigator as unknown as { gpu: { requestAdapter: () => Promise<unknown> } }).gpu, request = gpu.requestAdapter;
  gpu.requestAdapter = () => { adapters++; return request(); };
  try {
    await assert.rejects(createEngine(fake.canvas, { knobs: { anisotropy: 0 } }), /knobs\.anisotropy/);
    assert.equal(adapters, 0);
    await assert.rejects(createEngine(fake.canvas, { knobs: { textureMaxSize: 65536 } }), /knobs\.textureMaxSize 65536 is above/);
    assert.equal(adapters, 1);
  } finally {
    fake.restore();
  }
});
