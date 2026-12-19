// Attachments against a reference written from the definition (4×4 matrices
// composed in double precision): chains to the maximum depth, moving parents,
// changing offsets, uniform scale, joint parents on an animated instance;
// removal policies; detach; the idle-frame constant check; and the cost of
// 10 000 rows whose parents all move (its bound for the reference machine is
// asserted with ZORZA_TIMING=1; see that test).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  despawnDynamic, liveSlot, markDirty, markDirtyRange, spawnDynamic, type DynamicSet,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet } from '../../src/render/dynamic-draws-webgpu.ts';
import {
  attach, createAttachments, detach, ensureSlots, MAX_ATTACH_DEPTH, parentOf, resolveAttachments, setOffset, type Attachments,
} from '../../src/scene/attachments.ts';
import { flushRemovals } from '../../src/scene/lifecycle.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { createClip } from '../../src/anim/clip.ts';
import { compileGraph } from '../../src/anim/graph.ts';
import { createAnimWorld } from '../../src/anim/world.ts';
import { countingDevice, fakeContent } from '../render/fakes.ts';
import { humanoid40, humanoidClip, skeletonData } from '../anim/fixtures.ts';

type M4 = number[]; // column-major 4×4, doubles

/** T · R(q) · S(s) from the definition. */
function trs(px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, s: number): M4 {
  const xx = qx * qx, yy = qy * qy, zz = qz * qz, xy = qx * qy, xz = qx * qz, yz = qy * qz, wx = qw * qx, wy = qw * qy, wz = qw * qz;
  return [
    (1 - 2 * (yy + zz)) * s, 2 * (xy + wz) * s, 2 * (xz - wy) * s, 0,
    2 * (xy - wz) * s, (1 - 2 * (xx + zz)) * s, 2 * (yz + wx) * s, 0,
    2 * (xz + wy) * s, 2 * (yz - wx) * s, (1 - 2 * (xx + yy)) * s, 0,
    px, py, pz, 1,
  ];
}
function mul(a: M4, b: M4): M4 {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
/** 3×4 rows (the engine's joint layout) as a column-major 4×4. */
function fromRows(m: ArrayLike<number>, o: number): M4 {
  return [m[o], m[o + 4], m[o + 8], 0, m[o + 1], m[o + 5], m[o + 9], 0, m[o + 2], m[o + 6], m[o + 10], 0, m[o + 3], m[o + 7], m[o + 11], 1];
}
function slotMatrix(dyn: DynamicSet, slot: number): M4 {
  const t = dyn.transforms, o = slot * 8;
  return trs(t[o], t[o + 1], t[o + 2], t[o + 4], t[o + 5], t[o + 6], t[o + 7], t[o + 3]);
}
function offsetMatrix(f: ArrayLike<number>): M4 {
  return trs(f[0], f[1], f[2], f[4], f[5], f[6], f[7], f[3]);
}
/** Largest difference between the child's stored transform (as a matrix) and `want`: position, and the rest of the matrix. */
function error(dyn: DynamicSet, slot: number, want: M4): { pos: number; basis: number } {
  const got = slotMatrix(dyn, slot);
  let pos = 0, basis = 0;
  for (let k = 0; k < 3; k++) pos = Math.max(pos, Math.abs(got[12 + k] - want[12 + k]));
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) basis = Math.max(basis, Math.abs(got[c * 4 + r] - want[c * 4 + r]));
  return { pos, basis };
}

function unitQuat(r: () => number): number[] {
  const q = [r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5];
  const l = Math.hypot(...q);
  return q.map((v) => v / l);
}
function rng(seed: number): () => number {
  let x = seed | 0 || 1;
  return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; };
}

