import assert from 'node:assert/strict';
import { Camera2D } from '../../src/2d/camera.ts';
import { createLabels2D, projectLabels2D } from '../../src/2d/labels.ts';
import { screenOffset } from '../../src/core/screen-offset.ts';
import { createEngine2D } from '../../src/2d/engine.ts';
import { FakeCanvas, createFakeGl } from '../gpu/fake-gl.ts';
import { checkExactHeap } from './exact-heap.ts';

const engine = await createEngine2D(new FakeCanvas(createFakeGl().gl, 528, 998).canvas, { backend: 'webgl2' });
const labels = createLabels2D(engine.createScene(), { container: { appendChild() {} } as unknown as HTMLElement });
const anchors = labels._table;
const handles = Array.from({ length: 500 }, (_, i) =>
  labels.add({ style: {}, remove() {} } as HTMLElement, { position: [i * 19 % 220, i * 17 % 400] }).position);
const positions: unknown[] = [...Array.from({ length: 64 }, (_, i) => i * 7.25 + 0.5), null];
positions.pop();
const world = positions as number[];


for (const pixelSnap of [true, false]) {
  const width = 391, height = 739, pixelsX = 528, pixelsY = 998;
  const camera = new Camera2D({ pixelSnap });
  camera.setScreenOrigin(-13.25, 16.125, 1.125, width, height, pixelsX, pixelsY);
  await checkExactHeap(`projectAnchors2D of 500 anchors, ${pixelSnap ? 'snapped' : 'smooth'}`, frames => {
    for (let frame = 0; frame < frames; frame++) {
      const o = screenOffset(camera, width, height, pixelsX, pixelsY);
      projectLabels2D(anchors, camera.zoom, o[0], o[1], width, height);
    }
  }, 50_000, 0.5);
  assert.ok(anchors.visible.includes(1));
}
await checkExactHeap('setAnchorPosition', frames => {
  for (let n = 0; n < frames; n++) handles[n % 500].set(world[n & 63], world[(n + 3) & 63], 0);
});
engine.destroy();
