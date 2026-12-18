// Minimal Zorza.js 2D app (tools/size.ts): createEngine2D from `zorzajs/2d`, two textures, 48 sprites and a line.
import { createEngine2D } from '../../../src/2d/index.ts';
import { fail, state, wanted } from './common.ts';

async function main(): Promise<void> {
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine2D(canvas, { backend: wanted });
  state.backend = engine.backend;
  const fit = (): void => engine.resize(innerWidth, innerHeight, devicePixelRatio);
  fit();
  addEventListener('resize', fit);
  const scene = engine.createScene({ spriteCapacity: 64, lineCapacity: 2, clearColor: [0.05, 0.06, 0.08] });
  const camera = engine.createCamera({ x: 320, y: 180 });
  const tex = (r: number, g: number, b: number) => engine.createTexture({ width: 1, height: 1, data: new Uint8Array([r, g, b, 255]) });
  const a = tex(230, 150, 70), b = tex(70, 150, 230);
  for (let i = 0; i < 48; i++) scene.addSprite({ texture: i % 2 ? a : b, x: 40 + (i % 8) * 70, y: 40 + Math.floor(i / 8) * 50, width: 48, height: 36, layer: i % 3 });
  scene.addLine({ x0: 20, y0: 340, x1: 620, y1: 340, width: 4, color: [1, 1, 1, 1], layer: 3 });
  const tick = (): void => {
    try { engine.render(scene, camera); state.frames++; requestAnimationFrame(tick); } catch (e) { fail(e); }
  };
  requestAnimationFrame(tick);
}

main().catch(fail);