function setup(capacity = 64): { dyn: DynamicSet; att: Attachments; spawn: () => number; flush: () => void; arena: ReturnType<typeof fakeContent>['arena'] } {
  const { arena, materials } = fakeContent([1, 2]);
  const dyn = createDynamicSet(countingDevice().device, createMemory(), {} as GPUBindGroupLayout, {} as GPUBuffer, capacity, capacity * 2);
  const att = createAttachments(8);
  ensureSlots(att, dyn.capacity);
  return {
    dyn, att, arena,
    // The slot first: a spawn that grows storage replaces dyn.handles.
    spawn: () => { const slot = spawnDynamic(dyn, arena, materials, 0); return dyn.handles[slot]; },
    flush: () => { flushRemovals(dyn, arena, att); },
  };
}
function setTransform(dyn: DynamicSet, h: number, v: number[]): void {
  const slot = liveSlot(dyn, h), o = slot * 8;
  for (let k = 0; k < 8; k++) dyn.transforms[o + k] = v[k];
  markDirty(dyn, slot);
}
/** End of a frame as far as the attachments see it: the renderer clears the dirty marks. */
function endFrame(dyn: DynamicSet): void {
  for (let k = 0; k < dyn.dirtyCount; k++) dyn.dirty[dyn.dirtyList[k]] = 0;
  dyn.dirtyCount = 0; dyn.rangeFirst = 0; dyn.rangeEnd = 0;
}
function randomOffset(r: () => number, unitScale: boolean): number[] {
  const q = unitQuat(r);
  return [(r() - 0.5) * 2, (r() - 0.5) * 2, (r() - 0.5) * 2, unitScale ? 1 : 0.5 + r(), q[0], q[1], q[2], q[3]];
}

test('named offsets replace the whole local pose and a rejected reattach preserves the original parent', () => {
  const { dyn, att, spawn } = setup();
  const parent = spawn(), child = spawn();
  attach(att, dyn, child, parent, { offset: { position: [1, 2, 3], euler: [0, Math.PI / 2, 0], scale: [2, 2, 2] } });
  resolveAttachments(att, dyn);
  const slot = liveSlot(dyn, child);
  const expected = trs(1, 2, 3, 0, Math.SQRT1_2, 0, Math.SQRT1_2, 2);
  assert.ok(error(dyn, slot, expected).basis < 1e-6);
  assert.equal(error(dyn, slot, expected).pos, 0);
  assert.throws(() => setOffset(att, dyn, child, { scale: [2, 1, 1] }), /stretch/);
  assert.throws(() => attach(att, dyn, child, spawn(), { offset: { euler: [0, 0, 0], quaternion: [0, 0, 0, 1] } }), /either/);
  let deep = spawn();
  for (let i = 0; i < MAX_ATTACH_DEPTH; i++) {
    const next = spawn();
    attach(att, dyn, next, deep, undefined);
    deep = next;
  }
  assert.throws(() => attach(att, dyn, child, deep, {}), /levels/);
  assert.equal(parentOf(att, dyn, child), parent);
  resolveAttachments(att, dyn);
  assert.ok(error(dyn, slot, expected).basis < 1e-6);
  assert.ok(setOffset(att, dyn, child, { position: [0, 4, 0] }));
  resolveAttachments(att, dyn);
  assert.deepEqual(Array.from(dyn.transforms.subarray(slot * 8, slot * 8 + 8)), [0, 4, 0, 1, 0, 0, 0, 1]);
  assert.ok(attach(att, dyn, child, parent, { keepWorld: true, offset: { scale: NaN } }));
});

test('a chain to the maximum depth follows a moving root and changing offsets exactly (unit and non-unit scale)', () => {
  for (const unitScale of [true, false]) {
    const { dyn, att, spawn } = setup();
    const r = rng(unitScale ? 7 : 11);
    const root = spawn();
    const chain = [root];
    const offsets: number[][] = [];
    for (let d = 0; d < MAX_ATTACH_DEPTH; d++) {
      const child = spawn();
      offsets.push(randomOffset(r, unitScale));
      assert.ok(attach(att, dyn, child, chain[chain.length - 1], { offset: offsets[d] }));
      chain.push(child);
    }
    assert.throws(() => attach(att, dyn, spawn(), chain[chain.length - 1], undefined), /levels/);
    let worst = 0, worstBasis = 0;
    for (let frame = 0; frame < 30; frame++) {
      const q = unitQuat(r);
      setTransform(dyn, root, [(r() - 0.5) * 20, r() * 5, (r() - 0.5) * 20, unitScale ? 1 : 0.5 + r(), q[0], q[1], q[2], q[3]]);
      if (frame % 3 === 1) {
        const d = Math.floor(r() * MAX_ATTACH_DEPTH);
        offsets[d] = randomOffset(r, unitScale);
        setOffset(att, dyn, chain[d + 1], offsets[d]);
      }
      resolveAttachments(att, dyn);
      let want = slotMatrix(dyn, liveSlot(dyn, root));
      for (let d = 0; d < MAX_ATTACH_DEPTH; d++) {
        want = mul(want, offsetMatrix(offsets[d]));
        const e = error(dyn, liveSlot(dyn, chain[d + 1]), want);
        worst = Math.max(worst, e.pos); worstBasis = Math.max(worstBasis, e.basis);
      }
      endFrame(dyn);
    }
    // Unit scale: the contract's bound. Non-unit scale up to 1.5⁸ grows positions to tens of metres; f32 storage sets the floor.
    if (unitScale) assert.ok(worst < 1e-5, `position error ${worst}`);
    else assert.ok(worst < 1e-4, `position error ${worst}`);
    assert.ok(worstBasis < 1e-5 * (unitScale ? 1 : 30), `rotation/scale error ${worstBasis}`);
  }
});

