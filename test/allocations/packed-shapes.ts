// Run by shapes.test.ts in processes of its own, under each of the inlining flag sets: rebuilding a field of 111,888
// arrows, 2,000 packed debug segments, and styled segments with an arrow pushed by itself allocate nothing a frame
// once V8 has settled on them. (Their first frames cannot be sampled exactly: a compile lands in them.)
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
  let frame = 0;
  const rebuild = (frames: number): void => {
    for (const end = frame + frames; frame < end; frame++) {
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
  };
  const name = flow ? 'shape flow rebuild' : 'shape debug rebuild';
  // Observer windows of 3,000 flow frames: with less inlining, V8 still compiled the flow's loop in the frames sampled
  // after windows of 1,000.
  await checkExactHeap(name, rebuild, flow ? 3_000 : 1_000, null);
  assert.equal(batch.count, count);
  assert.equal(batch.dropped, 0);
}

// Styled debug lines with round caps and a colour, and one arrow pushed by itself, each frame.
{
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
  let frame = 0;
  const rebuild = (frames: number): void => {
    for (const end = frame + frames; frame < end; frame++) {
      batch.clear();
      batch.pushSegments(packed, count, style);
      batch.pushArrow(frame % 448, 10, 0, 0, style);
      batch.uploaded();
    }
  };
  await checkExactHeap('styled shape pushes', rebuild, 1_000, null);
  assert.equal(batch.count, count + 1);
  assert.equal(batch.dropped, 0);
}
