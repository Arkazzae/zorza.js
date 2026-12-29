// A WebGL 2 context lost before its event has come: isContextLost answers at once, every limit reads as 0 and every
// framebuffer as incomplete. createScene must not blame the content for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const meshes = [buildMesh({ name: 'ground', positions: [0, 0, 0, 1, 0, 0, 0, 0, -1], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] })];
const content = (extra: object = {}): SceneContent => ({
  meshes, textures: [], materials: [{ name: 'grey' }], statics: [{ mesh: 0 }], lights: [], ...extra,
}) as SceneContent;

const mapped = (): SceneContent => content({
  textures: [{ name: 'map', usage: 'color', image: { width: 2, height: 2, data: new Uint8Array(16).fill(128) } }],
  materials: [{ name: 'cut', colorTexture: 0, alphaMode: 'mask', alphaToCoverage: true }],
});

const cases: readonly (readonly [string, SceneContent, SceneOptions])[] = [
  ['a shadow atlas', content({ lights: [{ kind: 'spot', position: [0, 3, 0], direction: [0, -1, 0], innerAngle: 0.3, outerAngle: 0.6, range: 8, castShadows: true }] }), {}],
  ['the maps of a material', mapped(), {}],
  ['a volume', content(), { volumes: [{ size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1], medium: { scattering: [0, 0, 0], extinction: 0.5 }, density: new Uint8Array(8) }] }],
  ['an irradiance grid and material maps', mapped(), { irradianceGrid: { size: [2, 2, 2], bounds: { min: [-4, -4, -4], max: [4, 4, 4] }, irradiance: new Float32Array(8 * 18) } }],
  ['an irradiance grid alone', content(), { irradianceGrid: { size: [2, 2, 2], bounds: { min: [-4, -4, -4], max: [4, 4, 4] }, irradiance: new Float32Array(8 * 18) } }],
];

// Lost before the call, while the scene is built, and in the query the grid's shader text makes.
for (const when of ['already lost', 'lost while the scene is built', 'lost as its first program reads a limit']) for (const [what, scene, options] of cases) {
  test(`webgl2: createScene with ${what} on a context ${when} blames nothing of it`, async t => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high' });
    t.after(() => engine.destroy());
    (await engine.createScene(content())).destroy();
    const gl = fake.gl as unknown as Record<string, unknown>;
    const lose = (): void => {
      fake.lost = true;
      gl.getParameter = () => null;
      gl.checkFramebufferStatus = () => 0x8cdd;
    };
    if (when === 'already lost') lose();
    else if (when === 'lost as its first program reads a limit') {
      const getParameter = gl.getParameter as (p: number) => unknown;
      gl.getParameter = (p: number) => {
        if (p !== (fake.gl.MAX_TEXTURE_IMAGE_UNITS as number) || !new Error().stack!.includes('startForward')) return getParameter(p);
        lose();
        return null;
      };
    } else {
      const createBuffer = gl.createBuffer as () => unknown;
      gl.createBuffer = () => { lose(); return createBuffer(); };
    }
    (await engine.createScene(scene, options)).destroy();
  });
}
