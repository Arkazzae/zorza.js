import { createEngine2D } from '../../src/2d/index.ts';
import { prepareProjection } from '../../src/2d/ordinary-axes.ts';
import type { DrawScene } from '../../src/2d/scene.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

const engine = await createEngine2D(new FakeCanvas(createFakeGl().gl, 1024, 1024).canvas, { backend: 'webgl2' });
const scene = engine.createScene({ spriteCapacity: 256 }) as DrawScene;
const root = scene.addGroup(), texture = engine.createTexture({ width: 4, height: 4 });
for (let i = 0; i < 16; i++) {
  const row = root.addGroup();
  row.y = (i - 8) * 6;
  for (let j = 0; j < 16; j++) row.addSprite({ texture, x: (j - 8) * 6 });
}
await scene.ready;
const angles: number[] = [{} as unknown as number];
angles.length = 0;
for (let i = 0; i < 256; i++) angles.push(i * Math.PI / 128);
const camera = engine.createCamera({ zoom: 1.25 });
const projection = new Float32Array(4), origin = new Float64Array([320, 320]);
await checkExactHeap('ordinary sprite axes', frames => {
  for (let i = 0; i < frames; i++) {
    root.x = i & 15;
    root.rotation = angles[i & 255];
    scene.view[4] = camera.zoom;
    prepareProjection(scene, projection, origin, 640, 640, 960, 960);
    if (!scene.axes?.root) throw new Error('ordinary axes disabled');
  }
}, 200, null);
engine.destroy();
