// Blended items through prepareDynamic, the path both backends list through: far to near at every distance, from a
// millimetre to a million kilometres, under the perspective and the orthographic projection. Two items may stand out
// of distance order only when their keys are equal (the float32 squared distance, or depth, read to 30 bits), and then
// in the blend list's order.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { markDirtyRange, prepareDynamic, spawnDynamic, type DynamicSet } from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { fakeContent } from './fakes.ts';
import { runProbe } from '../support/probe-process.ts';

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };

const device = {
  createBuffer: (d: { label: string; size: number }) => ({ label: d.label, size: d.size, destroy() {} }),
  createBindGroup: () => ({}),
  queue: { writeBuffer: () => {} },
} as unknown as GPUDevice;

/** Mesh 0: one blended submesh, a unit cull sphere at its origin. */
const { arena, materials } = fakeContent([1], [0]);

function blendedSet(n: number): { set: DynamicSet; handles: number[] } {
  const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, n, n);
  const handles: number[] = [];
  for (let i = 0; i < n; i++) handles.push(spawnDynamic(set, arena, materials, 0));
  return { set, handles };
}

/** A 90° camera at the origin looking along −Z, its near plane at 0.1 mm; the orthographic one starts 10⁷ m behind it. */
function planes(ortho: boolean): Float32Array {
  const view = mat4.lookAt(mat4.create(), [0, 0, 0], [0, 0, -1], [0, 1, 0]);
  const proj = ortho ? mat4.orthographicReverseZ(mat4.create(), -1e12, 1e12, -1e12, 1e12, -1e7, 1e13)
    : mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 1, 1e-4);
  return mat4.frustumPlanes(new Float32Array(24), mat4.mul(mat4.create(), proj, view));
}

/** Deterministic uniform numbers in [0, 1). */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/** The 30 bits of the key the plan names: the float32 pattern below the sign, its lowest bit dropped. */
const keyBits = (v: number): number => { f32[0] = v; return u32[0] >>> 1; };

/**
 * Checks every adjacent pair of the blended draws, by `measure` (the squared distance, or the orthographic depth): the first is at least as far as the second, or both have the same
 * key and stand in the blend list's order. Returns the pairs checked.
 */
function checkOrder(set: DynamicSet, measure: (h: number) => number, what: string): number {
  const order = set.drawOrder, n = set.visibleItems;
  const instance = set.itemInstance, pos = set.itemPos;
  for (let k = 1; k < n; k++) {
    const a = order[k - 1], b = order[k];
    const da = measure(instance[a]), db = measure(instance[b]);
    if (da >= db) continue;
    if (keyBits(da) === keyBits(db) && pos[a] < pos[b]) continue;
    assert.fail(`${what}: draw ${k - 1} at ${da} before draw ${k} at ${db} (keys ${keyBits(da)} and ${keyBits(db)}, `
      + `list places ${pos[a]} and ${pos[b]})`);
  }
  return n - 1;
}

test('blend order: a million adjacent pairs from 1 mm to 10⁹ m draw far to near, ties in list order', () => {
  const N = 1000, ROUNDS = 1002;
  const { set, handles } = blendedSet(N);
  const tr = set.transforms, next = random(0x5eed);
  const squared = (h: number): number => {
    const x = tr[h * 8], y = tr[h * 8 + 1], z = tr[h * 8 + 2];
    return x * x + y * y + z * z;
  };
  const p = planes(false);
  let pairs = 0;
  for (let round = 0; round < ROUNDS; round++) {
    for (let i = 0; i < N; i++) {
      const h = handles[i], o = h * 8;
      // Half log-uniform over 1 mm … 10⁹ m, half within a few float32 steps of an item placed before them.
      const near = i > 0 && next() < 0.5;
      const base = near ? Math.hypot(tr[handles[i - 1] * 8], tr[handles[i - 1] * 8 + 1], tr[handles[i - 1] * 8 + 2]) : 0;
      const d = near ? base * (1 + (next() - 0.5) * 2e-6) : 10 ** (-3 + 12 * next());
      const u = (next() - 0.5) * 1.2, v = (next() - 0.5) * 1.2;
      const s = d / Math.sqrt(1 + u * u + v * v);
      tr[o] = s * u; tr[o + 1] = s * v; tr[o + 2] = -s; tr[o + 3] = 1e-9;
    }
    markDirtyRange(set, 0, set.capacity);
    prepareDynamic(set, arena, p, 0, 0, 0);
    assert.equal(set.visibleItems, N, 'every item in view');
    pairs += checkOrder(set, squared, `round ${round}`);
  }
  assert.ok(pairs >= 1_000_000, `${pairs} pairs`);
});

