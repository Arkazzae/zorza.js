// VolumeDesc.localLightShadows: a volume that asks gets the shadow atlas, its sampler and one comparison tap per local
// light sample, on the tiers that draw local shadow views. A volume that does not ask keeps its march program.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';
import { volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Tier, type VolumeDesc } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const content = { meshes: [buildMesh({ name: 'triangle', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] })] };
const volume: VolumeDesc = {
  size: { width: 2, height: 2, depth: 2 }, position: [0, 0, 0], halfSize: [1, 1, 1],
  medium: { scattering: [1, 1, 1], extinction: 0.5 }, localLights: true,
};

test('the march text takes the atlas and a tap only when asked, with and without cascades and sampled lights', () => {
  for (const sampled of [false, true]) {
    for (const cascades of [false, true]) {
      for (const text of [volumeMarchWgsl(true, cascades, true, false, sampled, true), volumeMarchGlsl(false, cascades, true, sampled, true)]) {
        assert.equal(text.match(/volumeLocalShadow\(/g)?.length, 2, 'declared once, called once');
        assert.equal(text.match(/texture_depth_2d_array;|uniform highp sampler2DArrayShadow/g)?.length, 1);
        // One comparison per light sample: the tap is written once in the function, never the four-tap kernel.
        const body = text.slice(text.indexOf('volumeLocalShadow('), text.indexOf('volumeLocalLights('));
        assert.equal(body.match(/shadowTap\(/g)?.length, 1);
        assert.doesNotMatch(body, /shadowPcf|offsetLookup/);
      }
      for (const text of [volumeMarchWgsl(true, cascades, true, false, sampled), volumeMarchGlsl(false, cascades, true, sampled)]) {
        assert.doesNotMatch(text, /volumeLocalShadow/);
        assert.equal(/texture_depth_2d_array|sampler2DArrayShadow/.test(text), cascades, 'the atlas is declared for the cascades alone');
      }
    }
  }
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const tier of ['low', 'medium'] as const satisfies readonly Tier[]) {
    test(`${backend}, ${tier}: the option specializes the march only where the tier draws local shadow views`, async t => {
      const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
      const gl = gpu === null ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
      const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier });
      t.after(() => { engine.destroy(); gpu?.restore(); });
      const sources: string[] = [];
      if (gpu !== null) {
        const device = gpu.device()! as unknown as { limits: Record<string, number>; createShaderModule(d: { code: string }): unknown };
        device.limits.maxTextureDimension3D = 2048;
        const create = device.createShaderModule.bind(device);
        device.createShaderModule = d => { sources.push(d.code); return create(d); };
      }
      const marches = async (desc: VolumeDesc): Promise<{ shadowed: number; caps: boolean | undefined }> => {
        sources.length = 0;
        gl?.calls.splice(0);
        const scene = await engine.createScene(content, { volumes: [desc] });
        if (gl !== null) sources.push(...gl.named('shaderSource').map(call => call[2] as string));
        const caps = scene.volumeCaps?.localLightShadows;
        scene.destroy();
        return { shadowed: sources.filter(code => code.includes('volumeLocalShadow')).length, caps };
      };
      const views = tier !== 'low';
      const off = await marches(volume);
      assert.deepEqual(off, { shadowed: 0, caps: views });
      const on = await marches({ ...volume, localLightShadows: true });
      assert.deepEqual(on, { shadowed: views ? 1 : 0, caps: views });
      await assert.rejects(engine.createScene(content, { volumes: [{ ...volume, localLights: false, localLightShadows: true }] }),
        { name: 'EngineError', message: /volume localLightShadows requires localLights: true/ });
      assert.deepEqual((gpu ?? gl!).misuse, []);
    });
  }
}
