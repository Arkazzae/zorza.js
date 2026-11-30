// The end of a reduced clip. The runtime clamps time to the clip's duration
// and takes the frame as time · rate; a step channel shows a key only from the
// key's own frame on. If that product stops a hair short of the last frame, a
// step channel that changes on its last key never shows its last value, and a
// clip held at its end holds the pose before it. Key times are float32 and so
// is the stored rate, so "a hair short" is the common case, not a rare one.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClip, createCursors, sampleClip } from '../../src/anim/clip.ts';
import { compressClip } from '../../src/anim/compress.ts';
import { createPose } from '../../src/anim/pose.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import type { ClipData } from '../../src/asset/pack-reader.ts';
import { mulberry32 } from '../pack/fixtures.ts';

const SKELETON = { name: 'one', names: ['root'], parents: [-1], restTranslation: [0, 0, 0], restRotation: [0, 0, 0, 1], restScale: [1, 1, 1] };

/** One joint whose translation steps through `values` at `times` (seconds, stored as float32 like every key time). */
function stepClip(times: number[], values: number[][]): ClipData {
  const n = times.length;
  return {
    name: 'steps', skeleton: 0, duration: Math.fround(times[n - 1]),
    trackKeyCount: Uint32Array.of(n), trackFirstTime: Uint32Array.of(0),
    channelJoint: Uint16Array.of(0), channelPath: Uint8Array.of(0), channelInterpolation: Uint8Array.of(0), channelTrack: Uint32Array.of(0), channelFirstValue: Uint32Array.of(n),
    data: Float32Array.of(...times, ...values.flat()),
  };
}

/** Translation of the joint at time t, from the sampled clip and from its reduced form. */
function bothAt(clip: ClipData, t: number): { sampled: number[]; reduced: number[]; frameRate: number; frameCount: number } {
  const skel = createSkeleton(SKELETON);
  const c = compressClip(SKELETON, clip);
  const pose = createPose(1);
  const at = (data: Parameters<typeof createClip>[1]): number[] => {
    const runtime = createClip(skel, data);
    sampleClip(runtime, createCursors(runtime), t, pose, null);
    return [...pose.t];
  };
  return { sampled: at(clip), reduced: at({ ...c.fields, name: clip.name, skeleton: 0, duration: clip.duration }), frameRate: c.fields.frameRate, frameCount: c.fields.frameCount };
}

const near = (a: number[], b: number[]): boolean => a.every((v, i) => Math.abs(v - b[i]) < 1e-3);

test('a step channel that changes on its last key ends on that value, reduced as sampled', () => {
  // 1.9 s is not a float32: the stored duration is 2.4e-8 s short of frame 57 at 30 frames a second.
  const clip = stepClip([0, 0.7, 1.9], [[0, 0, 0], [0, 0, -2], [-6, 0, -2]]);
  const end = bothAt(clip, clip.duration);
  assert.deepEqual(end.sampled, [-6, 0, -2]);
  assert.ok(near(end.reduced, [-6, 0, -2]), `the reduced clip ends on ${end.reduced}`);
  // A moment earlier both still show the key before.
  const before = bothAt(clip, clip.duration - 0.01);
  assert.ok(near(before.sampled, [0, 0, -2]) && near(before.reduced, [0, 0, -2]));
  // And a clip that is played past its end (time is clamped) holds the same pose.
  assert.ok(near(bothAt(clip, clip.duration + 5).reduced, [-6, 0, -2]));
  assert.equal(compressClip(SKELETON, clip).report.withinTolerance, true);
});

test('the last frame of the grid is reached at the duration, whatever the duration and the key rate', () => {
  const random = mulberry32(5);
  for (let round = 0; round < 400; round++) {
    // Keys on a grid of 24, 25, 30 or 60 a second (detected by the compressor), or off any grid (30 is assumed
    // and the rate is then fitted to the duration).
    const rate = [24, 25, 30, 60, 0][round % 5];
    const keys = 2 + Math.floor(random() * 90), length = 0.2 + random() * 9;
    const times = Array.from({ length: keys }, (_, k) => (rate > 0 ? k / rate : (k / (keys - 1)) * length));
    const values = times.map((_, k) => [k, -k, k % 3]);
    const clip = stepClip(times, values);
    const end = bothAt(clip, clip.duration);
    const last = values[keys - 1];
    assert.deepEqual(end.sampled, last);
    assert.ok(near(end.reduced, last), `round ${round} (${keys} keys, ${rate || 'no'} grid, ${clip.duration} s): the reduced clip ends on ${end.reduced}, the sampled one on ${last}`);
    // What makes it so: time · rate reaches the last frame, and the grid does not run past the duration by more than a microsecond.
    assert.ok(clip.duration * end.frameRate >= end.frameCount - 1, `round ${round}: ${clip.duration} · ${end.frameRate} < ${end.frameCount - 1}`);
    assert.ok((end.frameCount - 1) / end.frameRate <= clip.duration + 1e-6);
  }
});
