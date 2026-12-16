// Light records: directional lights (range 0, so the local walk skips them;
// listed for their own loop), the shadow word kept across rewrites, and
// spot cone parameters.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '../../src/gpu/resources.ts';
import {
  setLightDirection, writeLight, writeShadowWord, LIGHT_DIRECTIONAL, LIGHT_FLOATS, LIGHT_SPOT, L_COLOR, L_DIR, L_INFO, L_POS,
} from '../../src/render/lights.ts';
import { createLightList } from '../../src/render/lights-webgpu.ts';

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
const device = { createBuffer: () => ({}) } as unknown as GPUDevice;

test('directional lights: range 0 (skipped by the local walk), unit direction, listed separately', () => {
  const list = createLightList(device, createMemory(), 8);
  writeLight(list, 0, { kind: 'point', position: [1, 2, 3], color: [1, 1, 1], intensity: 2, range: 5, layer: 0 });
  writeLight(list, 1, { kind: 'directional', direction: [0, -2, 0], color: [1, 0.5, 0.25], intensity: 4, layer: 3 });
  writeLight(list, 2, { kind: 'directional', direction: [1, -1, 0], color: [1, 1, 1], intensity: 1, layer: 0 });
  const o = LIGHT_FLOATS;
  assert.equal(list.f32[o + L_POS + 3], 0);
  assert.deepEqual([...list.f32.subarray(o + L_DIR, o + L_DIR + 3)], [0, -1, 0]);
  assert.deepEqual([...list.f32.subarray(o + L_COLOR, o + L_COLOR + 3)], [4, 2, 1]);
  assert.equal(list.u32[o + L_INFO], LIGHT_DIRECTIONAL);
  assert.equal(list.u32[o + L_INFO + 1], 3);
  assert.equal(list.directionalCount, 2);
  assert.deepEqual([...list.directional.subarray(0, 2)], [1, 2]);
  // Turning a directional light into a point light removes it from the list.
  writeLight(list, 1, { kind: 'point', position: [0, 0, 0], color: [1, 1, 1], intensity: 1, range: 2, layer: 0 });
  assert.equal(list.directionalCount, 1);
  assert.equal(list.directional[0], 2);
  // A point light still needs a range.
  assert.throws(() => writeLight(list, 3, { kind: 'point', position: [0, 0, 0], color: [1, 1, 1], intensity: 1, range: 0, layer: 0 }));
});

test('shadow word: first view + 1 while requested and assigned, kept when the light is rewritten', () => {
  const list = createLightList(device, createMemory(), 4);
  const spot = { kind: 'spot', position: [0, 4, 0], direction: [0, -1, 0], color: [1, 1, 1], intensity: 10, range: 10, layer: 0, innerAngle: 0.6 * 0.8, outerAngle: 0.6, castShadows: true } as const;
  writeLight(list, 0, spot);
  assert.equal(list.u32[L_INFO + 2], 0, 'no view assigned yet');
  list.shadowView[0] = 5;
  writeShadowWord(list, 0, true);
  assert.equal(list.u32[L_INFO + 2], 6);
  writeLight(list, 0, { ...spot, intensity: 20 });
  assert.equal(list.u32[L_INFO + 2], 6, 'rewrite keeps the assignment');
  writeLight(list, 0, { ...spot, castShadows: false });
  assert.equal(list.u32[L_INFO + 2], 0, 'shadows off');
  writeLight(list, 0, spot);
  assert.equal(list.u32[L_INFO + 2], 6, 'and on again');
  assert.throws(() => writeLight(list, 0, { kind: 'point', position: spot.position, range: spot.range }), /cannot change kind/);
  assert.equal(list.u32[L_INFO], LIGHT_SPOT);
});

test('spot cone: smooth step between the inner and outer angles; setLightDirection normalises', () => {
  const list = createLightList(device, createMemory(), 1);
  writeLight(list, 0, { kind: 'spot', position: [0, 0, 0], direction: [0, 0, -1], color: [1, 1, 1], intensity: 1, range: 5, layer: 0, innerAngle: 0.3, outerAngle: 0.5 });
  const scale = list.f32[L_DIR + 3], offset = list.f32[L_COLOR + 3];
  const at = (angle: number): number => Math.min(1, Math.max(0, Math.cos(angle) * scale + offset));
  assert.ok(Math.abs(at(0.5)) < 1e-5);
  assert.ok(Math.abs(at(0.3) - 1) < 1e-5);
  setLightDirection(list, 0, 3, 0, 4);
  assert.deepEqual([...list.f32.subarray(L_DIR, L_DIR + 3)].map(v => Math.round(v * 1e6) / 1e6), [0.6, 0, 0.8]);
  assert.equal(list.dirtyEnd, 1);
  // Zero or non-finite direction leaves the stored unit vector intact.
  setLightDirection(list, 0, 0, 0, 0);
  setLightDirection(list, 0, Number.NaN, 0, 1);
  assert.deepEqual([...list.f32.subarray(L_DIR, L_DIR + 3)].map(v => Math.round(v * 1e6) / 1e6), [0.6, 0, 0.8]);
});

test('writeLight rejects >MAX_DIRECTIONAL directional lights and zero/non-finite directions', () => {
  const list = createLightList(device, createMemory(), 6);
  const dir = { kind: 'directional', direction: [0, -1, 0], intensity: 1 } as const;
  writeLight(list, 0, dir);
  writeLight(list, 1, dir);
  writeLight(list, 2, dir);
  // Rewriting an existing directional slot stays within the limit.
  writeLight(list, 1, { kind: 'directional', direction: [1, -1, 0], intensity: 2 });
  assert.equal(list.directionalCount, 3);
  // Adding a 4th directional light fails without mutating state.
  assert.throws(() => writeLight(list, 3, dir), /at most 3 directional lights/);
  assert.equal(list.directionalCount, 3);
  assert.equal(list.descs[3], null);
  // Zero and non-finite directions fail for directional and spot lights.
  assert.throws(() => writeLight(list, 0, { kind: 'directional', direction: [0, 0, 0] }), /direction must be finite and non-zero/);
  assert.throws(() => writeLight(list, 4, { kind: 'spot', position: [0, 1, 0], direction: [0, Number.NaN, 0], range: 5, innerAngle: 0.2, outerAngle: 0.4 }), /direction must be finite and non-zero/);
});
