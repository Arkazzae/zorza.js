import { createEngine2D, createPointerEvents2D, type BackendPreference } from '../../src/2d/index.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const backend = (new URLSearchParams(location.search).get('backend') ?? 'webgpu') as BackendPreference;
const width = 320, height = 200;

async function main(): Promise<void> {
  const engine = await createEngine2D(canvas, {
    backend, renderTargets: true, text: true, picking: true, onError: message => { throw new Error(message); },
  });
  engine.resize(width, height);
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const textures = Array.from({ length: 17 }, (_, i) => engine.createTexture({
    width: 1, height: 1, data: Uint8Array.of(35 + i * 13, 210 - i * 9, 250 - i * 3, 170 + i * 5),
  }));
  const plain = engine.createScene(), batch = engine.createScene({ batchTextures: true, textCapacity: 2, picking: true });
  await Promise.all([plain.ready, batch.ready]);
  let last = 0;
  for (let i = 0; i < 17; i++) {
    const sprite = { texture: textures[i], x: 8 + i * 17, y: 8, width: 32, height: 64 };
    plain.addSprite(sprite);
    last = batch.addSprite(sprite);
    if (i !== 15 && i !== 16) continue;
    engine.render(plain, camera);
    const draws = engine.stats.drawCalls;
    const raw = await engine.capture(plain, camera, { width, height });
    engine.render(batch, camera);
    const mixed = await engine.capture(batch, camera, { width, height });
    check(`${i + 1} alternating textures match stock painter order and pixels`,
      draws === i + 1 && engine.stats.drawCalls === i - 14 && raw.every((byte, j) => byte === mixed[j]) &&
      mixed[4 * (width * 40 + 10) + 1] > 100, { draws, batched: engine.stats.drawCalls });
  }

  const font = engine.createFont({ family: 'sans-serif', weight: 700 });
  const label = batch.addText({ text: 'Zorza 16', size: 23, x: 10, y: 80, font });
  const before = await engine.capture(batch, camera, { width, height });
  batch.setText(label, 'Zorza 17');
  const after = await engine.capture(batch, camera, { width, height });
  engine.render(batch, camera);
  engine.render(batch, camera);
  check('a changed label reaches the atlas and an unchanged scene sends no data',
    after.some((byte, i) => i > 80 * width * 4 && byte !== before[i]) &&
    engine.stats.textureUploadBytes === 0 && engine.stats.instanceUploadBytes === 0,
    { visible: engine.stats.visibleItems, uploads: engine.stats.instanceUploadBytes });

  camera.setView(282, 20, 2);
  let hover = 0;
  const subscription = await createPointerEvents2D(canvas, engine, batch, camera, event => {
    if (event.type === 'move') hover = event.target;
  });
  const box = canvas.getBoundingClientRect();
  const move = (): void => {
    canvas.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 }));
  };
  move();
  const over = hover;
  batch.setHitMask(textures[16], new Uint8Array(4));
  move();
  check('camera-aware hit testing passes through a transparent mask', over === last && hover !== last && hover !== 0, { over, hover, last });
  subscription.destroy();
  camera.setView(width / 2, height / 2, 1);
  engine.render(batch, camera);
  await new Promise(resolve => requestAnimationFrame(resolve));
  await new Promise(resolve => requestAnimationFrame(resolve));
  const { lateCompiles, gpuErrors } = engine.stats;
  check('no late compiles or GPU errors', lateCompiles === 0 && gpuErrors === 0, { lateCompiles, gpuErrors });
  engine.destroy();
  const { targetBytes, textureBytes, bufferBytes } = engine.stats;
  check('all scene resources released', !targetBytes && !textureBytes && !bufferBytes, { targetBytes, textureBytes, bufferBytes });
  finishChecks();
  requestAnimationFrame(tick);
}

function tick(): void {
  harness.frame++;
  requestAnimationFrame(tick);
}

main().catch(error => { harness.error = String(error); });
