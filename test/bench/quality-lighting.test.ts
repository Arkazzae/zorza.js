import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeEnvironmentSky } from '../../bench/gen/environment-sky.ts';
import { readGlb, type SceneSpec } from '../../bench/quality/fit.ts';
import { isolateLightingMaterials, withBenchmarkLighting } from '../../bench/quality/lighting.ts';
import { MODELS, fileOf } from '../../bench/quality/models.ts';
import { addBabylonHemisphere, addBabylonSky, addPlayCanvasSky, addThreeSky } from '../../bench/shared/adapt-lighting.ts';
import { BENCH_HEMISPHERE, BENCH_IBL } from '../../bench/shared/lighting.ts';
import { parseRgbe } from '../../src/asset/rgbe.ts';
import { GltfBuilder } from '../pack/fixtures.ts';

test('benchmark sky RLE is deterministic and reveals the poles, longitude reversal and yaw', () => {
  const hdr = makeEnvironmentSky();
  assert.deepEqual(makeEnvironmentSky(), hdr);
  const { width, height, data } = parseRgbe(hdr);
  assert.deepEqual([width, height], [1024, 512]);
  const rgb = (x: number, y: number): number[] => Array.from(data.subarray((y * width + x) * 3, (y * width + x) * 3 + 3));
  assert.ok(rgb(0, 0)[2] > 4 * rgb(0, height - 1)[2], 'blue sky faces +Y');
  assert.ok(rgb(635, 174)[0] > 2 * rgb(389, 174)[0], 'the warm panel is on the +Z side');
  assert.ok(rgb(635, 174)[0] > 2 * rgb(635, 340)[0], 'the warm panel is above the horizon');
  assert.ok(data.every(value => Number.isFinite(value) && value >= 0));
});

const base: SceneSpec = {
  camera: { eye: [0, 0, 5], target: [0, 0, 0], fovY: 0.6, near: 0.1, far: 20 },
  lights: [{ position: [1, 2, 3], color: [1, 1, 1], intensity: 1, range: 6 }],
  animation: null,
};

test('quality lighting cases isolate their light sources and yaw without changing the camera', () => {
  const hemisphere = withBenchmarkLighting(base, 'hemisphere');
  const diffuse = withBenchmarkLighting(base, 'diffuse');
  const specular = withBenchmarkLighting(base, 'specular');
  const mixed = withBenchmarkLighting(base, 'mixed');
  const rotated = withBenchmarkLighting(base, 'rotated');
  for (const s of [hemisphere, diffuse, specular, mixed, rotated]) assert.equal(s.camera, base.camera);
  assert.deepEqual(hemisphere, { ...base, lights: [], ambient: BENCH_HEMISPHERE });
  assert.deepEqual(diffuse, { ...base, lights: [], ibl: BENCH_IBL });
  assert.deepEqual(specular, diffuse);
  assert.deepEqual(mixed, { ...base, ibl: BENCH_IBL, ambient: BENCH_HEMISPHERE });
  assert.deepEqual(rotated, { ...specular, ibl: { ...BENCH_IBL, rotation: Math.PI / 2 } });
  assert.deepEqual(MODELS.filter(m => m.lighting).map(fileOf), new Array(5).fill('MetalRoughSpheresNoTextures'));
});

test('the diffuse and reflecting variants keep positions and roughness while isolating material terms', () => {
  const g = new GltfBuilder();
  g.scene([g.node({
    mesh: g.mesh({ primitives: [{
      attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', { minMax: true }) },
      material: g.material({ name: 'probe', pbrMetallicRoughness: { baseColorFactor: [0.2, 0.4, 0.6, 1], metallicFactor: 0.5, roughnessFactor: 0.4 } }),
    }] }),
  })]);
  const original = g.glb();
  const a = readGlb(original);
  const diffuse = readGlb(isolateLightingMaterials(original, 'diffuse'));
  const metallic = readGlb(isolateLightingMaterials(original, 'specular'));
  assert.equal(isolateLightingMaterials(original, 'mixed'), original);
  assert.deepEqual(isolateLightingMaterials(original, 'rotated'), isolateLightingMaterials(original, 'specular'));
  for (const doc of [diffuse, metallic]) {
    assert.deepEqual(doc.json.meshes, a.json.meshes);
    assert.deepEqual(doc.json.accessors, a.json.accessors);
    assert.deepEqual(doc.bin, a.bin);
    assert.equal(doc.json.materials[0].pbrMetallicRoughness.roughnessFactor, 0.4);
    assert.deepEqual(doc.json.materials[0].pbrMetallicRoughness.baseColorFactor, [0.2, 0.4, 0.6, 1]);
  }
  assert.equal(diffuse.json.materials[0].pbrMetallicRoughness.metallicFactor, 0);
  assert.equal(diffuse.json.materials[0].extensions.KHR_materials_specular.specularFactor, 0);
  assert.ok(diffuse.json.extensionsUsed.includes('KHR_materials_specular'));
  assert.equal(metallic.json.materials[0].pbrMetallicRoughness.metallicFactor, 1);
});

