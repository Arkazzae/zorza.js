// Cursor sampling (walk from the previous key, binary search on jumps) must
// give exactly what a fresh search gives, at any time and in any order.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip, createCursors, decodeKey, sampleClip, seekF32, seekU16, type AnimClip } from '../../src/anim/clip.ts';
import { createPose, type Pose } from '../../src/anim/pose.ts';
import { compressClip } from '../../src/anim/compress.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import type { ClipData } from '../../src/asset/pack-reader.ts';
import { aa, angle } from './fixtures.ts';

function bruteKey(times: ArrayLike<number>, f: number, n: number, t: number): number {
  let k = 0;
  for (let i = 0; i <= n - 2; i++) if (times[f + i] <= t) k = i;
  return k;
}

test('seek from any cursor equals a brute-force search (random keys with duplicates, out-of-range times)', () => {
  const rng = createRng(11);
  for (let trial = 0; trial < 300; trial++) {
    const n = 2 + Math.floor(rng() * 40);
    const f = Math.floor(rng() * 5);
    const times = new Float32Array(f + n);
    const frames = new Uint16Array(f + n);
    let x = 0, fr = 0;
    for (let i = 0; i < n; i++) {
      x += rng() < 0.15 ? 0 : rng() * 0.2;
      fr += 1 + Math.floor(rng() * 4);
      times[f + i] = x;
      frames[f + i] = fr;
    }
    for (let q = 0; q < 50; q++) {
      const t = rng() * (x + 0.4) - 0.2, k0 = Math.floor(rng() * n);
      assert.equal(seekF32(times, f, n, k0, t), bruteKey(times, f, n, t), `f32 n=${n} k0=${k0} t=${t}`);
      const tf = rng() * (fr + 4) - 2;
      assert.equal(seekU16(frames, f, n, k0, tf), bruteKey(frames, f, n, tf), `u16 n=${n} k0=${k0} t=${tf}`);
    }
  }
});

const skel = createSkeleton({
  names: ['a', 'b', 'c'], parents: [-1, 0, 1],
  restTranslation: [0, 0, 0, 0, 1, 0, 0, 1, 0], restRotation: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], restScale: [1, 1, 1, 1, 1, 1, 1, 1, 1],
});

/** Three tracks with irregular key times; translation and rotation channels on them. */
function irregularClip(seed: number): ClipData {
  const rng = createRng(seed);
  const tracks: number[][] = [];
  for (let k = 0; k < 3; k++) {
    const ts = [0];
    while (ts[ts.length - 1] < 2) ts.push(Math.min(2, ts[ts.length - 1] + 0.01 + rng() * 0.12));
    tracks.push(ts);
  }
  const data: number[] = [];
  const trackFirstTime = tracks.map((ts) => { const f = data.length; data.push(...ts); return f; });
  const chans = [
    { joint: 0, path: 0, track: 0, v: (t: number) => [Math.sin(3 * t), t * t, Math.cos(5 * t)] },
    { joint: 1, path: 1, track: 1, v: (t: number) => aa(0.2, 1, -0.4, 2.5 * Math.sin(2 * t)) },
    { joint: 2, path: 1, track: 2, v: (t: number) => aa(1, 0.1, 0.3, 1.5 * Math.cos(4 * t)) },
    { joint: 2, path: 0, track: 0, v: (t: number) => [0.1 * t, 1 + 0.2 * Math.sin(7 * t), 0] },
  ];
  const channelFirstValue = chans.map((c) => {
    const f = data.length;
    for (const t of tracks[c.track]) data.push(...c.v(t));
    return f;
  });
  return {
    name: 'irregular', skeleton: 0, duration: 2,
    trackKeyCount: Uint32Array.from(tracks.map((t) => t.length)), trackFirstTime: Uint32Array.from(trackFirstTime),
    channelJoint: Uint16Array.from(chans.map((c) => c.joint)), channelPath: Uint8Array.from(chans.map((c) => c.path)),
    channelInterpolation: new Uint8Array(chans.length).fill(1), channelTrack: Uint32Array.from(chans.map((c) => c.track)),
    channelFirstValue: Uint32Array.from(channelFirstValue), data: Float32Array.from(data),
  };
}

/** Independent evaluation of a sampled linear clip: linear key scan, lerp, slerp. */
function bruteSampled(clip: ClipData, time: number, joint: number, path: number, out: number[]): void {
  for (let c = 0; c < clip.channelJoint.length; c++) {
    if (clip.channelJoint[c] !== joint || clip.channelPath[c] !== path) continue;
    const tr = clip.channelTrack[c], n = clip.trackKeyCount[tr], f = clip.trackFirstTime[tr], d = clip.data;
    const t = Math.min(clip.duration, Math.max(0, time));
    const k = bruteKey(d, f, n, t), t0 = d[f + k], t1 = d[f + k + 1];
    const a = t <= t0 ? 0 : t >= t1 ? 1 : (t - t0) / (t1 - t0);
    const size = path === 1 ? 4 : 3, v = clip.channelFirstValue[c];
    const p = Array.from({ length: size }, (_, i) => d[v + k * size + i]), q = Array.from({ length: size }, (_, i) => d[v + (k + 1) * size + i]);
    if (size === 3) { for (let i = 0; i < 3; i++) out[i] = p[i] + (q[i] - p[i]) * a; return; }
    let dot = p[0] * q[0] + p[1] * q[1] + p[2] * q[2] + p[3] * q[3];
    if (dot < 0) { dot = -dot; for (let i = 0; i < 4; i++) q[i] = -q[i]; }
    const om = Math.acos(Math.min(1, dot)), so = Math.sin(om);
    const s0 = so < 1e-9 ? 1 - a : Math.sin((1 - a) * om) / so, s1 = so < 1e-9 ? a : Math.sin(a * om) / so;
    const r = p.map((x, i) => s0 * x + s1 * q[i]), l = Math.hypot(...r);
    for (let i = 0; i < 4; i++) out[i] = r[i] / l;
    return;
  }
}

