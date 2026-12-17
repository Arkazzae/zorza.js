import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { SHAPE_FLOATS, ShapeBatch } from '../../src/2d/shapes.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';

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

test('packed debug and flow rebuilds and styled pushes allocate nothing once settled', async () => {
  // test/allocations/packed-shapes.ts samples every allocation of 1,000 frames of each under each inlining flag set:
  // 2,000 debug segments, a field of 111,888 arrows, and styled segments with an arrow pushed by itself.
  const outputs = await checkAllocationProbe(new URL('../allocations/packed-shapes.ts', import.meta.url));
  for (const output of outputs) {
    for (const name of ['shape flow rebuild', 'shape debug rebuild', 'styled shape pushes']) {
      assert.match(output, new RegExp(`"name":"${name}","sampledBytes":0,`));
    }
  }
});
