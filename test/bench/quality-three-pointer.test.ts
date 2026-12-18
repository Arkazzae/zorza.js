// The three.js adapter of the quality suite names the KHR_animation_pointer channels its loader made no track for
// (bench/quality/adapters/three.ts ignoredPointerChannels), and the report lists the difference as not equalised.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ignoredPointerChannels } from '../../bench/quality/adapters/three.ts';
import { NOT_EQUALISED } from '../../bench/quality/report.ts';

const pointer = (p: string) => ({ sampler: 0, target: { path: 'pointer', extensions: { KHR_animation_pointer: { pointer: p } } } });
const node = (path: string) => ({ sampler: 0, target: { node: 0, path } });
const NORMAL = '/materials/2/normalTexture/extensions/KHR_texture_transform/rotation';
const THICKNESS = '/materials/2/extensions/KHR_materials_volume/thicknessTexture/extensions/KHR_texture_transform/rotation';

test('pointer channels without a track are named, with the animation', () => {
  // As in PotOfCoalsAnimationPointer: two pointer channels, and GLTFLoader 0.187 gives a clip with no track.
  const json = { animations: [{ channels: [pointer(NORMAL), pointer(THICKNESS)] }] };
  const w = ignoredPointerChannels(json, 0, 0);
  assert.ok(w);
  assert.match(w, /no track for 2 of the 2 KHR_animation_pointer channel\(s\) of animation 0/);
  assert.ok(w.includes(NORMAL) && w.includes(THICKNESS));
});

test('node channels keep their tracks; only the pointer channels short of a track count', () => {
  const json = { animations: [{ channels: [node('rotation'), node('translation'), pointer(NORMAL)] }, { channels: [pointer(THICKNESS)] }] };
  assert.match(ignoredPointerChannels(json, 0, 2)!, /no track for 1 of the 1 .* of animation 0/);
  assert.match(ignoredPointerChannels(json, 1, 0)!, /of animation 1 \(.*thicknessTexture/);
});

test('a loader that animates the pointers, or a file without them, gives nothing', () => {
  const json = { animations: [{ channels: [node('rotation'), pointer(NORMAL), pointer(THICKNESS)] }, { channels: [node('scale')] }] };
  assert.equal(ignoredPointerChannels(json, 0, 3), null);
  assert.equal(ignoredPointerChannels(json, 1, 1), null);
  assert.equal(ignoredPointerChannels(json, 1, 0), null);
  assert.equal(ignoredPointerChannels(undefined, 0, 0), null);
});

test('the report lists animation pointers among what the suite does not make equal', () => {
  assert.ok(NOT_EQUALISED.some((s) => /KHR_animation_pointer/.test(s) && /three\.js/.test(s)));
});
