import { createEngine2D, nineSlice, tile, createMask2D, type BackendPreference, type Sprite2D } from '../../src/2d/index.ts';
import type { Camera2D, Engine2D } from '../../src/2d/index.ts';
import type { Scene2D } from '../../src/2d/scene.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const backend = (new URLSearchParams(location.search).get('backend') ?? 'webgpu') as BackendPreference;
const width = 320, height = 200;

function hits(scene: Scene2D, x: number, y: number): number {
  return scene.pickAll(x, y, Array<Sprite2D | null>(8).fill(null));
}

function picked(scene: Scene2D, slot: Sprite2D, x: number, y: number): boolean {
  return hits(scene, x, y) === 1 && scene.pick(x, y) === slot;
}

// Exercise all texture bindings, including a rotated firstUnit on GL and a partially filled final batch.
// Adjacent quads overlap so that a reordering of the translucent edges changes the reference pixels.
async function checkSlots(engine: Engine2D, camera: Camera2D, slots: number): Promise<void> {
  const textures = Array.from({ length: 33 }, (_, i) => {
    const data = new Uint8Array(16);
    for (let k = 0; k < 4; k++) data.set([20 + i * 7, 230 - i * 6, 50 + k * 50, 80 + i * 4 + k * 10], 4 * k);
    return engine.createTexture({ width: 2, height: 2, data });
  });
  const count = 270;
  for (const n of [16, 17, 32, 33]) {
    const plain = engine.createScene({ spriteCapacity: count });
    const batch = engine.createScene({ spriteCapacity: count, batchTextures: true });
    const stock: Sprite2D[] = [], batched: Sprite2D[] = [];
    for (let i = 0; i < count; i++) {
      const sprite = { texture: textures[i % n], x: 4 + i % 30 * 10, y: 6 + Math.floor(i / 30) * 18, width: 12, height: 12 };
      stock.push(plain.addSprite(sprite));
      batched.push(batch.addSprite(sprite));
    }
    await Promise.all([plain.ready, batch.ready]);
    // capture draws to a separate attachment and leaves the last canvas counters intact.
    engine.render(plain, camera);
    const stockDraws = engine.stats.drawCalls;
    const reference = await engine.capture(plain, camera, { width, height });
    engine.render(batch, camera);
    const { visibleItems, drawCalls } = engine.stats;
    const actual = await engine.capture(batch, camera, { width, height });
    const at = reference.findIndex((v, i) => v !== actual[i]);
    check(`${count} sprites cycling ${n} textures match stock RGBA and batch count`,
      at === -1 && reference[4 * (width * 8 + 6) + 1] > 100 && stockDraws === count &&
      visibleItems === count && drawCalls === (n <= slots ? 1 : Math.ceil(count / slots)),
      { at, visibleItems, slots, stockDraws, drawCalls });
    // Both positions must match across translucent edges, including calls to capture before the canvas.
    // A non-uniform change after the shift also exercises the text scene's shadow of the uploaded quads.
    for (const step of [1, 0, -1, 2]) {
      for (let i = 0; i < count; i++) {
        const x = 4 + i % 30 * 10 + step, y = 6 + Math.floor(i / 30) * 18 - step;
        stock[i].x = batched[i].x = x;
        stock[i].y = batched[i].y = y;
      }
      if (step === 2) stock[count - 1].rotation = batched[count - 1].rotation = 0.125;
      const expected = await engine.capture(plain, camera, { width, height });
      if (step === -1) await engine.capture(batch, camera, { width, height });
      engine.render(batch, camera);
      const bytes = engine.stats.instanceUploadBytes;
      const moved = await engine.capture(batch, camera, { width, height });
      const mismatch = expected.findIndex((v, i) => v !== moved[i]);
      // WebGPU sends the poses on each move unless capture already submitted them.
      // GL shifts the resident stream until the last quad rotates.
      const upload = engine.backend === 'webgpu' ? step !== -1 : step === 2;
      check(`${n} textures, shift ${step} restores RGBA and sends the expected range`,
        mismatch === -1 && (step === 0 || expected.some((v, i) => v !== reference[i])) &&
        engine.stats.drawCalls === drawCalls && bytes === (upload ? count * 56 : 0), { mismatch, bytes });
    }
    plain.destroy();
    batch.destroy();
  }
  for (const texture of textures) engine.destroyTexture(texture);
}

