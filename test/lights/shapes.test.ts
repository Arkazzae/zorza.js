// The descriptions of zorzajs/lights and the records they become: refusals, where a shape's data goes, what a rewrite
// and a removal keep, and the forward texts they add.

import assert from 'node:assert/strict';
import test from 'node:test';
import { areaLight, projectorLight } from '../../src/lights/index.ts';
import { loadLamps } from '../../src/lights/shapes.ts';
import { LAMP_AREA, LAMP_PROJECTOR } from '../../src/lights/lamp-bits.ts';
import { createLightRecords, freeLight, freeLightSlot, lightCount, LIGHT_FLOATS, L_DIR, L_INFO, writeLight, LIGHT_SPOT } from '../../src/render/lights.ts';
import { forwardModuleWgsl, MODULE_CLEARCOAT, MODULE_SPECULAR, loadCoatText } from '../../shaders/forward.wgsl.ts';
import { frameSpecializedWgsl } from '../../src/render/forward-frame.ts';

const AREA = { position: [1, 2, 3], direction: [0, -1, 0], width: 2, height: 1, range: 10, intensity: 4 } as const;
const PROJECTOR = { position: [0, 2, 0], direction: [0, -1, 0], outerAngle: 0.5, range: 10 } as const;
const white = { width: 2, height: 2, data: new Uint8Array(16).fill(255) };

const throwsMessage = (run: () => unknown, part: string): void => {
  assert.throws(run, (e: Error) => e.message.includes(part), part);
};

test('factories refuse what they cannot draw', () => {
  throwsMessage(() => areaLight({ ...AREA, width: 0 }), 'areaLight: width');
  throwsMessage(() => areaLight({ ...AREA, height: Number.NaN }), 'areaLight: height');
  throwsMessage(() => areaLight({ ...AREA, up: [0, 2, 0] }), 'parallel to the direction');
  throwsMessage(() => areaLight({ ...AREA, direction: [0, 0, 0] }), 'must not be zero');
  throwsMessage(() => projectorLight(white, { ...PROJECTOR, outerAngle: Math.PI / 2 }), 'outerAngle');
  throwsMessage(() => projectorLight({ width: 2, height: 2, data: new Uint8Array(4) }, PROJECTOR), '16 RGBA bytes');
});

test('a shaped light is a spot record with its data behind the light slots', async () => {
  const content = { lights: [areaLight(AREA), { kind: 'point' as const, position: [0, 1, 0], range: 5 }, projectorLight(white, PROJECTOR)] };
  const lamps = await loadLamps(content, { maxLights: 8 });
  assert.equal(lamps.m, LAMP_AREA | LAMP_PROJECTOR);
  // Two headers of 3 vec4s, a 32 × 32 table of 2 vec4s a cell and 4 texels, in records of 4 vec4s.
  assert.equal(lamps.n, 8 + Math.ceil((6 + 2048 + 4) / 4));
  const list = createLightRecords(lamps.n, null);
  lamps.f(list);
  assert.equal(list.u32[L_INFO] & 255, LIGHT_SPOT);
  const at = list.u32[L_INFO] >>> 8;
  assert.equal(at, 8 * 4);
  assert.deepEqual([...list.f32.subarray(at * 4, at * 4 + 4)], [1, 0.5, 0, LAMP_AREA]);
  assert.deepEqual([...list.f32.subarray(at * 4 + 4, at * 4 + 7)], [0, 0, -1]);
  assert.equal(list.u32[LIGHT_FLOATS + L_INFO] >>> 8, 0);
  // The data's records are no lights, and addLight takes none of them.
  assert.equal(list.count, 3);
  assert.equal(lightCount(list), 3);
  assert.equal(freeLightSlot(list), 3);
  assert.ok(list.dirtyEnd === lamps.n);

  // A rewrite (Light.set) keeps the shape; a removal drops it, and the slot's next light has none.
  writeLight(list, 0, { kind: 'spot', position: [0, 0, 0], range: 3, direction: [1, 0, 0], innerAngle: 0, outerAngle: 1 });
  assert.equal(list.u32[L_INFO] >>> 8, at);
  assert.equal(list.f32[L_DIR], 1);
  freeLight(list, 0);
  writeLight(list, 0, { kind: 'point', position: [0, 0, 0], range: 3 });
  assert.equal(list.u32[L_INFO] >>> 8, 0);
});

test('an area light refuses a shadow and a light hook', async () => {
  await assert.rejects(loadLamps({ lights: [{ ...areaLight(AREA), castShadows: true } as ReturnType<typeof areaLight>] }, {}), /casts no shadows/);
  const hooks = [{ name: 'toon', wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color; }' }];
  await assert.rejects(loadLamps({ lights: [areaLight(AREA)] }, { hooks } as object), /'toon'.*cannot call/);
});

test('the forward text of a scene with shapes, coated and specular, and no change without them', async () => {
  await loadCoatText();
  const text = forwardModuleWgsl(MODULE_SPECULAR | MODULE_CLEARCOAT);
  assert.equal(frameSpecializedWgsl(text, 0, 'test'), text);
  await loadLamps({ lights: [areaLight(AREA), projectorLight(white, PROJECTOR)] }, {});
  assert.equal(frameSpecializedWgsl(text, 0, 'test'), text);
  const lamp = frameSpecializedWgsl(text, LAMP_AREA | LAMP_PROJECTOR, 'test');
  assert.equal(lamp.split('direct += lampArea(').length - 1, 2);
  assert.equal(lamp.split('radiance *= lampPicture(').length - 1, 2);
  for (const patched of ['lampF90 = f90;', 'lampDielectric = d0Max;', 'lampCoatR = s.coat.y;', 'coatDirect + lampCoatLight']) {
    assert.ok(lamp.includes(patched), patched);
  }
  const projectorOnly = frameSpecializedWgsl(text, LAMP_PROJECTOR, 'test');
  assert.ok(!projectorOnly.includes('lampArea') && projectorOnly.includes('lampPicture'));
});