test('blend order: under an orthographic view, depth along the axis at any distance, behind the camera as at the eye', () => {
  const N = 1000, ROUNDS = 101;
  const { set, handles } = blendedSet(N);
  const tr = set.transforms, next = random(0x0e7a);
  const depth = (h: number): number => { const z = -tr[h * 8 + 2]; return z < 0 ? 0 : z; };
  const p = planes(true);
  for (let round = 0; round < ROUNDS; round++) {
    for (let i = 0; i < N; i++) {
      const o = handles[i] * 8, r = next();
      // One in ten behind the camera: they sort as at depth 0, in the list's order.
      const z = r < 0.1 ? 10 ** (-3 + 9 * next()) : -(10 ** (-3 + 12 * next()));
      tr[o] = (next() - 0.5) * 1e6; tr[o + 1] = (next() - 0.5) * 1e6; tr[o + 2] = z; tr[o + 3] = 1e-9;
    }
    markDirtyRange(set, 0, set.capacity);
    prepareDynamic(set, arena, p, 0, 0, 0, false, 0, 0, -1);
    assert.equal(set.visibleItems, N, 'every item in view');
    checkOrder(set, depth, `orthographic round ${round}`);
  }
});

test('blend order: three items at 5, 6 and 7 km listed near first draw far first', () => {
  for (const ortho of [false, true]) {
    const { set, handles } = blendedSet(3);
    handles.forEach((h, i) => { set.transforms[h * 8 + 2] = -5000 - 1000 * i; set.transforms[h * 8 + 3] = 1; });
    markDirtyRange(set, 0, set.capacity);
    if (ortho) prepareDynamic(set, arena, planes(true), 0, 0, 0, false, 0, 0, -1);
    else prepareDynamic(set, arena, planes(false), 0, 0, 0);
    const drawn = Array.from(set.drawOrder.subarray(0, 3), it => set.itemInstance[it]);
    assert.deepEqual(drawn, [handles[2], handles[1], handles[0]], ortho ? 'orthographic' : 'perspective');
  }
});

test('blend order: positions that are not finite sort as the farthest, the finite ones far to near, frame after frame', () => {
  const { set, handles } = blendedSet(8);
  const tr = set.transforms;
  const at = [-3, Number.NaN, -1e7, Number.NEGATIVE_INFINITY, -2, -9e3, Number.NaN, -0.5];
  handles.forEach((h, i) => { tr[h * 8 + 2] = at[i]; tr[h * 8 + 3] = 1; });
  markDirtyRange(set, 0, set.capacity);
  const frames: number[][] = [];
  for (let f = 0; f < 2; f++) {
    prepareDynamic(set, arena, planes(false), 0, 0, 0);
    frames.push(Array.from(set.drawOrder.subarray(0, set.visibleItems), it => set.itemInstance[it]));
  }
  assert.deepEqual(frames[1], frames[0], 'the same order in both frames');
  const finite = frames[0].filter(h => Number.isFinite(tr[h * 8 + 2]));
  assert.deepEqual(finite.map(h => tr[h * 8 + 2]), [-1e7, -9e3, -3, -2, -0.5], 'finite items far to near');
  const first = frames[0].slice(0, frames[0].length - finite.length);
  assert.ok(first.every(h => !Number.isFinite(tr[h * 8 + 2])), `the others before every finite item: ${first.map(h => tr[h * 8 + 2])}`);
});

test('blend order: keying and sorting blended items allocates nothing in steady frames', async t => {
  const result = await runProbe([fileURLToPath(new URL('./blend-order-alloc-probe.ts', import.meta.url))]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});
