import { createEngine2D } from '../../src/2d/index.ts';
import { QUAD_BYTES, type DrawScene } from '../../src/2d/scene.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

// Keep the caller's fractional arguments boxed even with inlining disabled.
function generic(values: number[]): number[] {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
}

const engine = await createEngine2D(new FakeCanvas(createFakeGl().gl, 128, 64).canvas, { backend: 'webgl2' });
const count = 8, tail = count - 1;
const scene = engine.createScene({ spriteCapacity: count, batchTextures: true }) as DrawScene;
const textures = [0, 1].map(() => engine.createTexture({ width: 4, height: 4 }));
const sprites = Array.from({ length: count }, (_, i) =>
  scene.addSprite({ texture: textures[i & 1], x: 8.25 + 8 * i, y: 8.5 }));
await scene.ready;
engine.render(scene, engine.createCamera({ x: 64, y: 32 }));
if (engine.stats.drawCalls !== 1 || scene.visible !== count) throw new Error('incomplete batch');

// Shift every sprite, move just the last one, reverse the shift, then restore the last sprite.
// The fake driver records calls in arrays, so stop at the upload boundary after the initial draw.
const xs = [8.5, 8.25].map(x => generic(sprites.map((_, i) => x + i * 8)));
const ys = generic([8.625, 8.5]), lastY = generic([8.625, 8.5, 8.375, 8.5]);
const features = scene.features!, last = tail * (QUAD_BYTES / 4);
let frame = 0;
await checkExactHeap('fractional WebGL batch shifts and single-sprite fallback', frames => {
  for (const end = frame + frames; frame < end; frame++) {
    const phase = frame & 3, direction = phase >> 1;
    for (let i = 0; i < count; i++) {
      sprites[i].x = xs[direction][i];
      sprites[i].y = i === tail ? lastY[phase] : ys[direction];
    }
    const upload = scene.prepareView();
    if (!features.reuseSlots) throw new Error('unexpected full gather');
    if (phase & 1) {
      if (!upload || scene.uploadCount !== count || features.shiftX || features.shiftY ||
        scene.upload[0] !== xs[direction][0] || scene.upload[last + 1] !== lastY[phase]) throw new Error('missing pose upload');
    } else if (upload || scene.uploadCount || features.shiftX !== (direction ? -0.25 : 0.25) ||
      features.shiftY !== (direction ? -0.125 : 0.125) || scene.upload[0] !== xs[1 - direction][0]) {
      throw new Error('incorrect resident shift');
    }
  }
}, 10_000, null);
engine.destroy();
