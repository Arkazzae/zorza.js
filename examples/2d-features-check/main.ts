import { createEngine2D, createPointerEvents2D, loadSpriteTools2D, type BackendPreference, type Sprite2D } from '../../src/2d/index.ts';
import type { DrawScene, Scene2D } from '../../src/2d/scene.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const backend = (new URLSearchParams(location.search).get('backend') ?? 'webgpu') as BackendPreference;
const width = 320, height = 200;

// Sprite-tool groups still hand out slots, not objects, so pick answers null over their members. These read what the
// page can still observe: how many visible sprites the pick index finds under a point (hit masks and clips included),
// and whether a slot's drawn quad covers it. One hit that the slot covers is the hit pick would have named.
function hits(scene: Scene2D, x: number, y: number): number {
  return scene.pickAll(x, y, Array<Sprite2D | null>(8).fill(null));
}

function covers(scene: Scene2D, slot: number, x: number, y: number): boolean {
  const s = scene as DrawScene;
  s.flushObjects();
  const q = s.records, o = slot * 14;
  const px = x - q[o], py = y - q[o + 1], det = q[o + 2] * q[o + 5] - q[o + 3] * q[o + 4];
  if (det === 0) return false;
  const u = (px * q[o + 5] - py * q[o + 4]) / det, v = (q[o + 2] * py - q[o + 3] * px) / det;
  return u >= 0 && u < 1 && v >= 0 && v < 1;
}

function picked(scene: Scene2D, slot: number, x: number, y: number): boolean {
  return hits(scene, x, y) === 1 && covers(scene, slot, x, y);
}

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
  let last: Sprite2D | null = null;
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
  label.text = 'Zorza 17';
  engine.render(batch, camera);
  check('one changed digit uploads one quad and its texture slot', engine.stats.instanceUploadBytes === 60,
    { bytes: engine.stats.instanceUploadBytes });
  const after = await engine.capture(batch, camera, { width, height });
  engine.render(batch, camera);
  engine.render(batch, camera);
  check('a changed label reaches the atlas and an unchanged scene sends no data',
    after.some((byte, i) => i > 80 * width * 4 && byte !== before[i]) &&
    engine.stats.textureUploadBytes === 0 && engine.stats.instanceUploadBytes === 0,
    { visible: engine.stats.visibleItems, uploads: engine.stats.instanceUploadBytes });

  camera.setView(282, 20, 2);
  let hover = null as Sprite2D | null;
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
  check('camera-aware hit testing passes through a transparent mask', over === last && hover !== last && hover !== null,
    { over: over?.slot ?? -1, hover: hover?.slot ?? -1, last: last?.slot ?? -1 });
  subscription.destroy();
  camera.setView(width / 2, height / 2, 1);
  const tools = await loadSpriteTools2D();
  const data = new Uint8Array(3 * 3 * 4);
  for (let i = 0; i < 9; i++) {
    data[i * 4 + (i === 4 ? 1 : i % 2 ? 2 : 0)] = 255;
    data[i * 4 + 3] = 255;
  }
  const texture = engine.createTexture({ width: 3, height: 3, data });
  const panel = tools.nineSlice(batch, { texture, x: 8, y: 120, width: 15, height: 10,
    left: 1, right: 1, top: 1, bottom: 1, scale: 6 });
  const tiles = tools.tile(batch, { texture, x: 120, y: 120, width: 14, height: 9, scale: 6 });
  tiles.setClip({ x: 3, y: 0, width: 10, height: 8 });
  const mask = tools.createMask(engine, { width: 2, height: 1, data: Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255),
    coverage: Uint8Array.of(255, 0), picking: batch });
  const group = tools.createGroup(batch);
  const icon = group.addSprite({ texture: mask.texture, width: 40, height: 20 });
  group.setTransform(232, 120, 0, 2);
  const snap = await engine.capture(batch, camera, { width, height });
  const pixel = (x: number, y: number, channel = 0) => snap[4 * (y * width + x) + channel];
  check('nine-slice corners and centre, cropped repeated regions and group hits agree',
    pixel(9, 121) === 255 && pixel(17, 131, 1) === 255 && pixel(90, 121, 2) === 255 &&
    pixel(121, 121) === 0 && pixel(139, 121) === 255 && pixel(157, 121) === 255 &&
    picked(batch, panel.handles[0], 9, 121) && hits(batch, 121, 121) === 0,
    { panel: panel.handles.length, tiles: tiles.handles.length });
  check('coverage controls both colour and pointer hits under a group transform',
    pixel(238, 132) === 255 && pixel(290, 132, 1) === 0 && picked(batch, icon, 238, 132) && hits(batch, 290, 132) === 0, {});
  mask.update(Uint8Array.of(0, 255));
  const next = await engine.capture(batch, camera, { width, height });
  check('the changed mask reaches the same sprite and hit index',
    next[4 * (132 * width + 238)] === 0 && next[4 * (132 * width + 290) + 1] === 255 &&
    hits(batch, 238, 132) === 0 && picked(batch, icon, 290, 132), {});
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
