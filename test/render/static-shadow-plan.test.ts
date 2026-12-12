// Static planning for shadows: statics with castShadows: false go to chunks
// of their own (so the casting chunks' depth bundles exclude them), and the
// plan records which chunks cast.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planStatics } from '../../src/render/static-world.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { ResolvedStatic } from '../../src/render/content-defaults.ts';

const mesh = { aabbMin: [-0.5, -0.5, -0.5], aabbMax: [0.5, 0.5, 0.5] } as unknown as MeshDesc;

test('non-casting statics get their own chunks; chunkCasts marks the casting ones', () => {
  const at = (x: number, castShadows?: boolean): ResolvedStatic => ({ mesh: 0, position: [x, 0, 0], rotation: [0, 0, 0, 1], scale: 1, castShadows });
  const statics = [at(1), at(2, false), at(3, true), at(40), at(41, false)];
  const plan = planStatics([mesh], statics, 16, false, () => true);
  assert.equal(plan.chunkCount, 4);
  // Same cell, different casting flag → different chunks.
  assert.equal(plan.chunkOfStatic[0], plan.chunkOfStatic[2]);
  assert.notEqual(plan.chunkOfStatic[0], plan.chunkOfStatic[1]);
  assert.notEqual(plan.chunkOfStatic[3], plan.chunkOfStatic[4]);
  for (let i = 0; i < statics.length; i++) {
    assert.equal(plan.chunkCasts[plan.chunkOfStatic[i]], statics[i].castShadows === false ? 0 : 1);
  }
  // Without any opt-out the chunking is unchanged.
  const plain = planStatics([mesh], statics.map(s => ({ ...s, castShadows: undefined })), 16, false, () => true);
  assert.equal(plain.chunkCount, 2);
  assert.ok(plain.chunkCasts.every(v => v === 1));
});
