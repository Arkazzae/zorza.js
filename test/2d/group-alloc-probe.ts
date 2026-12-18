import type { DrawScene } from '../../src/2d/scene.ts';
import { createEngine2D } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const { gl } = createFakeGl();
const canvas = new FakeCanvas(gl, 640, 480).canvas;
const engine = await createEngine2D(canvas, { backend: 'webgl2' });
const texture = engine.createTexture({ width: 4, height: 4 });
const scene = engine.createScene({ spriteCapacity: 256 });
const group = scene.addGroup();
for (let i = 0; i < 256; i++) group.addSprite({ texture, x: i % 16 * 4.5, y: (i >> 4) * 4.5, rotation: i * 0.1 });
await checkExactHeap('a group of 256 rotating sprites', frames => {
  for (let n = 0; n < frames; n++) {
    group.x = n & 31; group.y = 12; group.rotation = (n + 5) & 7;
    (scene as DrawScene).flushObjects();
  }
}, 200, null);
engine.render(scene, engine.createCamera({ x: 32, y: 32 }));
if (engine.stats.visibleItems !== 256 || engine.stats.drawCalls !== 1) throw new Error('incomplete group');
engine.destroy();
