// Slicing a scene edit's CPU work between frames (RFC 22 E1; src/render/edit-slice.ts): the slicer on a controlled
// clock, and an edit of many statics over many chunks on the fake WebGPU device, prepared in slices of a tiny budget
// (a task each chunk, frames drawn between them) and of a huge one (one slice), publishing the same chunks; the report
// counts the slices and the longest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene } from '../../src/engine.ts';
import type { MeshDesc, StaticInstanceDesc } from '../../src/scene-contract/content-types.ts';
import type { RenderScene } from '../../src/render/renderer.ts';
import { createEditSlicer, frameYield, IDLE_MS } from '../../src/render/edit-slice.ts';
import { poolBytes } from '../../src/render/arena-pages.ts';
import { encodeSteps, encodeVertices } from '../../src/render/vertex-layout.ts';
import { installFakeWebGpu } from './fakes.ts';

test('the slicer: a slice ends once it has run its budget, the task yields, and the next unit starts a new one', async () => {
  let t = 0, yields = 0;
  const s = createEditSlicer(2, () => t, async () => { yields++; });
  t = 1;
  assert.equal(s.next(), undefined, 'under the budget: keep going');
  t = 2.5;
  const due = s.next();
  assert.ok(due !== undefined, 'past it: a promise to await');
  await due;
  assert.equal(yields, 1);
  t = 3;
  assert.equal(s.next(), undefined, 'the new slice started at 2.5');
  t = 9;
  // One unit ran 6 ms alone: it is not cut, and the slice it ends is the longest.
  await s.next();
  s.end();
  assert.deepEqual([s.slices, s.longestMs], [3, 6.5]);
});

/** A yield with frames and time of the test's own: what is waited for is in `frames` and `timers`. */
function pacing(browserFrames = true, noLoop = false) {
  const at = { frames: [] as (() => void)[], animations: [] as (() => void)[], timers: new Set<() => void>(), tasks: 0, hidden: false };
  const abort = new AbortController();
  const next = frameYield((then) => { at.frames.push(then); }, abort.signal, noLoop, async () => { at.tasks++; }, (ms, then) => {
    assert.equal(ms, IDLE_MS);
    at.timers.add(then);
    return () => { at.timers.delete(then); };
  }, () => at.hidden, browserFrames ? (then) => { at.animations.push(then); } : null);
  /** Starts a yield, and says whether it has resolved after the microtasks it needs. */
  const start = async (): Promise<() => Promise<boolean>> => {
    let done = false;
    void next().then(() => { done = true; });
    const settled = async (): Promise<boolean> => { await new Promise((r) => setImmediate(r)); return done; };
    await settled();
    return settled;
  };
  const draw = (): void => { for (const then of at.frames.splice(0)) then(); };
  const idle = (): void => { for (const then of [...at.timers]) { at.timers.delete(then); then(); } };
  /** A frame of the browser's. */
  const animate = (): void => { for (const then of at.animations.splice(0)) then(); };
  /** The loop stops: IDLE_MS passes, then two frames of the browser's with none of the engine's. */
  const stall = (): void => { idle(); animate(); animate(); };
  return { at, abort, start, draw, idle, animate, stall };
}

test('the yield: while the engine draws, a slice waits for the next frame and starts a task after it', async () => {
  const { at, start, draw } = pacing();
  for (let k = 0; k < 3; k++) {
    const done = await start();
    assert.equal(await done(), false, 'no frame yet');
    const tasks: number = at.tasks;
    draw();
    assert.equal(await done(), true);
    assert.equal(at.tasks, tasks + 1);
    assert.equal(at.timers.size, 0, 'the wait for a stopped loop is called off');
  }
});

test('the yield: with no engine frame in the browser\'s frames the slices follow each other, until one is drawn again', async () => {
  const { at, start, draw, stall } = pacing();
  const first = await start();
  stall();
  assert.equal(await first(), true);
  assert.equal(at.timers.size, 0);
  for (let k = 0; k < 3; k++) assert.equal(await (await start())(), true, 'a task apart, nothing waited for');
  assert.equal(at.frames.length, 1, 'one frame is still asked for, not one a slice');
  draw();
  const again = await start();
  assert.equal(await again(), false, 'the loop runs again: wait');
  draw();
  assert.equal(await again(), true);
});