/** Times: forward with wrap-around, backward with wrap-around, then random jumps. */
function timeline(seed: number, duration: number): number[] {
  const rng = createRng(seed), out: number[] = [];
  let t = 0;
  for (let i = 0; i < 1500; i++) { t = (t + rng() * 0.09) % duration; out.push(t); }
  for (let i = 0; i < 1500; i++) { t -= rng() * 0.09; if (t < 0) t += duration; out.push(t); }
  for (let i = 0; i < 500; i++) out.push(rng() * (duration + 0.4) - 0.2);
  for (let i = 0; i < 500; i++) { t = (t + (i % 50 < 25 ? 1 : -1) * rng() * 0.3 + duration) % duration; out.push(t); }
  return out;
}

function samePose(a: Pose, b: Pose, msg: string): void {
  for (let i = 0; i < a.t.length; i++) assert.equal(a.t[i], b.t[i], `${msg} t[${i}]`);
  for (let i = 0; i < a.r.length; i++) assert.equal(a.r[i], b.r[i], `${msg} r[${i}]`);
}

function runCursorCheck(clip: AnimClip, seed: number, brute: ((t: number, pose: Pose) => void) | null): void {
  const cur = createCursors(clip), withCursor = createPose(3), fresh = createPose(3), ref = createPose(3);
  for (const t of timeline(seed, clip.duration)) {
    sampleClip(clip, cur, t, withCursor, null);
    sampleClip(clip, createCursors(clip), t, fresh, null);
    samePose(withCursor, fresh, `t=${t}`);
    if (brute) {
      brute(t, ref);
      for (let i = 0; i < ref.t.length; i++) assert.ok(Math.abs(ref.t[i] - withCursor.t[i]) < 2e-6, `brute t at ${t}`);
      for (let j = 0; j < 3; j++) assert.ok(angle(ref.r, j * 4, withCursor.r, j * 4) < 1e-5, `brute r${j} at ${t}`);
    }
  }
}

test('sampled clips: cursor sampling equals fresh search and an independent brute-force evaluation (loops, reverse, jumps)', () => {
  const data = irregularClip(5);
  const clip = createClip(skel, data);
  const v = [0, 0, 0, 0];
  runCursorCheck(clip, 21, (t, pose) => {
    pose.t.set(skel.restT); pose.r.set(skel.restR);
    for (const [j, p] of [[0, 0], [1, 1], [2, 1], [2, 0]] as const) {
      bruteSampled(data, t, j, p, v);
      if (p === 0) pose.t.set(v.slice(0, 3), j * 3); else pose.r.set(v, j * 4);
    }
  });
});

test('sampled clips skip invalid track indices without aliasing a valid cursor', () => {
  const clip = createClip(skel, irregularClip(5));
  const cursors = createCursors(clip);
  const pose = createPose(skel.jointCount);
  // A clip supplied by a JS caller can have arbitrary keys in place of a Uint32Array.
  Object.defineProperty(cursors, '__proto__', { set() { assert.fail('unexpected cursor write'); } });
  for (const key of ['__proto__', '0', -1, 0.5, NaN, 2 ** 32, clip.cursorCount]) {
    const activeTracks = [key, 2] as unknown as Uint32Array;
    cursors.fill(0);
    sampleClip({ ...clip, activeTracks }, cursors, clip.duration, pose, null);
    assert.equal(cursors[0], 0);
    assert.equal(cursors[2], clip.trackKeys[2] - 2);
  }
});

test('reduced clips: per-channel cursors equal fresh search and a brute-force decode (loops, reverse, jumps)', () => {
  const data = irregularClip(9);
  const r = compressClip(skel, data, { tolerance: 0.001, frameRate: 60 });
  const reduced = { ...r.fields, name: 'r', skeleton: 0, duration: data.duration };
  const clip = createClip(skel, reduced);
  assert.ok(clip.channelCount > 0);
  const a = new Float64Array(4), b = new Float64Array(4);
  runCursorCheck(clip, 33, (t, pose) => {
    sampleClip(clip, createCursors(clip), -1, pose, null); // base pose
    const fr = Math.min(reduced.frameCount - 1, Math.max(0, Math.min(t, data.duration) * reduced.frameRate));
    for (let c = 0; c < reduced.channelJoint.length; c++) {
      const n = reduced.channelKeyCount[c];
      if (n < 2) continue;
      const first = reduced.channelFirstKey[c], k = bruteKey(reduced.keyFrames, first, n, fr);
      const f0 = reduced.keyFrames[first + k], f1 = reduced.keyFrames[first + k + 1];
      const u = fr <= f0 ? 0 : fr >= f1 ? 1 : (fr - f0) / (f1 - f0);
      const path = reduced.channelPath[c], j = reduced.channelJoint[c];
      decodeKey(reduced.keyValues, (first + k) * 3, path, reduced.channelRange, c * 6, a, 0);
      decodeKey(reduced.keyValues, (first + k + 1) * 3, path, reduced.channelRange, c * 6, b, 0);
      if (path === 1) {
        const s = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1;
        const q = [0, 1, 2, 3].map((i) => a[i] * (1 - u) + s * b[i] * u), l = Math.hypot(...q);
        pose.r.set(q.map((x) => x / l), j * 4);
      } else {
        pose.t.set([0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * u), j * 3);
      }
    }
  });
});