test('only a moved parent or a changed offset recomputes a row; an idle frame visits nothing', () => {
  const { dyn, att, spawn } = setup(256);
  const parents: number[] = [], children: number[] = [], loose: number[] = [];
  for (let i = 0; i < 20; i++) { parents.push(spawn()); children.push(spawn()); loose.push(spawn()); }
  for (let i = 0; i < 20; i++) attach(att, dyn, children[i], parents[i], { offset: [0, 1, 0, 1, 0, 0, 0, 1] });
  resolveAttachments(att, dyn);
  assert.equal(att.resolved, 20);
  endFrame(dyn);
  // Nothing moved.
  resolveAttachments(att, dyn);
  assert.equal(att.visited, 0);
  assert.equal(att.resolved, 0);
  // Only instances that parent nothing moved (one by one and as a bulk range below every parent).
  for (const h of loose) setTransform(dyn, h, [1, 2, 3, 1, 0, 0, 0, 1]);
  markDirtyRange(dyn, 0, 1);
  resolveAttachments(att, dyn);
  assert.equal(att.visited, 0, 'unrelated moves cost only the constant check');
  endFrame(dyn);
  // One parent moved: every row is looked at, one recomputed.
  setTransform(dyn, parents[5], [4, 0, 0, 1, 0, 0, 0, 1]);
  resolveAttachments(att, dyn);
  assert.equal(att.resolved, 1);
  assert.equal(dyn.transforms[liveSlot(dyn, children[5]) * 8 + 1], 1);
  endFrame(dyn);
  // A bulk range over parents.
  const first = liveSlot(dyn, parents[0]);
  markDirtyRange(dyn, first, 3);
  resolveAttachments(att, dyn);
  assert.ok(att.resolved >= 1);
  endFrame(dyn);
  // An offset change alone.
  setOffset(att, dyn, children[7], [0, 2, 0, 1, 0, 0, 0, 1]);
  resolveAttachments(att, dyn);
  assert.equal(att.resolved, 1);
  assert.equal(parentOf(att, dyn, children[7]), parents[7]);
});

test('a joint parent follows the animated instance: slot transform · model-space joint · offset', () => {
  const spec = humanoid40();
  const skel = createSkeleton(skeletonData(spec));
  const clip = createClip(skel, humanoidClip(spec, 'A', 2, 30, 0));
  const world = createAnimWorld({ timings: false });
  const anim = world.add(skel, { graph: compileGraph({ layers: [{ states: { a: 'A' } }] }, skel, [clip]) });
  const { dyn, att, spawn } = setup();
  const body = spawn(), held = spawn(), onHeld = spawn();
  const hand = skel.index.get('Hand.R')!;
  const offset = [0.05, -0.02, 0.1, 1, ...unitQuat(rng(3))];
  attach(att, dyn, held, body, { joint: { source: anim, index: hand }, offset });
  const second = [0, 0.2, 0, 0.5, 0, 0, 0, 1];
  attach(att, dyn, onHeld, held, { offset: second });
  assert.throws(() => attach(att, dyn, spawn(), body, { joint: { source: anim, index: skel.jointCount } }), /out of range/);
  const r = rng(5);
  let worst = 0;
  for (let frame = 0; frame < 40; frame++) {
    world.update(1 / 30);
    if (frame % 4 === 0) {
      const q = unitQuat(r);
      setTransform(dyn, body, [(r() - 0.5) * 10, 0, (r() - 0.5) * 10, 1, q[0], q[1], q[2], q[3]]);
    }
    resolveAttachments(att, dyn);
    assert.ok(att.resolved >= 2, `frame ${frame}: the pose changed, so both rows resolve`);
    const jointWorld = mul(slotMatrix(dyn, liveSlot(dyn, body)), fromRows(anim.model, hand * 12));
    const want = mul(jointWorld, offsetMatrix(offset));
    worst = Math.max(worst, error(dyn, liveSlot(dyn, held), want).pos, error(dyn, liveSlot(dyn, onHeld), mul(want, offsetMatrix(second))).pos);
    endFrame(dyn);
  }
  assert.ok(worst < 1e-5, `position error ${worst}`);
  // A world update that recomputes no pose leaves the rows alone (the world's version is the constant check).
  const before = anim.version;
  world.update(0);
  resolveAttachments(att, dyn);
  assert.equal(att.visited === 0, anim.version === before);
});