test('the yield: a late frame is not a stopped loop', async () => {
  const { at, start, draw, idle, animate } = pacing();
  // A busy GPU holds back the browser's frames with the game's: IDLE_MS passes, then both come together.
  for (let k = 0; k < 3; k++) {
    const done = await start();
    idle();
    assert.equal(await done(), false, 'time alone does not stop the loop');
    idle();
    animate();
    draw();
    assert.equal(await done(), true);
    animate();
    assert.equal(at.timers.size, 0);
  }
  const next = await start();
  assert.equal(await next(), false, 'and the next slice waits as before');
});

test('the yield: where the browser draws no frames, or there are none to ask for, the wait ends by itself', async () => {
  const quiet = pacing();
  const done = await quiet.start();
  for (let k = 0; k < 9; k++) quiet.idle();
  assert.equal(await done(), false);
  quiet.idle();
  assert.equal(await done(), true, 'a second without any');
  const worker = pacing(false);
  const first = await worker.start();
  worker.idle();
  assert.equal(await first(), true);
});

test('the yield: an abort ends the wait, and a hidden page waits for nothing', async () => {
  const { at, abort, start } = pacing();
  at.hidden = true;
  assert.equal(await (await start())(), true);
  at.hidden = false;
  const done = await start();
  assert.equal(await done(), false);
  abort.abort();
  assert.equal(await done(), true);
});

const quad = (name: string): MeshDesc =>
  buildMesh({ name, positions: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1] });
const MESHES = [quad('tile'), quad('slab')];
const MATERIALS = [{ name: 'a' }, { name: 'b', color: [0.5, 0.6, 0.7] }];
/** 600 statics over a 10 × 10 grid of 16 m chunks, two meshes and both materials: an edit that touches 100 chunks. */
const STATICS: StaticInstanceDesc[] = Array.from({ length: 600 }, (_, k) => ({
  mesh: k % 2, position: [(k % 10) * 16 + (k % 7), 0, (Math.floor(k / 10) % 10) * 16 + (k % 5)], ...(k % 3 === 0 ? { materials: [1] } : {}),
}));

/** By cell: each chunk's draws and triangles. */
function byCell(gpu: RenderScene): Map<string, string> {
  const w = gpu.world, out = new Map<string, string>();
  gpu.edits!.statics.chunks.cells.forEach((cell, c) => {
    if (w.chunkDraws[c] !== 0) out.set(cell, `${w.chunkDraws[c]}/${w.chunkTriangles[c]}`);
  });
  return out;
}

/** Adds STATICS to a scene of one static in one edit with `budgetMs`, drawing frames until it publishes. */
async function addAll(budgetMs: number): Promise<{ report: { slices: number; longestSliceMs: number }; frames: number; cells: Map<string, string> }> {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene: Scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }] }, { editable: true });
    const edit = scene.edit();
    edit.addStatics(STATICS);
    const done = edit.commit({ budgetMs });
    let frames = 0, published = false;
    void done.then(() => { published = true; });
    for (let t = 16; !published && frames < 2000; t += 16) {
      await new Promise((r) => setImmediate(r));
      engine.frame(scene, engine.createCamera(), t);
      frames++;
    }
    const report = await done;
    const cells = byCell(scene.internal);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
    return { report, frames, cells };
  } finally {
    fake.restore();
  }
}

/** 200 meshes of their own, each placed once (so merged), two to a chunk over the same 100 chunks, one of group 1 and one of 2. */
const OWN_MESHES = Array.from({ length: 200 }, (_, k) => quad(`own${k}`));
const ownStatics = (first: number): StaticInstanceDesc[] => OWN_MESHES.map((_, k) => ({
  mesh: first + k, position: [(k % 10) * 16 + (k < 100 ? 1 : 4), 0, (Math.floor(k / 10) % 10) * 16 + 1], group: k < 100 ? 1 : 2,
}));