// Exercise the signed UV spans independently of the sampler count, including non-power-of-two atlases.
async function checkRegions(engine: Engine2D, camera: Camera2D, slots: number): Promise<void> {
  const count = 68;
  const plain = engine.createScene({ spriteCapacity: count });
  const batch = engine.createScene({ spriteCapacity: count, batchTextures: true });
  const textures = Array.from({ length: 17 }, (_, i) => {
    const w = 3 + i, h = 3 + i % 5, data = new Uint8Array(4 * w * h);
    for (let k = 0; k < w * h; k++) data.set([21 + 11 * i, 210 - k, k * 7, 96 + k], 4 * k);
    return engine.createTexture({ width: w, height: h, data });
  });
  for (let i = 0; i < count; i++) {
    const texture = textures[i % 17];
    const sprite = { texture, x: 8 + i % 17 * 18, y: 8 + Math.floor(i / 17) * 44,
      width: 16, height: 32, rotation: i % 3 === 1 ? 0.125 : 0,
      region: i % 3 ? { x: 1, y: 1, width: texture.width - 1, height: texture.height - 2 } : undefined,
      flipX: !!(i & 1), flipY: !!(i & 2) };
    plain.addSprite(sprite);
    batch.addSprite(sprite);
  }
  await Promise.all([plain.ready, batch.ready]);
  const reference = await engine.capture(plain, camera, { width, height });
  engine.render(batch, camera);
  const { visibleItems, drawCalls } = engine.stats;
  const actual = await engine.capture(batch, camera, { width, height });
  const at = reference.findIndex((v, i) => v !== actual[i]);
  check('17 mixed-size atlases with flipped regions match stock RGBA and batch count',
    at === -1 && reference[4 * (width * 9 + 9) + 1] > 100 && visibleItems === count &&
    drawCalls === (slots >= 17 ? 1 : Math.ceil(count / slots)), { at, visibleItems, slots, drawCalls });
  plain.destroy();
  batch.destroy();

  // The emissive shader inserts another flat varying. Exercise every WebGPU slot
  // and a one-texture tail as the group moves, with overlapping translucent edges.
  function row(batchTextures: boolean) {
    const scene = engine.createScene({ spriteCapacity: textures.length, batchTextures, emission: true });
    const group = scene.addGroup();
    group.x = 12;
    group.y = 20;
    textures.forEach((texture, i) => group.addSprite({
      texture, x: i * 16, width: 18, height: 24, emission: (i % 5) * 0.125, alpha: 0.75, tint: [0.5, 0.75, 1],
    }));
    return { scene, group };
  }
  const stock = row(false), mixed = row(true);
  await Promise.all([stock.scene.ready, mixed.scene.ready]);
  for (const turn of [0, 0.125]) {
    stock.group.rotation = mixed.group.rotation = turn;
    const expected = await engine.capture(stock.scene, camera, { width, height });
    engine.render(mixed.scene, camera);
    const { visibleItems, drawCalls } = engine.stats;
    const image = await engine.capture(mixed.scene, camera, { width, height });
    const at = expected.findIndex((v, i) => v !== image[i]);
    check('17 emissive textures match stock RGBA at group rotation ' + turn,
      at === -1 && expected[4 * (width * 24 + 16) + 1] > 50 && visibleItems === 17 &&
      drawCalls === Math.ceil(17 / slots), { at, visibleItems, drawCalls });
  }
  stock.scene.destroy();
  mixed.scene.destroy();
  for (const texture of textures) engine.destroyTexture(texture);
}