test('removing a parent removes or detaches each child by its policy, through chains and joint parents, leaving no rows behind', () => {
  const { dyn, att, spawn, flush } = setup(128);
  // a ─remove→ b ─remove→ c ; a ─detach→ d ─remove→ e
  const a = spawn(), b = spawn(), c = spawn(), d = spawn(), e = spawn();
  attach(att, dyn, b, a, { offset: [1, 0, 0, 1, 0, 0, 0, 1] });
  attach(att, dyn, c, b, { offset: [1, 0, 0, 1, 0, 0, 0, 1] });
  attach(att, dyn, d, a, { offset: [0, 1, 0, 1, 0, 0, 0, 1], onParentRemoved: 'detach' });
  attach(att, dyn, e, d, { offset: [0, 1, 0, 1, 0, 0, 0, 1] });
  setTransform(dyn, a, [5, 0, 0, 1, 0, 0, 0, 1]);
  resolveAttachments(att, dyn);
  endFrame(dyn);
  // The parent moves in the same frame it is removed: the detached child stays where that move put it.
  setTransform(dyn, a, [6, 0, 0, 1, 0, 0, 0, 1]);
  const dWant = mul(slotMatrix(dyn, liveSlot(dyn, a)), offsetMatrix([0, 1, 0, 1, 0, 0, 0, 1]));
  assert.ok(despawnDynamic(dyn, a));
  assert.ok(!despawnDynamic(dyn, a), 'a dead handle is a no-op');
  flush();
  assert.ok(liveSlot(dyn, b) < 0 && liveSlot(dyn, c) < 0, 'b and c went with a');
  assert.ok(liveSlot(dyn, d) >= 0 && liveSlot(dyn, e) >= 0, 'd stayed, and e with it');
  assert.ok(error(dyn, liveSlot(dyn, d), dWant).pos < 1e-6);
  assert.equal(parentOf(att, dyn, d), 0);
  assert.equal(parentOf(att, dyn, e), d);
  assert.equal(att.count, 1, 'only e → d is left');
  // e still follows d, now a root.
  setTransform(dyn, d, [0, 0, 9, 1, 0, 0, 0, 1]);
  resolveAttachments(att, dyn);
  assert.equal(dyn.transforms[liveSlot(dyn, e) * 8 + 2], 9);
  endFrame(dyn);
  // Removing the child removes its row; slots and rows are reused.
  despawnDynamic(dyn, e);
  flush();
  assert.equal(att.count, 0);
  // Joint parents follow the same policies (the parent is the skinned instance's handle).
  const skel = createSkeleton(skeletonData(humanoid40()));
  const world = createAnimWorld({ timings: false });
  const anim = world.add(skel);
  const body = spawn(), held = spawn(), dropped = spawn();
  attach(att, dyn, held, body, { joint: { source: anim, index: 3 } });
  attach(att, dyn, dropped, body, { joint: { source: anim, index: 5 }, onParentRemoved: 'detach' });
  resolveAttachments(att, dyn);
  const keep = Array.from(dyn.transforms.subarray(liveSlot(dyn, dropped) * 8, liveSlot(dyn, dropped) * 8 + 8));
  endFrame(dyn);
  despawnDynamic(dyn, body);
  flush();
  assert.ok(liveSlot(dyn, held) < 0);
  assert.ok(liveSlot(dyn, dropped) >= 0);
  const now = dyn.transforms.subarray(liveSlot(dyn, dropped) * 8, liveSlot(dyn, dropped) * 8 + 8);
  for (let k = 0; k < 8; k++) assert.ok(Math.abs(now[k] - keep[k]) < 1e-6);
  assert.equal(att.count, 0);
  for (let s = 0; s < att.slotCapacity; s++) assert.ok(att.rowOf[s] === -1 && att.firstChild[s] === -1, `slot ${s} has no rows`);
});

