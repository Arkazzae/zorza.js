// The glass, coat and custom environment halves of the WebGL 2 forward text (shaders/gl/forward.glsl.ts
// loadForwardText) load with the first scene that draws them, not before. One test, in this order, in a process of its
// own: nothing here loads a part by hand.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type MaterialDesc, type SceneOptions } from '../../src/engine.ts';
import { forwardFragmentGlsl } from '../../shaders/gl/forward.glsl.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { FEATURE_CLEARCOAT, FEATURE_GLASS } from '../../src/render/materials.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const OPTIONS = { glass: optionsOf(FEATURE_GLASS, 0, 0), coat: optionsOf(FEATURE_CLEARCOAT, 0, 0), environment: optionsOf(0, 0, 0, true) };

/** Which parts forwardFragmentGlsl can write now; the others it refuses by name. */
function loaded(): string[] {
  return Object.entries(OPTIONS).filter(([, o]) => {
    try {
      forwardFragmentGlsl(o);
      return true;
    } catch (error) {
      assert.match((error as Error).message, /is not loaded/);
      return false;
    }
  }).map(([name]) => name);
}

test('webgl2: each optional part of the forward text loads with the first scene that draws it', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
  const scene = async (material: MaterialDesc, options?: SceneOptions): Promise<string> => {
    const before = fake.named('shaderSource').length;
    const made = await engine.createScene({ meshes: [panel], materials: [material], statics: [{ mesh: 0 }] }, options);
    engine.frame(made, engine.createCamera(), 0);
    assert.equal(engine.stats.lateCompiles, 0);
    return fake.named('shaderSource').slice(before).map((c) => c[2] as string).join('\n');
  };

  await scene({ name: 'plain' });
  assert.deepEqual(loaded(), []);

  assert.ok((await scene({ name: 'pane', glass: { transmission: 1 } })).includes('vec3 transmissionTap('));
  assert.deepEqual(loaded(), ['glass']);

  assert.ok((await scene({ name: 'coated', clearcoat: { strength: 1 } })).includes('vec3 coatLayer('));
  assert.deepEqual(loaded(), ['glass', 'coat']);

  const environment = await engine.createEnvironment({ width: 8, height: 4, data: new Float32Array(8 * 4 * 3).fill(0.5) }, { size: 32 });
  assert.ok((await scene({ name: 'lit' }, { environment })).includes('vec3 customEnvironment('));
  assert.deepEqual(loaded(), ['glass', 'coat', 'environment']);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
