// Run by line-picking.test.ts in a process of its own: picking the line sets of a scene allocates nothing while no
// set changes, as the cursor and the sets' world matrices move.

import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { createLinePicker, pickLineSets, type PickableLineSet } from '../../src/scene/line-picking.ts';
import { createPrimitiveHit } from '../../src/scene/primitive-picking.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const positions = new Float32Array(64 * 3);
for (let i = 0; i < 64; i++) positions.set([(i % 8) - 4, Math.floor(i / 8) - 4, -10], i * 3);
const sets: PickableLineSet[] = (['points', 'segments', 'strip'] as const).map((kind, k) => ({
  handle: k + 1, desc: { kind, positions, size: 3 }, world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  version: 0, pickable: true, visible: true,
}));
const lines = { sets };
const cam = createCamera({ near: 0.5 });
lookAt(cam, 0, 0, 2, 0, 0, -10);
updateCamera(cam, 800 / 600);
const view = { x: 0, y: 0, width: 800, height: 600 };
const picker = createLinePicker(), hit = createPrimitiveHit();
let hits = 0;
// Windows of 50 000 picks: one that allocated the limit's 4 B would show as 200 kB, and the settled windows read
// 0.003-0.013 B a pick, so a quarter of the default 200 000 picks measures as well in a quarter of the time.
checkFrameAllocations('pickLineSets', frames => {
  for (let k = 0; k < frames; k++) {
    sets[k % 3].world[12] = (k & 15) * 0.01;
    if (pickLineSets(picker, lines, cam, view, (k * 13) % 800, (k * 7) % 600, hit, 1)) hits++;
  }
}, 4, { frames: 50_000 });
if (hits === 0) throw new Error('the probe never hit anything');
