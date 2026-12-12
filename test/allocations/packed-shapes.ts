import assert from 'node:assert/strict';
import { ShapeBatch } from '../../src/2d/shapes.ts';
import { checkExactHeap } from './exact-heap.ts';

for (const flow of [false, true]) {
  const count = flow ? 444 * 252 : 2_000;
  const batch = new ShapeBatch({ capacity: count, crisp: true });
  const coords = new Float32Array(count * 4);
  const style = { width: 1 } as const;
  const columns = flow ? 444 : 60;
  const length = flow ? 1.8 : 11;
  await checkExactHeap(flow ? 'shape flow rebuild' : 'shape debug rebuild', frames => {
    for (let frame = 0; frame < frames; frame++) {
      for (let i = 0; i < count; i++) {
        const x = (i % columns) * (flow ? 1 : 14) + 1 + (frame & 1);
        const y = Math.floor(i / columns) * (flow ? 1 : 14) + 0.5;
        const offset = i * 4;
        coords[offset] = x; coords[offset + 1] = y;
        coords[offset + 2] = x + length; coords[offset + 3] = y;
      }
      batch.clear();
      if (flow) batch.pushArrows(coords, count, style, 0.45);
      else batch.pushSegments(coords, count);
      batch.uploaded();
    }
  }, 1_000, null);
  assert.equal(batch.count, count);
  assert.equal(batch.dropped, 0);
}