async function main(): Promise<void> {
  const engine = await createEngine2D(canvas, {
    backend, renderTargets: true, text: true, onError: message => { throw new Error(message); },
  });
  engine.resize(width, height);
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const textures = Array.from({ length: 17 }, (_, i) => engine.createTexture({
    width: 1, height: 1, data: Uint8Array.of(35 + i * 13, 210 - i * 9, 250 - i * 3, 170 + i * 5),
  }));
  const plain = engine.createScene(), batch = engine.createScene({ batchTextures: true, textCapacity: 2, picking: true });
  await Promise.all([plain.ready, batch.ready]);
  const gl = engine.backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  // As the renderer batches them: the largest power of two the fragment stage takes, 32 at most (a phone may take 13).
  const slots = gl ? 1 << Math.min(5, 31 - Math.clz32(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS))) : 16;
  await checkSlots(engine, camera, slots);
  await checkRegions(engine, camera, slots);
  const sprites: Sprite2D[] = [];
  let last: Sprite2D | null = null;
  for (let i = 0; i < 17; i++) {
    const sprite = { texture: textures[i], x: 8 + i * 17, y: 8, width: 32, height: 64 };
    plain.addSprite(sprite);
    last = batch.addSprite(sprite);
    sprites.push(last);
    if (i !== 15 && i !== 16) continue;
    engine.render(plain, camera);
    const draws = engine.stats.drawCalls;
    const raw = await engine.capture(plain, camera, { width, height });
    engine.render(batch, camera);
    const mixed = await engine.capture(batch, camera, { width, height });
    check(`${i + 1} alternating textures match stock painter order and pixels`,
      draws === i + 1 && engine.stats.drawCalls === Math.ceil((i + 1) / slots) && raw.every((byte, j) => byte === mixed[j]) &&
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
  const moveOver = (event: { object: Sprite2D }): void => { hover = event.object; };
  for (const sprite of sprites) sprite.on('pointermove', moveOver);
  await batch.ready;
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
  for (const sprite of sprites) sprite.off('pointermove', moveOver);
  camera.setView(width / 2, height / 2, 1);
  const data = new Uint8Array(3 * 3 * 4);
  for (let i = 0; i < 9; i++) {
    data[i * 4 + (i === 4 ? 1 : i % 2 ? 2 : 0)] = 255;
    data[i * 4 + 3] = 255;
  }
  const texture = engine.createTexture({ width: 3, height: 3, data });
  const panel = nineSlice(batch, { texture, x: 8, y: 120, width: 15, height: 10,
    left: 1, right: 1, top: 1, bottom: 1, scale: 6 });
  const tiles = tile(batch, { texture, x: 120, y: 120, width: 14, height: 9, scale: 6 });
  tiles.clip = { x: 3, y: 0, width: 10, height: 8 };
  const mask = createMask2D(engine, { width: 2, height: 1, data: Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255),
    coverage: Uint8Array.of(255, 0), picking: batch });
  const group = batch.addGroup();
  const icon = group.addSprite({ texture: mask.texture, width: 40, height: 20 });
  group.x = 232; group.y = 120; group.scale = 2;
  const snap = await engine.capture(batch, camera, { width, height });
  const pixel = (x: number, y: number, channel = 0) => snap[4 * (y * width + x) + channel];
  check('nine-slice corners and centre, cropped repeated regions and group hits agree',
    pixel(9, 121) === 255 && pixel(17, 131, 1) === 255 && pixel(90, 121, 2) === 255 &&
    pixel(121, 121) === 0 && pixel(139, 121) === 255 && pixel(157, 121) === 255 &&
    picked(batch, panel.sprites[0], 9, 121) && hits(batch, 121, 121) === 0,
    { panel: panel.sprites.length, tiles: tiles.sprites.length });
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
