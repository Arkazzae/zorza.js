// A vertex hook's textures in temporal antialiasing's movers pass (WebGL 2): its samplers point at the hook units, not
// at unit 0, where the instance table of another type is bound and the draw would be refused.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { UNIT_HOOK_TEXTURES } from '../../shaders/gl/forward-units.glsl.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
const image = { width: 1, height: 1, data: new Uint8Array(4).fill(200) };

for (const given of [true, false]) {
  test(`webgl2: a moving hooked instance reads ${given ? 'its texture' : 'white'} in the movers pass`, async () => {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const units = new Map<unknown, Map<string, number>>(), bound = new Map<number, unknown>(), draws: { unit: number | undefined; texture: unknown }[] = [];
    const names = new Map<unknown, string>(), g = fake.gl as unknown as Record<string, any>;
    let unit = 0, current: unknown = null;
    const wrap = (name: string, after: (result: any, ...args: any[]) => void): void => {
      const real = g[name];
      g[name] = (...args: any[]) => { const result = real(...args); after(result, ...args); return result; };
    };
    wrap('shaderSource', (_r, shader, text) => { shader.text = text; });
    wrap('attachShader', (_r, program, shader) => { if (shader.text.includes('prevTransforms')) names.set(program, 'movers'); });
    wrap('useProgram', (_r, program) => { current = program; });
    wrap('activeTexture', (_r, value: number) => { unit = value - g.TEXTURE0; });
    wrap('bindTexture', (_r, _target, texture) => { bound.set(unit, texture); });
    wrap('uniform1i', (_r, location: { uniform: string } | null, value: number) => {
      if (location === null) return;
      let of = units.get(current);
      if (of === undefined) units.set(current, of = new Map());
      of.set(location.uniform, value);
    });
    wrap('drawElementsInstanced', () => {
      const at = units.get(current)?.get('profile');
      if (names.get(current) === 'movers' && at !== undefined) draws.push({ unit: at, texture: bound.get(at) });
    });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', onError: (m) => { throw new Error(m); } });
    const scene = await engine.createScene({
      meshes: [quad], textures: [{ name: 'colour', usage: 'color', image }],
      materials: [{ name: 'wave', hook: 'wave', ...(given ? { hookTextures: { profile: 0 } } : {}) }], statics: [],
    }, {
      hooks: [{
        name: 'wave', maxDisplacement: 1, textures: ['profile'],
        wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
  return VertexHookOut(v.position + vec3f(0.0, textureSampleLevel(profile, hookSampler, v.uv, 0.0).r, 0.0), v.normal, v.tangent);
}`,
      }],
    });
    engine.post.taa = true;
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const one = scene.add('quad');
    for (let frame = 0; frame < 30; frame++) {
      one.position.x = frame / 30;
      engine.frame(scene, camera, frame * 16);
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    assert.ok(draws.length > 0, 'the movers pass drew the hooked instance');
    for (const draw of draws) {
      assert.equal(draw.unit, UNIT_HOOK_TEXTURES);
      assert.ok(draw.texture !== null && draw.texture !== undefined);
    }
    engine.destroy();
  });
}