type Write = { buffer: object; offset: number; bytes: number; gap: number };
type Live = { buffer: object; start: number; end: number };

/**
 * The byte ranges the scene's chunks draw from the arena's pages (the merged meshes an edit wrote for them) and those
 * of the meshes edits placed, with the buffer each is in.
 */
function liveRanges(gpu: RenderScene): Live[] {
  const edits = gpu.edits!, out: Live[] = [];
  const page = (vertex: boolean, slot: number): object =>
    (slot < 2 ? (vertex ? gpu.arena.vertexBuffers : gpu.arena.indexBuffers)[slot] : (vertex ? edits.vertexPages : edits.indexPages)[slot]) as object;
  const add = (vertex: boolean, slot: number, r: { offset: number; size: number }): void => { out.push({ buffer: page(vertex, slot), start: r.offset, end: r.offset + r.size }); };
  for (const merged of edits.statics.chunkMerged) {
    for (const m of merged ?? []) { add(true, m.vertex.page * 2 + m.layout, m.vertex); add(false, m.index.page * 2 + m.format, m.index); }
  }
  edits.meshRanges.forEach((r, content) => {
    if (r === undefined) return;
    const a = edits.meshArena[content], row = gpu.arena.firstGeometry[a];
    add(true, gpu.arena.geometry.vertexSlot[row], r.vertex); add(false, gpu.arena.geometry.indexSlot[row], r.index);
  });
  return out;
}

/** Records every queue.writeBuffer of the fake device into `writes`: buffer, offset, bytes and the gap between frames it fell in. */
function trackWrites(fake: ReturnType<typeof installFakeWebGpu>, writes: Write[], gap: () => number): void {
  const queue = fake.device()!.queue as unknown as { writeBuffer(...a: unknown[]): void };
  const write = queue.writeBuffer.bind(queue);
  queue.writeBuffer = (buffer, offset, data, _dataOffset, size) => {
    const d = data as ArrayBufferView | ArrayBuffer;
    const bytes = size !== undefined ? (size as number) * (ArrayBuffer.isView(d) ? (d as Uint8Array).BYTES_PER_ELEMENT : 1) : d.byteLength;
    writes.push({ buffer: buffer as object, offset: offset as number, bytes, gap: gap() });
    write(buffer, offset, data, _dataOffset, size);
  };
}

/** Bytes in use in the scene's vertex and index pools. */
const used = (gpu: RenderScene): number => [...gpu.edits!.vertexPools, ...gpu.edits!.indexPools].reduce((n, p) => n + poolBytes(p).used, 0);

