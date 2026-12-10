import { createEngine2D, type Color2D } from '../../../src/2d/index.ts';
import type { Fixture, Inputs } from './setup.ts';

const tints: readonly Color2D[] = [[0.8, 0.2, 0.1, 0.6], [0.2, 0.7, 0.1, 0.4], [0.5, 0.4, 0.8, 0.5]];
const modes = ['alpha', 'add', 'multiply'] as const;

function srgb(linear: number): number {
  return Math.round(255 * (linear < 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055));
}

export async function blend({ canvas, backend, mode, width, height, scene: id }: Inputs): Promise<Fixture> {
  const count = id.endsWith('10000') ? 10_000 : 1000;
  const layered = id.startsWith('blend-mixed'), mixed = mode === 'mixed';
  const cells = layered ? Math.ceil(count / 3) : count;
  const columns = Math.ceil(Math.sqrt(cells * width / height));
  const size = Math.min(Math.floor((width - 16) / columns), Math.floor((height - 16) / Math.ceil(cells / columns)));
  const side = size - 2;
  const legacy = './v060/src/2d/index.js';
  const create = mode === 'alpha060' ? (await import(legacy) as { createEngine2D: typeof createEngine2D }).createEngine2D : createEngine2D;
  const engine = await create(canvas, { backend, onError: message => { throw new Error(message); } });
  engine.resize(width, height);
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: count, blendModes: mixed ? ['add', 'multiply'] : undefined });
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const texture = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
  const handles = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const layer = layered ? i % 3 : 0;
    handles[i] = scene.addSprite({ texture, width: side, height: side, layer, tint: tints[layer], blend: mixed ? modes[layer] : undefined });
  }
  return { backend: engine.backend, metrics() {
    return { items: count, drawCalls: engine.stats.drawCalls, lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors };
  }, verify(pixels, frame) {
    const x = 8 + (frame & 1), o = (8 * width + x) * 4;
    const expected = mixed ? [0.42, 0.28, 0.09] : layered ? [0.434, 0.376, 0.438] : [0.48, 0.12, 0.06];
    for (let c = 0; c < 3; c++) {
      if (Math.abs(pixels[o + c] - srgb(expected[c])) > 2) throw new Error(`blend probe channel ${c} differs for ${mode}`);
    }
  }, draw(frame) {
    const move = frame & 1;
    for (let i = 0; i < handles.length; i++) {
      const cell = layered ? Math.floor(i / 3) : i;
      scene.setSpritePose(handles[i], 8 + (cell % columns) * size + move, 8 + Math.floor(cell / columns) * size);
    }
    engine.render(scene, camera);
  } };
}
