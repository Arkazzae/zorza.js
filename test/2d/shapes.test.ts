import { strict as assert } from 'node:assert';
import { Session } from 'node:inspector/promises';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { SHAPE_FLOATS, ShapeBatch } from '../../src/2d/shapes.ts';
import { measureFrameAllocations } from '../support/frame-allocations.ts';

test('2D shape batches retain one fixed backing store across 600 rebuilt frames', () => {
  const batch = new ShapeBatch({ capacity: 5, layer: 7, blend: 'add', crisp: true });
  const records = batch.records;
  const style = { width: 'hairline', cap: 'round', color: [1, 0.5, 0, 0.75], emission: 2 } as const;
  for (let frame = 0; frame < 600; frame++) {
    batch.clear();
    assert.equal(batch.dropped, 0);
    assert.equal(batch.pushSegment(frame, 0, 2, 0, style), true);
    assert.equal(batch.pushArrow(4, 3, 10, 7, style, 2), true);
    assert.equal(batch.pushRing(4, 2, 3, style), true);
    assert.equal(batch.pushCircle(4, 2, 1, style), true);
    assert.equal(batch.pushRect(0, 0, 10, 8, style), true);
    assert.equal(batch.pushCircle(4, 2, 1, style), false);
    assert.equal(batch.count, 5);
    assert.equal(batch.dropped, 1);
    assert.equal(batch.records, records);
  }
  assert.equal(batch.layer, 7);
  assert.equal(batch.blend, 'add');
  assert.deepEqual([...records.slice(0, SHAPE_FLOATS)], [599, 0, 2, 0, 0, 10, 0, 2, 1, 0.5, 0, 0.75]);
  assert.equal(batch.dirty, true);
  batch.uploaded();
  assert.equal(batch.dirty, false);
  batch.clear();
  assert.equal(batch.dirty, true);
});

test('2D shape batches accept packed debug segments and count overflow', () => {
  const segments = new Float64Array([0, 2, 5, 6, 1, 3, 5, 7, 1, 4, 8, 8]);
  const batch = new ShapeBatch({ capacity: 2 });
  assert.equal(batch.pushSegments(segments, 3, { width: 5 }, true), 2);
  assert.deepEqual([...batch.records.slice(0, 5)], [0, -2, 5, -6, 5]);
  assert.deepEqual([...batch.records.slice(SHAPE_FLOATS, SHAPE_FLOATS + 5)], [1, -3, 5, -7, 5]);
  assert.deepEqual([...segments], [0, 2, 5, 6, 1, 3, 5, 7, 1, 4, 8, 8]);
  assert.equal(batch.dropped, 1);
  assert.equal(batch.pushSegments(segments, 2), 0);
  assert.equal(batch.dropped, 3);
  assert.throws(() => batch.pushSegments(segments, 4), /coordinate buffer/);
  batch.close();
  assert.throws(() => batch.clear(), /destroyed scene/);
});

test('2D shape validation preserves capacity for the next legal push', () => {
  const batch = new ShapeBatch({ capacity: 1 });
  assert.throws(() => batch.pushSegment(NaN, 0, 0, 0), /coordinates/);
  assert.throws(() => batch.pushCircle(1, 1, -1), /radius/);
  assert.throws(() => batch.pushCircle(1, 1, 1, { emission: -1 }), /emission/);
  assert.throws(() => batch.pushRect(0, 0, 0, 3), /positive/);
  assert.throws(() => batch.pushSegment(0, 0, 0, 0, { width: 0 }), /stroke width/);
  assert.throws(() => batch.pushArrow(0, 0, 0, 0, {}, -1), /head length/);
  assert.equal(batch.count, 0);
  assert.equal(batch.pushCircle(1, 1, 1), true);
});

test('shape pushes and packed debug lines stay below the heap probe resolution for 600 frames', t => {
  const count = 2_000;
  const batch = new ShapeBatch({ capacity: count + 1 });
  const packed = new Float32Array(count * 4);
  for (let i = 0; i < packed.length; i += 4) {
    packed[i] = i % 448;
    packed[i + 1] = Math.floor(i / 448);
    packed[i + 2] = packed[i] + 4;
    packed[i + 3] = packed[i + 1] + 3;
  }
  const style = { width: 1, cap: 'round', color: [0.2, 0.6, 0.9, 1] } as const;
  function rebuild(frame: number): void {
    batch.clear();
    batch.pushSegments(packed, count, style);
    batch.pushArrow(frame % 448, 10, 0, 0, style);
    batch.uploaded();
  }
  let frame = 0;
  for (; frame < 1_200; frame++) rebuild(frame);
  // Windows of 600 frames, measured by the shared helper until two in a row stay under 8 B a frame with no collection.
  // A window takes a tenth of a second or more, and an optimizing compile that a background thread finishes meanwhile
  // charges its code objects to the heap once, several kB, more than one window's margin; a real allocation grows the
  // heap in every window. (The window counts what collections inside it freed as well, and its heap reads cost a few
  // hundred bytes where process.memoryUsage's took 3.5 kB of the 4.8 kB.)
  const r = measureFrameAllocations(frames => { for (const end = frame + frames; frame < end; frame++) rebuild(frame); }, 8, { frames: 600, warmups: 0 });
  t.diagnostic(`heap growth ${r.perFrame.toFixed(3)} bytes per frame in window ${r.window} of ${r.windows}`);
  assert.equal(batch.count, count + 1);
  assert.equal(batch.dropped, 0);
  assert.ok(r.settled, `steady-state heap grew ${r.perFrame.toFixed(3)} bytes per frame in window ${r.window} of ${r.windows}`);
});