test('webgpu: a second sliced edit writes no byte a live chunk still draws, and frees the chunks\' old ranges when it publishes', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene: Scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }] }, { editable: true });
    const gpu = scene.internal, camera = engine.createCamera();
    let t = 0, gaps = 0;
    /** Commits an edit and draws a frame a task until it settles; `abortAfter` frames in, it is aborted. */
    const run = async (stage: (e: ReturnType<Scene['edit']>) => void, budgetMs: number, abortAfter = Infinity) => {
      const edit = scene.edit();
      stage(edit);
      const done = edit.commit({ budgetMs });
      let settled = false, frames = 0;
      done.then(() => { settled = true; }, () => { settled = true; });
      for (; !settled && frames < 4000; frames++) {
        if (frames === abortAfter) edit.abort();
        await new Promise((r) => setImmediate(r));
        engine.frame(scene, camera, t += 16);
        gaps++;
      }
      return { done, frames };
    };
    // Edit 1: 200 statics of their own meshes, merged two to a chunk into the pages.
    const first = MESHES.length;
    await (await run((e) => { e.addMeshes(OWN_MESHES); e.addStatics(ownStatics(first)); }, 1e6)).done;
    const live = liveRanges(gpu);
    assert.ok(gpu.edits!.statics.chunkMerged.filter((m) => (m?.length ?? 0) > 0).length >= 100, 'every chunk draws a merged mesh from the pages');
    const pools = JSON.stringify([gpu.edits!.vertexPools, gpu.edits!.indexPools]);
    const writes: Write[] = [];
    trackWrites(fake, writes, () => gaps);
    const hits = (): Write[] => writes.filter((w) => live.some((l) => l.buffer === w.buffer && w.offset < l.end && w.offset + w.bytes > l.start));
    // Edit 2, abandoned: it removes group 2 in slices of a tiny budget, and is aborted while frames draw among them.
    const aborted = await run((e) => e.removeStatics(2), 1e-3, 10);
    await assert.rejects(aborted.done);
    assert.ok(writes.length > 0, 'the prepare wrote merged meshes before it was discarded');
    assert.deepEqual(hits(), [], 'into ranges no live chunk draws');
    assert.equal(JSON.stringify([gpu.edits!.vertexPools, gpu.edits!.indexPools]), pools, 'the scene\'s pools as they were: the chunks\' ranges still taken');
    // Edit 2 again: every chunk planned and recorded again with the static left, frames drawn among its slices.
    writes.length = 0;
    const again = await run((e) => e.removeStatics(2), 1e-3);
    const report = await again.done;
    assert.ok(report.slices > 50 && again.frames > 50, `${report.slices} slices, ${again.frames} frames`);
    assert.ok(writes.length > 0);
    assert.deepEqual(hits(), [], 'no byte a live chunk draws was written before the edit published');
    // The aborted prepare went on until it settled, and the next waited for it: one chunk's bytes between two frames,
    // never two prepares' (which would write into the same free ranges, one of them for a chunk about to publish).
    const pageWrites = new Map<number, number>();
    for (const w of writes) if (/^(vertices|indices)\.page/.test((w.buffer as { label: string }).label)) pageWrites.set(w.gap, (pageWrites.get(w.gap) ?? 0) + 1);
    assert.ok(Math.max(...pageWrites.values()) <= 2, `page writes between two frames: ${[...pageWrites.values()].join()}`);
    // At the publish point the old merged meshes were freed: what the pools hold in use is what draws now, besides page 0.
    const page0 = [...gpu.edits!.vertexPools, ...gpu.edits!.indexPools].reduce((n, p) => n + (p.pages[0]?.size ?? 0), 0);
    assert.equal(used(gpu), page0 + liveRanges(gpu).reduce((n, l) => n + l.end - l.start, 0));
    engine.frame(scene, camera, t += 16);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});

test('webgpu: an edit of statics over 100 chunks prepares in slices of its budget, frames drawn between them, and publishes the same chunks', async () => {
  const whole = await addAll(1e6), sliced = await addAll(1e-3);
  assert.equal(whole.report.slices, 1, 'a huge budget: one slice');
  // A tiny budget: a slice a chunk at most (every chunk is a unit past it), so about as many slices as chunks touched.
  assert.ok(sliced.report.slices > 50, `slices: ${sliced.report.slices}`);
  assert.ok(sliced.frames > whole.frames, `frames drawn while it prepared: ${sliced.frames} against ${whole.frames}`);
  assert.ok(sliced.report.slices <= sliced.frames + 1, `no more than a slice a frame: ${sliced.report.slices} slices, ${sliced.frames} frames`);
  assert.deepEqual(sliced.cells, whole.cells, 'the same chunks, draws and triangles');
  assert.ok(sliced.cells.size >= 100, `chunks drawing: ${sliced.cells.size}`);
});

