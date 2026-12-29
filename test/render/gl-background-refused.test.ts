// A background hook whose program the WebGL 2 driver refuses does not keep its name: the corrected source is taken.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../../src/engine.ts';
import { createBackground } from '../../src/render/background.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

test('webgl2: a refused background hook gives its name back', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2' });
  const scene = await engine.createScene({ meshes: [], textures: [], materials: [{ name: 'none' }], statics: [], lights: [] });
  const ask = fake.gl.getProgramParameter;
  let refuse = true;
  fake.gl.getProgramParameter = ((program: WebGLProgram, what: GLenum) => {
    if (what !== fake.gl.LINK_STATUS || !refuse) return ask.call(fake.gl, program, what);
    refuse = false;
    return false;
  }) as typeof ask;
  const hook = (body: string) => ({ hook: { name: 'sky', wgsl: `fn background(c: BackgroundHookIn) -> vec3f { return ${body}; }` } });
  await assert.rejects(createBackground(scene, hook('c.dir')), /background\.sky/);
  assert.equal(refuse, false);
  const sky = await createBackground(scene, hook('c.dir * 2.0'));
  sky.remove();
  engine.destroy();
});
