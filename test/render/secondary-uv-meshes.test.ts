// A material that samples a map by the second UV set, in a scene that also has a mesh with one set: every shader text
// both backends compose, for either kind of mesh, reads the second set only where it declares it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import type { SecondaryUvSlot } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';
import { preprocess } from './glsl-text.ts';

// Every slot that may read the second set, and a material whose map in that slot does. Textures: 0 colour, 1 linear.
const SLOTS: Record<SecondaryUvSlot, Partial<MaterialDesc>> = {
  normal: { normalTexture: 2 },
  orm: { ormTexture: 1 },
  emissive: { emissiveTexture: 0, emissive: [1, 1, 1] },
  specular: { specular: { strengthTexture: 3 } },
  specularColor: { specular: { colorTexture: 0 } },
  transmission: { glass: { transmission: 1, transmissionTexture: 1 } },
  thickness: { glass: { transmission: 1, thickness: 1, thicknessTexture: 1 } },
  occlusion: { occlusion: { texture: 1 } },
  bump: { bump: { texture: 1, factor: 0.01 } },
};

const image = { width: 4, height: 4, data: new Uint8Array(64).fill(128) };
const flat = { positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], indices: [0, 1, 2], uvs: [0, 1, 1, 1, 1, 0] };
const second = new Uint8Array(new Float32Array(flat.uvs).buffer);

function content(slot: SecondaryUvSlot, lone: boolean): SceneContent {
  const wall = { ...buildMesh({ name: 'wall', ...flat }), secondaryUv: second };
  const meshes = lone ? [wall] : [wall, buildMesh({ name: 'floor', ...flat, material: 1 })];
  return {
    textures: (['color', 'orm', 'normal', 'specular'] as const).map((usage) => ({ name: usage, usage, image })),
    materials: [{ name: 'painted', ...SLOTS[slot], secondaryUv: [slot] }, { name: 'plain', ...SLOTS[slot] }],
    meshes, statics: meshes.map((_, mesh) => ({ mesh, position: [0, 0, 0] })),
  };
}

const bare = (text: string): string => text.replace(/\/\/.*$/gm, '');

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const slot of Object.keys(SLOTS) as SecondaryUvSlot[]) {
    test(`${backend}: the ${slot} map on the second UV set, with and without a mesh of one set`, async () => {
      for (const lone of [true, false]) {
        const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
        const gl = fake === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'], maxTextureImageUnits: 32, maxCombinedTextureImageUnits: 64 }) : null;
        const texts: string[] = [];
        if (gl !== null) {
          const source = gl.gl.shaderSource.bind(gl.gl);
          gl.gl.shaderSource = (shader, text) => { texts.push(preprocess(text).join('\n')); source(shader, text); };
        }
        const engine = await createEngine(fake?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high' });
        if (fake !== null) {
          const device = fake.device() as unknown as GPUDevice;
          const create = device.createShaderModule.bind(device);
          device.createShaderModule = (d) => { texts.push(d.code); return create(d); };
        }
        try {
          await engine.createScene(content(slot, lone));
          const [use, declaration] = fake !== null ? ['in.secondaryUv', 'secondaryUv: vec2f'] : ['v_secondaryUv', 'vec2 v_secondaryUv;'];
          const reading = texts.map(bare).filter((t) => t.includes(use));
          assert.ok(reading.length > 0, `${lone ? 'alone' : 'beside a mesh of one set'}: a text reads the second set`);
          assert.equal(reading.filter((t) => !t.includes(declaration)).length, 0, 'texts that read the set and do not declare it');
        } finally {
          engine.destroy();
          fake?.restore();
        }
      }
    });
  }
}
