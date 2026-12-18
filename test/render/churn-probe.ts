// Run by lifecycle.test.ts as `node --expose-gc test/render/churn-probe.ts [--churn N] [--frames N] [--timings]`.
// A dynamic set holding 50,000 instances of four kinds of mesh (one with two
// submeshes, one blended): every frame it despawns N random live instances,
// spawns N new ones of random kinds, tints and places them, then runs the
// frame's lifecycle and CPU path exactly as engine.frame does (flush, the
// attachment resolver, prepareDynamic) against a counting fake device.
// Prints one JSON line: growth after warm-up, heap and GC counts over the
// run, every stale handle checked, the draw list compared with a fresh set
// holding the final live instances, and (with --timings) per-phase CPU ms.

import { GCProfiler } from 'node:v8';
import { reportProbeProgress } from '../support/probe-process.ts';
import {
  despawnDynamic, liveSlot, markDirty, prepareDynamic, setDynamicTint, spawnDynamic, SLOT_INFO, S_GEN, type DynamicSet, type SpawnOptions,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import { attach, createAttachments, detach, ensureSlots, resolveAttachments, type AttachOptions } from '../../src/scene/attachments.ts';
import { addInstanceAnchor, addWorldAnchor, createAnchors, projectAnchors } from '../../src/ui/anchors.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { D_GEOMETRY, D_INSTANCE_COUNT, DRAW_FIELDS, D_FIRST_INSTANCE } from '../../src/render/draw-list.ts';
import { countingDevice, fakeContent, frustum } from './fakes.ts';

const gc = (globalThis as unknown as { gc?: () => void }).gc;
if (!gc) throw new Error('run with --expose-gc');
const arg = (name: string, fallback: number): number => {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const LIVE = arg("--live", 50000), CHURN = arg("--churn", 2000), FRAMES = arg("--frames", 600), WARMUP = arg("--warmup", 400);
// Besides the churned field: PAIRS parents that move every frame, each carrying a child (a few re-attached or
// detached per frame), and ANCHORS anchors (half on instances, some on churned ones) projected every frame.
const PAIRS = arg("--pairs", 2000), ANCHORS = arg("--anchors", 5000);
const timings = process.argv.includes('--timings');
// Node's performance.now allocates on every call: prepareDynamic's timers are stubbed for the allocation run.
const realNow = performance.now.bind(performance);
if (!timings) (performance as unknown as { now: () => number }).now = () => 0;

// Kinds: 0 one submesh, 1 two submeshes, 2 one submesh, 3 one blended submesh (geometry 4).
const { arena, materials } = fakeContent([1, 2, 1, 1], [4]);
const { device, counts } = countingDevice();
const planes = frustum(60);
const set = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, LIVE + 2 * PAIRS, LIVE + LIVE / 4 + 2 * PAIRS);
const att = createAttachments();
ensureSlots(att, set.capacity);
// Spawn options per tint, made once (the game's own objects; the engine does not allocate them).
const PALETTE = [[1, 0.5, 0.5, 1], [0.5, 1, 0.5, 1], [0.5, 0.5, 1, 1], [1, 1, 0.5, 1], [0.5, 1, 1, 1]];
const OPTS: SpawnOptions[] = PALETTE.map((tint) => ({ tint }));

// xorshift32; returns a small integer in [0, 2^30) (a double returned from a call that is not inlined is boxed).
const rng = new Int32Array([0x1e3779b9]);
const rand30 = (): number => {
  let x = rng[0];
  x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
  rng[0] = x;
  return x & 0x3fffffff;
};
const U = 1 / 1073741824;
const live = new Int32Array(LIVE);
const dead = new Int32Array(Math.max(1, CHURN) * (FRAMES + WARMUP));
let deadCount = 0;
const kindOf = new Uint8Array(LIVE);

function place(slot: number): void {
  const t = set.transforms, o = slot * 8;
  t[o] = (rand30() * U - 0.5) * 80; t[o + 1] = (rand30() * U - 0.5) * 40; t[o + 2] = (rand30() * U - 0.5) * 40; t[o + 3] = 0.5 + rand30() * U * 0.5;
  t[o + 4] = 0; t[o + 5] = 0; t[o + 6] = 0; t[o + 7] = 1;
  markDirty(set, slot);
}

function spawnOne(i: number): void {
  const kind = rand30() & 3;
  const slot = spawnDynamic(set, arena, materials, kind, OPTS[rand30() % OPTS.length]);
  live[i] = set.handles[slot];
  kindOf[i] = kind;
  place(slot);
}

const phase = new Float64Array(8); // game (despawn + spawn + writes), flush + resolve, prepare, total, then prepare's own split
function frame(churn: number): void {
  const t0 = timings ? realNow() : 0;
  for (let k = 0; k < churn; k++) {
    const i = rand30() % LIVE;
    const h = live[i];
    if (!despawnDynamic(set, h)) throw new Error('a live handle was rejected');
    dead[deadCount++] = h;
    spawnOne(i);
  }
  if (!timings) others();
  const t1 = timings ? realNow() : 0;
  flushRemovals(set, arena, att);
  resolveAttachments(att, set);
  const t2 = timings ? realNow() : 0;
  prepareDynamic(set, arena, planes, 0, 0, 60);
  if (!timings) projectAnchors(anchors, camera, set, 1920, 1080);
  if (timings) {
    const t3 = realNow();
    phase[0] += t1 - t0; phase[1] += t2 - t1; phase[2] += t3 - t2; phase[3] += t3 - t0;
    phase[4] += set.msTransforms; phase[5] += set.msCull; phase[6] += set.msSort; phase[7] += set.msWrite;
  }
}

/** The same new data written into existing instances (no lifecycle): what writing it costs anyway. */
function rewrite(n: number): void {
  for (let k = 0; k < n; k++) {
    const slot = liveSlot(set, live[rand30() % LIVE]);
    const tint = PALETTE[rand30() % PALETTE.length];
    setDynamicTint(set, slot, tint[0], tint[1], tint[2], tint[3]);
    place(slot);
  }
}

/** Interleaved timing (--timings): blocks of no churn, in-place rewrites and churn, so all three see the same machine state. */
const variantMs = new Float64Array(3 * 8), variantFrames = new Float64Array(3);
function timedFrame(variant: number): void {
  const t0 = realNow();
  if (variant === 1) rewrite(CHURN);
  else if (variant === 2) {
    for (let k = 0; k < CHURN; k++) {
      const i = rand30() % LIVE;
      despawnDynamic(set, live[i]);
      dead[deadCount++] = live[i];
      spawnOne(i);
    }
  }
  const t1 = realNow();
  flushRemovals(set, arena, att);
  resolveAttachments(att, set);
  const t2 = realNow();
  prepareDynamic(set, arena, planes, 0, 0, 60);
  const t3 = realNow(), b = variant * 8;
  variantMs[b] += t1 - t0; variantMs[b + 1] += t2 - t1; variantMs[b + 2] += t3 - t2; variantMs[b + 3] += t3 - t0;
  variantMs[b + 4] += set.msTransforms; variantMs[b + 5] += set.msCull; variantMs[b + 6] += set.msSort; variantMs[b + 7] += set.msWrite;
  variantFrames[variant]++;
}

function sizes(s: DynamicSet): number[] {
  return [
    s.capacity, s.itemCapacity, s.transforms.length, s.records.length, s.sortedSolid.length, s.handles.length, s.sorter.keys.length,
    s.list.data.length, s.segKey.length, s.sigHead.length,
  ];
}

for (let i = 0; i < LIVE; i++) spawnOne(i);
const parents = new Int32Array(PAIRS), children = new Int32Array(PAIRS);
const ATTACH: AttachOptions = { offset: [0, 1, 0, 1, 0, 0, 0, 1] }, KEEP: AttachOptions = { keepWorld: true, onParentRemoved: 'detach' };
for (let i = 0; i < PAIRS; i++) {
  // The slot first, as spawnOne does: a spawn that grows storage replaces set.handles.
  const parent = spawnDynamic(set, arena, materials, 0);
  parents[i] = set.handles[parent];
  const child = spawnDynamic(set, arena, materials, 2);
  children[i] = set.handles[child];
  attach(att, set, children[i], parents[i], ATTACH);
}
const firstParent = liveSlot(set, parents[0]);
const anchors = createAnchors(ANCHORS);
for (let k = 0; k < ANCHORS; k++) {
  if (k % 2 === 0) addWorldAnchor(anchors, k % 50, 1, Math.floor(k / 50));
  else addInstanceAnchor(anchors, k % 4 === 1 ? live[k % LIVE] : children[k % PAIRS], 0, 0.5, 0);
}
const camera = createCamera(1, 0.1);
lookAt(camera, 0, 30, 60, 0, 0, 0);
updateCamera(camera, 16 / 9);
let tick = 0;
function others(): void {
  // Parents move (every one, the bulk path), a few children are re-attached or detached and attached back.
  tick++;
  for (let i = 0; i < PAIRS; i++) set.transforms[(firstParent + i * 2) * 8] = (tick % 100) * 0.01 + i;
  for (let i = 0; i < PAIRS; i++) markDirty(set, firstParent + i * 2);
  for (let k = 0; k < 8; k++) {
    const i = rand30() % PAIRS;
    if ((tick + k) % 2 === 0) attach(att, set, children[i], parents[i], (tick & 1) === 0 ? ATTACH : KEEP);
    else { detach(att, set, children[i]); attach(att, set, children[i], parents[i], ATTACH); }
  }
}
prepareDynamic(set, arena, planes, 0, 0, 60);
function run(n: number, churn: number): void {
  for (let f = 0; f < n; f++) frame(churn);
}
run(WARMUP, CHURN);
reportProbeProgress(`warmed up: ${WARMUP} frames`);
const sizesBefore = sizes(set), buffersBefore = counts.buffers, rebuildsBefore = set.rebuilds;
const bytesBefore = counts.bytes, recordBytesBefore = counts.recordBytes, transformBytesBefore = counts.transformBytes, writesBefore = counts.writes;
phase.fill(0);
gc();
await new Promise((r) => setTimeout(r, 20));
// The profiler records each collection as it ends, on the main thread, so the count holds the run's collections and
// no other. (Performance entries arrive later, from the event loop: on a loaded machine the 20 ms timer can fire
// before the entry of the collection above is delivered, and that collection was counted as one in the run.)
const profiler = new GCProfiler();
profiler.start();
const heapBefore = process.memoryUsage().heapUsed;
if (timings) {
  // FRAMES frames per variant, in blocks of 40 (the first 5 of each block are not counted).
  for (let block = 0; block < FRAMES / 40; block++) {
    for (let v = 0; v < 3; v++) {
      for (let f = 0; f < 5; f++) frame(v === 2 ? CHURN : 0);
      const saved = variantFrames[v];
      for (let f = 0; f < 35; f++) timedFrame(v);
      if (variantFrames[v] - saved !== 35) throw new Error('timing');
    }
  }
} else run(FRAMES, CHURN);
const heapAfter = process.memoryUsage().heapUsed;
const gcsDuringRun = profiler.stop()?.statistics.length ?? 0;
const sizesAfter = sizes(set), buffersAfter = counts.buffers;
const bytesRun = counts.bytes - bytesBefore, recordBytesRun = counts.recordBytes - recordBytesBefore;
const transformBytesRun = counts.transformBytes - transformBytesBefore, writesRun = counts.writes - writesBefore;

// Every handle of every removed generation is rejected; every live one accepted.
let staleAccepted = 0, liveRejected = 0, maxGen = 0;
for (let k = 0; k < deadCount; k++) if (liveSlot(set, dead[k]) >= 0) staleAccepted++;
for (let i = 0; i < LIVE; i++) if (liveSlot(set, live[i]) < 0) liveRejected++;
for (let sl = 1; sl < set.count; sl++) maxGen = Math.max(maxGen, set.slotInfo[sl * SLOT_INFO + S_GEN]);

// The draw list against a fresh set holding exactly the live instances (same kinds, transforms, tints).
function drawn(s: DynamicSet): string[] {
  const out: string[] = [];
  const d = s.list.data;
  for (let i = 0; i < s.list.count; i++) {
    const o = i * DRAW_FIELDS, g = d[o + D_GEOMETRY], first = d[o + D_FIRST_INSTANCE], n = d[o + D_INSTANCE_COUNT];
    for (let k = 0; k < n; k++) {
      const it = s.drawOrder[first + k], slot = s.itemInstance[it], t = s.transforms, b = slot * 8;
      out.push(`${g}|${t[b]},${t[b + 1]},${t[b + 2]},${t[b + 3]}|${s.records[it * 28 + 16]},${s.records[it * 28 + 17]}`);
    }
  }
  return out.sort();
}
const fresh = createDynamicSet(device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, LIVE + 2 * PAIRS, LIVE + 2 * PAIRS);
for (let i = 0; i < LIVE; i++) {
  const slot = liveSlot(set, live[i]);
  const tint = Array.from(set.tint.subarray(slot * 4, slot * 4 + 4));
  const fs = spawnDynamic(fresh, arena, materials, kindOf[i], { tint });
  fresh.transforms.set(set.transforms.subarray(slot * 8, slot * 8 + 8), fs * 8);
  markDirty(fresh, fs);
}
for (let i = 0; i < PAIRS; i++) for (const [h, kind] of [[parents[i], 0], [children[i], 2]]) {
  const slot = liveSlot(set, h), fs = spawnDynamic(fresh, arena, materials, kind);
  fresh.transforms.set(set.transforms.subarray(slot * 8, slot * 8 + 8), fs * 8);
  markDirty(fresh, fs);
}
prepareDynamic(fresh, arena, planes, 0, 0, 60);
const a = drawn(set), b = drawn(fresh);
let mismatches = Math.abs(a.length - b.length);
for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) mismatches++;
// The draws merge as well as a sorted list would: one draw per (pipeline, texture set, geometry) run.
process.stdout.write(JSON.stringify({
  live: LIVE, churn: CHURN, frames: FRAMES, timings,
  grew: sizesBefore.some((v, i) => v !== sizesAfter[i]) || buffersAfter !== buffersBefore, sizesBefore, sizesAfter,
  bytesPerFrame: (heapAfter - heapBefore) / FRAMES, gcs: gcsDuringRun,
  staleChecked: deadCount, staleAccepted, liveRejected, maxGeneration: maxGen,
  alive: set.alive, slotsFree: set.freeCount, rebuildsDuringRun: set.rebuilds - rebuildsBefore,
  attachments: att.count, resolvedLastFrame: att.resolved, anchorsVisible: anchors.visible,
  drawnItems: a.length, freshItems: b.length, mismatches, draws: set.list.count, freshDraws: fresh.list.count,
  uploadBytesPerFrame: bytesRun / FRAMES, recordBytesPerFrame: recordBytesRun / FRAMES,
  transformBytesPerFrame: transformBytesRun / FRAMES, writesPerFrame: writesRun / FRAMES,
  msPerFrame: timings ? Object.fromEntries(['none', 'rewrite', 'churn'].map((name, v) => {
    const b = v * 8, n = variantFrames[v];
    return [name, {
      frames: n, game: variantMs[b] / n, flushResolve: variantMs[b + 1] / n, prepare: variantMs[b + 2] / n, total: variantMs[b + 3] / n,
      prepareUploads: variantMs[b + 4] / n, prepareCull: variantMs[b + 5] / n, prepareBlendSort: variantMs[b + 6] / n, prepareBlendWrite: variantMs[b + 7] / n,
    }];
  })) : null,
}) + '\n');