test('detach keeps the world transform (within 1e-6), also when the parent moved earlier in the frame', () => {
  const { dyn, att, spawn, flush } = setup();
  const r = rng(9);
  for (let trial = 0; trial < 50; trial++) {
    const p = spawn(), m = spawn(), c = spawn();
    attach(att, dyn, m, p, { offset: randomOffset(r, true) });
    attach(att, dyn, c, m, { offset: randomOffset(r, true) });
    resolveAttachments(att, dyn);
    endFrame(dyn);
    const q = unitQuat(r);
    setTransform(dyn, p, [(r() - 0.5) * 8, r() * 3, (r() - 0.5) * 8, 1, q[0], q[1], q[2], q[3]]);
    // Where c is after this frame's move, by the definition.
    const fm = att.offset.subarray(att.rowOf[liveSlot(dyn, m)] * 8, att.rowOf[liveSlot(dyn, m)] * 8 + 8);
    const fc = att.offset.subarray(att.rowOf[liveSlot(dyn, c)] * 8, att.rowOf[liveSlot(dyn, c)] * 8 + 8);
    const want = mul(mul(slotMatrix(dyn, liveSlot(dyn, p)), offsetMatrix(fm)), offsetMatrix(fc));
    assert.ok(detach(att, dyn, c));
    assert.ok(!detach(att, dyn, c), 'detaching twice is a no-op');
    resolveAttachments(att, dyn);
    assert.ok(error(dyn, liveSlot(dyn, c), want).pos < 1e-6, `trial ${trial}`);
    // keepWorld attach and detach again: still there.
    const before = slotMatrix(dyn, liveSlot(dyn, c));
    attach(att, dyn, c, p, { keepWorld: true });
    resolveAttachments(att, dyn);
    assert.ok(error(dyn, liveSlot(dyn, c), before).pos < 1e-5);
    detach(att, dyn, c);
    endFrame(dyn);
    for (const h of [p, m, c]) despawnDynamic(dyn, h);
    flush();
  }
  assert.throws(() => { const x = spawn(), y = spawn(); attach(att, dyn, y, x, undefined); attach(att, dyn, x, y, undefined); }, /cycle/);
});

test('10 000 attachments whose parents all move resolve in under 0.5 ms', (t) => {
  const N = 10000;
  const { dyn, att, spawn } = setup(2 * N + 8);
  const parents: number[] = [];
  const r = rng(13);
  for (let i = 0; i < N; i++) parents.push(spawn());
  for (let i = 0; i < N; i++) attach(att, dyn, spawn(), parents[i], { offset: randomOffset(r, true) });
  const first = liveSlot(dyn, parents[0]);
  const times: number[] = [];
  for (let run = 0; run < 200; run++) {
    // Every parent moved (the bulk path the scene's markMoved uses).
    for (let i = 0; i < N; i++) dyn.transforms[(first + i) * 8] = run * 0.01 + i;
    markDirtyRange(dyn, first, N);
    const t0 = performance.now();
    resolveAttachments(att, dyn);
    times.push(performance.now() - t0);
    assert.equal(att.resolved, N);
    endFrame(dyn);
  }
  times.sort((a, b) => a - b);
  const warm = times.slice(0, 150);
  t.diagnostic(`resolve of ${N} rows: min ${warm[0].toFixed(3)} ms, median ${times[100].toFixed(3)} ms, p90 ${times[180].toFixed(3)} ms`);
  // The contract's bound is for the reference machine (Apple M5): asserted with ZORZA_TIMING=1; elsewhere
  // (CI runners) only a bound ten times looser. That one still catches an accidental quadratic: a resolver
  // that looked at every row for every row would do 10^8 row visits here, over a second on any machine.
  const bound = process.env.ZORZA_TIMING === '1' ? 0.5 : 5;
  assert.ok(times[0] < bound, `fastest resolve ${times[0]} ms (bound ${bound} ms)`);
});

test('keepWorld refreshes both chains before replacing an unresolved attachment', () => {
  const { dyn, att, spawn } = setup();
  const root = spawn(), parent = spawn(), other = spawn(), child = spawn();
  setTransform(dyn, root, [5, 0, 0, 2, 0, 0, 0, 1]);
  attach(att, dyn, parent, root, undefined);
  attach(att, dyn, child, other, { offset: { position: [3, 0, 0] } });
  setTransform(dyn, other, [7, 0, 0, 1, 0, 0, 0, 1]);
  attach(att, dyn, child, parent, { keepWorld: true });
  resolveAttachments(att, dyn);
  const i = liveSlot(dyn, child) * 8;
  assert.deepEqual([...dyn.transforms.subarray(i, i + 8)], [10, 0, 0, 1, 0, 0, 0, 1]);
});
