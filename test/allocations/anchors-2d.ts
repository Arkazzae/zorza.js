import assert from 'node:assert/strict';
import { Camera2D } from '../../src/2d/camera.ts';
import { addWorldAnchor, createAnchors, projectAnchors2D, setAnchorPosition } from '../../src/ui/anchors.ts';
import { checkExactHeap } from './exact-heap.ts';

const anchors = createAnchors(500), handles = new Int32Array(500);
const positions: unknown[] = [...Array.from({ length: 64 }, (_, i) => i * 7.25 + 0.5), null];
positions.pop();
const world = positions as number[];
for (let i = 0; i < 500; i++) handles[i] = addWorldAnchor(anchors, i * 19 % 220, i * 17 % 400, 0);

for (const pixelSnap of [true, false]) {
  const width = 391, height = 739, pixelsX = 528, pixelsY = 998;
  const camera = new Camera2D({ pixelSnap });
  camera.setScreenOrigin(-13.25, 16.125, 1.125, width, height, pixelsX, pixelsY);
  await checkExactHeap(`projectAnchors2D of 500 anchors, ${pixelSnap ? 'snapped' : 'smooth'}`, frames => {
    for (let frame = 0; frame < frames; frame++) projectAnchors2D(anchors, camera, width, height, pixelsX, pixelsY);
  }, 50_000, 0.5);
  assert.ok(anchors.visible > 0);
}
await checkExactHeap('setAnchorPosition', frames => {
  for (let n = 0; n < frames; n++) setAnchorPosition(anchors, handles[n % 500], world[n & 63], world[(n + 3) & 63], 0);
});
