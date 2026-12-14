// The hostile-input review's case (review-pack/sampler-input.test.ts). glTF 2.0 § 3.11: an animation sampler's input
// accessor MUST be SCALAR with float32 components. skin.ts read it with readFloatAccessor, which converts any component
// type, so integer key times were taken as seconds. Equal key times stay accepted (exporters write them); decreasing
// ones were refused already.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPack, GlbError } from '../../src/pack/index.ts';
import { GltfBuilder } from './fixtures.ts';

function clipFile(componentType: number): Uint8Array {
  const g = new GltfBuilder();
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3') } }] });
  const lid = g.node({ name: 'lid', mesh, translation: [0, 1, 0] });
  const base = g.node({ name: 'base', mesh, children: [lid] });
  g.animation({ channels: [{ sampler: 0, target: { node: lid, path: 'rotation' } }], samplers: [{ input: g.accessor([0, 1], 'SCALAR', { componentType }), output: g.accessor([0, 0, 0, 1, 0.7071068, 0, 0, 0.7071068], 'VEC4') }] });
  g.scene([base]);
  return g.glb();
}

test('control: FLOAT key times pack', () => {
  assert.ok(buildPack([{ file: 'f.glb', bytes: clipFile(5126) }]).bytes.length > 0);
});

test('UNSIGNED_INT key times are refused as a GlbError', () => {
  let got: unknown = 'packed';
  try { buildPack([{ file: 'f.glb', bytes: clipFile(5125) }]); } catch (e) { got = e; }
  assert.ok(got instanceof GlbError, `got ${got === 'packed' ? 'a pack' : String(got)}`);
});

test('the refusal names the accessor and its component type; equal key times pack, decreasing ones are refused', () => {
  assert.throws(() => buildPack([{ file: 'f.glb', bytes: clipFile(5125) }]),
    /^GlbError: f\.glb: animations\[0\] \('animation0'\): sampler input accessor \d+ has componentType 5125; glTF requires float key times$/);
  const g = new GltfBuilder();
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3') } }] });
  const lid = g.node({ name: 'lid', mesh, translation: [0, 1, 0] });
  const base = g.node({ name: 'base', mesh, children: [lid] });
  const times = (t: number[]) => g.animation({ channels: [{ sampler: 0, target: { node: lid, path: 'rotation' } }], samplers: [{ input: g.accessor(t, 'SCALAR'), output: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0.7071068, 0, 0, 0.7071068], 'VEC4') }] });
  times([0, 1, 1]);
  g.scene([base]);
  assert.ok(buildPack([{ file: 'equal.glb', bytes: g.glb() }]).bytes.length > 0);
  const back = new GltfBuilder();
  const m2 = back.mesh({ primitives: [{ attributes: { POSITION: back.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3') } }] });
  const l2 = back.node({ name: 'lid', mesh: m2, translation: [0, 1, 0] });
  const b2 = back.node({ name: 'base', mesh: m2, children: [l2] });
  back.animation({ channels: [{ sampler: 0, target: { node: l2, path: 'rotation' } }], samplers: [{ input: back.accessor([0, 2, 1], 'SCALAR'), output: back.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0.7071068, 0, 0, 0.7071068], 'VEC4') }] });
  back.scene([b2]);
  assert.throws(() => buildPack([{ file: 'back.glb', bytes: back.glb() }]), /times decrease at key 2/);
});
