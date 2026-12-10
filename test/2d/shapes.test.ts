import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { SHAPE_FLOATS, ShapeBatch } from '../../src/2d/shapes.ts';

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
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  for (let frame = 0; frame < 1_200; frame++) rebuild(frame);
  gc();
  gc();
  const frames = 600, before = process.memoryUsage().heapUsed;
  for (let frame = 0; frame < frames; frame++) rebuild(frame);
  const bytesPerFrame = (process.memoryUsage().heapUsed - before) / frames;
  t.diagnostic(`heap growth ${bytesPerFrame.toFixed(3)} bytes per frame before collection`);
  assert.equal(batch.count, count + 1);
  assert.equal(batch.dropped, 0);
  assert.ok(bytesPerFrame < 8, `steady-state heap grew ${bytesPerFrame.toFixed(3)} bytes per frame`);
});
