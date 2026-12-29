// withDecay: what it refuses, the header it writes behind the light records, and the texts it edits, which a scene
// without it never sees. The light itself is checked on the GPU (examples/lights-check/decay.ts).

import assert from 'node:assert/strict';
import test from 'node:test';
import { areaLight, projectorLight, withDecay } from '../../src/lights/index.ts';
import { LAMP_AREA, LAMP_DECAY, LAMP_IES, LAMP_PROJECTOR } from '../../src/lights/lamp-bits.ts';
import { loadLamps } from '../../src/lights/shapes.ts';
import { createLightRecords, L_INFO, LIGHT_FLOATS, LIGHT_POINT, LIGHT_SPOT, writeLight } from '../../src/render/lights.ts';
import { FRAME_CUTOFF_FADE } from '../../src/render/cutoff.ts';
import { frameSpecializedWgsl } from '../../src/render/forward-frame.ts';
import { GL_DECALS } from '../../src/decals/gl.ts';
import { GL_CLUSTERS, GL_REFLECTIONS } from '../../src/render/gl/programs.ts';
import { FEATURE_LOBES, LOBE_MAP_SHIFT, LOBE_SHARED_IRIDESCENCE, LOBE_SHARED_SHEEN, LOBE_SLOTS } from '../../src/render/lobe-layout.ts';
import { FEATURE_HASH, STATE_BITS, STATE_ID } from '../../src/render/state-layout.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';
import { forwardModuleWgsl, MODULE_SPECULAR } from '../../shaders/forward.wgsl.ts';
import { volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { particlesLitWgsl } from '../../shaders/particles-lit.wgsl.ts';
import { volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';

const POINT: LightDesc = { kind: 'point', position: [0, 1, 0], range: 5 };
const SPOT: LightDesc = { kind: 'spot', position: [0, 1, 0], direction: [0, -1, 0], innerAngle: 0, outerAngle: 0.5, range: 5 };
const white = { width: 2, height: 2, data: new Uint8Array(16).fill(255) };
const picture = () => projectorLight(white, { position: [0, 2, 0], direction: [0, -1, 0], outerAngle: 0.5, range: 10 });

test('withDecay refuses what has no fall-off to set, a second decay and a value outside (0, 4]', () => {
  const refuses = (run: () => unknown, part: string): void => { assert.throws(run, (e: Error) => e.message.includes(part), part); };
  refuses(() => withDecay(areaLight({ position: [0, 1, 0], direction: [0, -1, 0], width: 1, height: 1, range: 4 }), 1), 'area light takes no decay');
  refuses(() => withDecay({ kind: 'directional', direction: [0, -1, 0] }, 1), 'directional light takes no decay');
  refuses(() => withDecay(withDecay(POINT, 1.5), 1.2), 'decay already');
  refuses(() => withDecay(withDecay(picture(), 1.5), 1.2), 'decay already');
  for (const value of [0, -1, 4.01, Number.NaN, Infinity]) refuses(() => withDecay(POINT, value), 'decay');
  assert.equal(withDecay(POINT, 2), POINT);
  // No reader of descriptions takes such a lamp for one of the square: addLight refuses the kind, naming the decay.
  assert.throws(() => writeLight(createLightRecords(1, null), 0, withDecay(POINT, 1.5)), /point with decay/);
});

// On WebGL 2 one word carries the material's bits and the scene's: a shared one would lose a material's text edit.
test('no lamp shares its bit with a material or with another scene feature', () => {
  const lobes = FEATURE_LOBES | ((1 << LOBE_SLOTS.length) - 1) << LOBE_MAP_SHIFT | LOBE_SHARED_SHEEN | LOBE_SHARED_IRIDESCENCE;
  const all = [LAMP_AREA, LAMP_IES, LAMP_PROJECTOR, LAMP_DECAY, FRAME_CUTOFF_FADE, GL_DECALS, GL_CLUSTERS, GL_REFLECTIONS,
    FEATURE_HASH, STATE_BITS, STATE_ID, lobes];
  let taken = 0;
  for (const bits of all) {
    assert.equal(taken & bits, 0, `bits ${bits}`);
    taken |= bits;
  }
});

test('a plain lamp stays what it is, with its decay in a header of its own', async () => {
  const lights = [withDecay(POINT, 1.5), POINT, withDecay(SPOT, 3), withDecay(picture(), 1)];
  const lamps = await loadLamps({ lights }, { maxLights: 8 });
  assert.equal(lamps.m, LAMP_DECAY | LAMP_PROJECTOR);
  const list = createLightRecords(lamps.n, null);
  lamps.f(list);
  const info = (i: number): number => list.u32[i * LIGHT_FLOATS + L_INFO];
  assert.deepEqual([0, 1, 2, 3].map(i => info(i) & 255), [LIGHT_POINT, LIGHT_POINT, LIGHT_SPOT, LIGHT_SPOT]);
  assert.equal(info(1) >>> 8, 0);
  // Header: the type in the first vec4's w, decay - 2 in the third's z.
  const header = (i: number): [number, number] => [list.f32[(info(i) >>> 8) * 4 + 3], list.f32[(info(i) >>> 8) * 4 + 10]];
  assert.deepEqual(header(0), [LAMP_DECAY, -0.5]);
  assert.deepEqual(header(2), [LAMP_DECAY, 1]);
  assert.deepEqual(header(3), [LAMP_PROJECTOR, -1]);
  assert.equal(list.decay?.('a name'), 'a name.d');
});

test('the forward, volume and particle texts of such a scene, and no change without it', async () => {
  await loadLamps({ lights: [withDecay(POINT, 1.5)] }, {});
  const text = forwardModuleWgsl(MODULE_SPECULAR);
  assert.equal(frameSpecializedWgsl(text, 0, 'test'), text);
  const forward = frameSpecializedWgsl(text, LAMP_DECAY, 'test');
  assert.equal(forward.split('radiance *= lampDecayOf(').length - 1, 2);
  assert.ok(!forward.includes('if (info.x == LIGHT_POINT)'));

  const { LAMP_DECAY_WGSL: wgsl } = await import('../../shaders/lamp-decay.wgsl.ts');
  const { LAMP_DECAY_GLSL: glsl } = await import('../../shaders/gl/lamp-decay.glsl.ts');
  // Every march with local lights, with and without their shadows and sizes; one without them stays as it is.
  for (const shadows of [false, true]) {
    for (const sized of [false, true]) {
      for (const code of [volumeMarchWgsl(false, false, true, false, false, shadows, false, false, sized), volumeMarchGlsl(false, false, true, false, shadows, false, false, sized)]) {
        const edited = (code.startsWith('#version') ? glsl : wgsl).other(code);
        assert.equal(edited.split('lampDecayOf(light.info.x, ').length - 1, 1);
        assert.equal(edited.includes('lampDecayOf(light.info.x, max(d2, '), sized);
      }
    }
  }
  const none = volumeMarchWgsl(false, true);
  assert.equal(wgsl.other(none), none);
  for (const sun of [false, true]) {
    const edited = wgsl.other(particlesLitWgsl('', sun));
    assert.ok(edited.includes('lampDecayOf(light.info.x, d2)') && !edited.includes('if (info.x == LIGHT_POINT)'));
  }
});