test('three.js uses top-down linear half-float RGB and the given environment intensity and yaw', async () => {
  const hdr = new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 4\n');
  const bytes = Buffer.concat([hdr, new Uint8Array([128, 64, 32, 129, 64, 64, 64, 129, 32, 64, 128, 129, 128, 128, 128, 129])]);
  const spec = { url: `data:application/octet-stream;base64,${bytes.toString('base64')}`, intensity: 0.6, rotation: Math.PI / 2 };
  const scene: Record<string, any> = { environmentRotation: { y: 0 } };
  const THREE = {
    DataTexture: function (this: object, pixels: Uint16Array, width: number, height: number) {
      Object.assign(this, { pixels, width, height });
    },
    DataUtils: { toHalfFloat: (value: number) => value * 256 },
    LinearSRGBColorSpace: 'linear', EquirectangularReflectionMapping: 'equirectangular',
  };
  await addThreeSky(THREE, scene, spec);
  const texture = scene.environment;
  assert.deepEqual([...texture.pixels.subarray(0, 4)], [256, 128, 64, 0x3c00]);
  assert.equal(texture.colorSpace, 'linear');
  assert.equal(texture.mapping, 'equirectangular');
  assert.equal(texture.flipY, true);
  assert.equal(scene.environmentIntensity, 0.6);
  assert.equal(scene.environmentRotation.y, Math.PI / 2);
});

test('Babylon uses the right-handed HDR lookup, inverse yaw and PBR intensity', async () => {
  const scene: Record<string, any> = {};
  const B = {
    HDRCubeTexture: function (this: object, url: string, _scene: unknown, size: number, _mips: boolean, _harmonics: boolean, _gamma: boolean, prefilter: boolean, onLoad: () => void) {
      Object.assign(this, { url, size, prefilter });
      onLoad();
    },
    Color3: function (this: object, r: number, g: number, b: number) { Object.assign(this, { r, g, b }); },
    Vector3: class { normalize() { return this; } },
    HemisphericLight: class {
      constructor(_name: string, _direction: unknown, scene: Record<string, any>) { scene.hemisphere = this; }
    },
  };
  await addBabylonSky(B, scene, { url: '/sky.hdr', intensity: 0.6, rotation: Math.PI / 2 });
  const texture = scene.environmentTexture;
  assert.equal(texture.url, '/sky.hdr');
  assert.equal(texture.prefilter, true);
  assert.equal(texture.invertZ, true);
  assert.equal(texture.rotationY, -Math.PI / 2);
  assert.equal(scene.environmentIntensity, 0.6);

  addBabylonHemisphere(B, scene, BENCH_HEMISPHERE);
  assert.equal(scene.hemisphere.intensity, BENCH_HEMISPHERE.intensity / Math.PI);
  assert.deepEqual(Object.values(scene.hemisphere.specular), [0, 0, 0]);
});

test('PlayCanvas uses the atlas for lighting and keeps the background clear', async () => {
  const hdr = new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 4\n');
  const bytes = Buffer.concat([hdr, new Uint8Array([128, 0, 0, 129, 64, 0, 0, 129, 32, 0, 0, 129, 16, 0, 0, 129])]);
  const spec = { url: `data:application/octet-stream;base64,${bytes.toString('base64')}`, intensity: 0.75, rotation: Math.PI / 2 };
  const scene: Record<string, any> = { sky: { enabled: true } };
  const destroyed: string[] = [];
  const atlas = {};
  const pc = {
    Texture: class {
      constructor(_device: unknown, opts: { levels: Uint16Array[] }) {
        assert.deepEqual(Array.from(opts.levels[0]).filter((_, i) => i % 4 === 0), [128, 64, 32, 256]);
      }
      destroy() { destroyed.push('source'); }
    },
    EnvLighting: {
      generateLightingSource: () => ({ destroy: () => destroyed.push('cube') }),
      generateAtlas: () => atlas,
    },
    FloatPacking: { float2Half: (value: number) => value * 256 },
    Quat: class { setFromEulerAngles(...angles: number[]) { return angles; } },
  };
  await addPlayCanvasSky(pc, {}, scene, spec);
  assert.equal(scene.envAtlas, atlas);
  assert.equal(scene.sky.enabled, false);
  assert.deepEqual(scene.skyboxRotation, [0, 90, 0]);
  assert.equal(scene.skyboxIntensity, 0.75);
  assert.deepEqual(destroyed, ['cube', 'source']);
});