test('packed fractional arrows keep scalar records and capacity behavior', () => {
  const data = Float64Array.of(0.25, 2.5, 5.125, 6.25, 1, 3, 5, 7, 8, 8, 9, 9);
  const style = { width: 'hairline', color: [0.2, 0.6, 0.9, 1], emission: 0.3 } as const;
  const packed = new ShapeBatch({ capacity: 2, crisp: true });
  const scalar = new ShapeBatch({ capacity: 2, crisp: true });
  assert.equal(packed.pushArrows(data, 3, style, 0.45, true), 2);
  assert.equal(packed.dropped, 1);
  scalar.pushArrow(0.25, -2.5, 5.125, -6.25, style, 0.45);
  scalar.pushArrow(1, -3, 5, -7, style, 0.45);
  assert.deepEqual(packed.records, scalar.records);
  packed.clear();
  assert.throws(() => packed.pushArrows(data, 1, style, 0), /head length/);
  assert.throws(() => packed.pushArrows(data, 4), /coordinate buffer/);
  assert.equal(packed.count, 0);
  assert.throws(() => packed.pushArrows(packed.records.subarray(0, 8), 2), /overlap/);
  assert.throws(() => packed.pushArrows(Float32Array.of(0, 0, 1, 1, NaN, 0, 1, 1), 2), /coordinates/);
  assert.equal(packed.count, 1);
  assert.equal(packed.dirty, true);
  packed.close();
  assert.throws(() => packed.pushArrows(data, 1), /destroyed scene/);
});

test('full packed flow rebuilds avoid per-arrow allocations, including collected objects', async t => {
  const columns = 444, rows = 252, count = columns * rows;
  const batch = new ShapeBatch({ capacity: count, crisp: true });
  const records = batch.records, style = { width: 1 } as const;
  const coords = new Float32Array(count * 4);
  function rebuildFlow(frame: number): void {
    batch.clear();
    const start = 1 + (frame & 1);
    let i = 0;
    for (let y = 0; y < rows; y++) {
      for (let x = start; x < start + columns; x++) {
        coords[i++] = x; coords[i++] = y + 0.5;
        coords[i++] = x + 1.8; coords[i++] = y + 0.5;
      }
    }
    batch.pushArrows(coords, count, style, 0.45);
    batch.uploaded();
  }
  const retained = new Array<Uint8Array>(8);
  function allocationControl(): void {
    for (let i = 0; i < 4096; i++) retained[i % retained.length] = new Uint8Array(64);
  }
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  for (let frame = 0; frame < 1_000; frame++) rebuildFlow(frame);
  gc();
  const session = new Session();
  session.connect();
  try {
    await session.post('HeapProfiler.startSampling', {
      samplingInterval: 512, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
    });
    const frames = 600;
    for (let frame = 0; frame < frames; frame++) rebuildFlow(frame);
    allocationControl();
    gc();
    const { profile } = await session.post('HeapProfiler.stopSampling');
    const bytes = (node: typeof profile.head): number => node.selfSize + node.children.reduce((sum, child) => sum + bytes(child), 0);
    function attributed(node: typeof profile.head, name: string): number {
      if (node.callFrame.functionName === name) return bytes(node);
      return node.children.reduce((sum, child) => sum + attributed(child, name), 0);
    }
    const observed = attributed(profile.head, 'rebuildFlow'), control = attributed(profile.head, 'allocationControl');
    t.diagnostic(`flow: ${observed} sampled B over ${frames} frames, allocation control: ${control} B`);
    assert.ok(control > 128 * 1024, 'sampling must include objects collected before the profile ends');
    assert.ok(observed < count * frames / 1000, 'full flow must stay below 0.001 sampled bytes per arrow');
    assert.equal(batch.records, records);
    assert.equal(batch.count, count);
    assert.equal(batch.dropped, 0);
  } finally {
    session.disconnect();
  }
});
