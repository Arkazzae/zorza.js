// WebGL 2 with the 16 fragment units the specification promises: an irradiance grid comes to every program only where
// the materials' own maps leave room, and no program a scene compiles declares more than the stage takes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MaterialDesc, type SceneOptions } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { preprocess, samplersOf } from './glsl-text.ts';

const UNITS = 16;
const quad = buildMesh({ name: 'quad', positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });
const grid = { size: [2, 2, 2] as [number, number, number], bounds: { min: [-8, -4, -4] as const, max: [8, 4, 4] as const }, irradiance: new Float32Array(8 * 18).fill(0.25) };
const textures = () => (['color', 'normal', 'orm', 'specular'] as const).map((usage) => ({ name: usage, usage, image: { width: 2, height: 2, data: new Uint8Array(16).fill(128) } }));

/** Loads the material and returns the scene's grid state and the most samplers one of its fragment programs declares. */
async function load(material: MaterialDesc, options: SceneOptions): Promise<{ grid: boolean | undefined; most: number }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureSize: 16384 });
  const gl = fake.gl as unknown as { shaderSource(shader: object, text: string): void };
  const texts: string[] = [], source = gl.shaderSource;
  gl.shaderSource = (shader, text) => { if (text.includes('fragColor')) texts.push(text); source(shader, text); };
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, tier: 'high' });
  try {
    const scene = await engine.createScene({
      meshes: [quad], textures: textures(), materials: [material], statics: [{ mesh: 0 }], lights: [{ kind: 'directional', direction: [0, -1, 0] }],
    }, options);
    return { grid: scene.irradianceGridCaps?.supported, most: Math.max(...texts.map((t) => samplersOf(preprocess(t)).length)) };
  } finally {
    engine.destroy();
  }
}

const two = { colorTexture: 0, normalTexture: 1 } satisfies MaterialDesc;
const three = { ...two, ormTexture: 2 };
// Each has its own maps plus one optional feature: a handful of units, far from the limit, so the grid must be on.
const FITS: Record<string, MaterialDesc> = {
  'a cutout with alpha to coverage': { ...two, alphaMode: 'mask', alphaToCoverage: true },
  'an occlusion map': { ...two, occlusion: { texture: 2 } },
  'a height map': { ...two, bump: { texture: 2, factor: 0.01 } },
  'sheen': { ...three, sheen: { color: [1, 1, 1], roughness: 0.4 } },
  'anisotropy': { ...two, anisotropy: { strength: 0.5 } },
  'iridescence': { ...three, iridescence: { strength: 1 } },
  'diffuse roughness': { ...three, diffuseRoughness: { roughness: 0.8 } },
  'a clear coat': { ...three, clearcoat: { strength: 1 } },
};

test('webgl2: an irradiance grid beside a few maps and one optional feature fits 16 units', async () => {
  for (const [name, material] of Object.entries(FITS)) {
    const got = await load(material, { irradianceGrid: grid });
    assert.equal(got.grid, true, name);
    assert.ok(got.most <= UNITS, `${name}: ${got.most}`);
  }
});

// The material's own samplers: materials, 4 base maps, 2 specular, 3 coat, occlusion, height, and 5 of the lit stage
// (lights, environment, ambient, lightmaps, shadows).
const full: MaterialDesc = {
  ...three, emissiveTexture: 0, emissive: [1, 1, 1], clearcoat: { strength: 1, strengthTexture: 2, roughnessTexture: 2, normalTexture: 1 },
  specular: { strength: 1, strengthTexture: 3, colorTexture: 3 }, occlusion: { texture: 2 },
};

test('webgl2: a material that takes all 16 units loads and the grid stays off', async () => {
  const got = await load(full, { irradianceGrid: grid });
  assert.deepEqual(got, { grid: false, most: UNITS });
});