test('webgpu: the merge of one chunk is cut between its statics, and no frame draws part of it', async () => {
  const run = async (budgetMs: number) => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier: 'high' });
      const scene: Scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }] }, { editable: true });
      const camera = engine.createCamera(), before = [...byCell(scene.internal)];
      const edit = scene.edit();
      const first = edit.addMeshes(OWN_MESHES.slice(0, 40));
      edit.addStatics(Array.from({ length: 40 }, (_, k) => ({ mesh: first + k, position: [1 + k * 0.2, 0, 1] })));
      let published = false;
      const done = edit.commit({ budgetMs });
      void done.then(() => { published = true; });
      const seen = new Set<string>();
      for (let t = 16; !published && t < 16000; t += 16) {
        await new Promise((r) => setImmediate(r));
        engine.frame(scene, camera, t);
        seen.add(JSON.stringify([...byCell(scene.internal)]));
      }
      const report = await done, cells = [...byCell(scene.internal)];
      // Every frame drew the chunk as it was or as the edit leaves it, never a part of the merge.
      for (const s of seen) assert.ok(s === JSON.stringify(before) || s === JSON.stringify(cells), s);
      assert.equal(engine.stats.lateCompiles, 0);
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
      return { report, cells };
    } finally {
      fake.restore();
    }
  };
  const whole = await run(1e6), sliced = await run(1e-3);
  assert.equal(whole.report.slices, 1);
  // Two steps a static at least: its turn in the grouping and in the merged mesh.
  assert.ok(sliced.report.slices > 80, `slices: ${sliced.report.slices}`);
  assert.deepEqual(sliced.cells, whole.cells);
});

test('the stepped vertex encoding gives the bytes and boxes of the one-pass one', () => {
  const n = 5000, f = (per: number) => Float32Array.from({ length: n * per }, (_, i) => Math.sin(i * 12.9898) * 3);
  const streams = { count: n, positions: f(3), normals: f(3), tangents: f(4), uv0: f(2), uv1: f(2) };
  const steps = encodeSteps('static', streams);
  let count = 0, step = steps.next();
  for (; !step.done; step = steps.next()) count++;
  assert.ok(count >= 3, `steps: ${count}`);
  assert.deepEqual(step.value, encodeVertices('static', streams));
});

test('webgpu: the report times the prepare from the end of its loading, so a slow texture upload is no slice', async () => {
  const fake = installFakeWebGpu();
  // The clock the slicer reads: each texture level the prepare writes reads as a second of decode and upload.
  const real = performance.now.bind(performance);
  let skew = 0;
  performance.now = (): number => real() + skew;
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const scene: Scene = await engine.createScene({ meshes: MESHES, materials: MATERIALS, statics: [{ mesh: 0 }] }, { editable: true });
    const queue = fake.device()!.queue as unknown as { writeTexture(...a: unknown[]): void };
    const write = queue.writeTexture.bind(queue);
    queue.writeTexture = (...a: unknown[]): void => { skew += 1000; write(...a); };
    const edit = scene.edit();
    const texture = edit.addTextures([{ name: 'slow', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64).fill(90) } }]);
    const material = edit.addMaterials([{ name: 'textured', colorTexture: texture }]);
    edit.addStatics(STATICS.slice(0, 60).map((s) => ({ ...s, materials: [material] })));
    const done = edit.commit({ budgetMs: 4 });
    let published = false;
    void done.then(() => { published = true; });
    for (let t = 16, frames = 0; !published && frames < 2000; t += 16, frames++) {
      await new Promise((r) => setImmediate(r));
      engine.frame(scene, engine.createCamera(), t);
    }
    const report = await done;
    assert.ok(skew >= 1000, 'the edit uploaded its texture');
    assert.ok(report.longestSliceMs < 1000, `the longest slice ${report.longestSliceMs} ms holds none of the ${skew} ms loading`);
    assert.equal(engine.stats.lateCompiles, 0);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    delete (performance as { now?: unknown }).now;
    fake.restore();
  }
});

test('with no loop at the start a slice waits for no frame, and once one comes the next waits again', async () => {
  const { at, start, draw } = pacing(true, true);
  for (let k = 0; k < 2; k++) assert.equal(await (await start())(), true, 'resolved by its task alone');
  assert.equal(at.timers.size, 0, 'no wait was armed');
  draw();
  const done = await start();
  assert.equal(await done(), false, 'paced again');
  draw();
  assert.equal(await done(), true);
});
