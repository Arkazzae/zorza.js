import { addTiledSprite, createEngine2D, tiledSpriteHook, type BackendPreference } from '../../src/2d/index.ts';
import { check, readCanvas } from '../lifecycle/harness.ts';

/** Opaque guard texels make sampling outside the atlas region visible. */
export async function checkAtlas(canvas: HTMLCanvasElement, backend: BackendPreference): Promise<void> {
  const engine = await createEngine2D(canvas, { backend, transparent: true, spriteHooks: [tiledSpriteHook] });
  try {
    const width = 8, height = 4;
    engine.resize(width, height);
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    const data = new Uint8Array(4 * 3 * 4).fill(255);
    data.set([255, 0, 0, 128, 0, 255, 0, 64], 20);
    const texture = engine.createTexture({ width: 4, height: 3, data });
    const scene = engine.createScene({ spriteCapacity: 1 });
    const tiles = addTiledSprite(scene, { texture, region: { x: 1, y: 1, width: 2, height: 1 }, width, height });
    const layer = engine.createRenderTarget(width, height);
    const result = engine.createScene({ spriteCapacity: 1 });
    result.addSprite({ texture: layer });
    const blue = engine.createScene({ clearColor: [0, 0, 1], spriteCapacity: 1 });
    blue.addSprite({ texture: layer });
    await Promise.all([scene.ready, result.ready, blue.ready]);
    for (const offset of [0, -1, 2]) {
      tiles.setOffset(offset, 0);
      engine.render(scene, camera, layer);
      engine.render(result, camera);
      const screen = readCanvas(canvas);
      const capture = await engine.capture(result, camera, { width, height });
      const composed = await engine.capture(blue, camera, { width, height });
      let error = 0, blend = 0;
      for (let i = 0; i < width * height; i++) {
        const green = (i + offset) & 1;
        const expected = green ? [0, 255, 0, 64] : [255, 0, 0, 128];
        const overBlue = green ? [0, 137, 224, 255] : [188, 0, 187, 255];
        for (let channel = 0; channel < 4; channel++) {
          const index = i * 4 + channel;
          error = Math.max(error, Math.abs(screen[index] - expected[channel]), Math.abs(capture[index] - expected[channel]));
          blend = Math.max(blend, Math.abs(composed[index] - overBlue[channel]));
        }
      }
      check('scrolling RGBA atlas at offset ' + offset, error <= 2 && blend <= 2, { error, blend });
    }
    // Hooks take uploaded textures only. Compare the same straight capture through a hook and the filter. The neighbouring stock quads use scratch.
    const white = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
    const overlap = engine.createScene({ spriteCapacity: 2 });
    for (const tint of [0xff0000, 0x00ff00]) overlap.addSprite({ texture: white, width, height, tint, alpha: 128 / 255 });
    await overlap.ready;
    engine.render(overlap, camera, layer);
    const straight = await engine.capture(overlap, camera, { width, height });
    const uploaded = engine.createTexture({ width, height, data: straight });
    const filtered = engine.createTexture({ width, height, data: straight, filter: 'linear' });
    for (const batchTextures of [false, true]) {
      const row = engine.createScene({ spriteCapacity: 5, batchTextures, clearColor: [0, 0, 0] });
      row.addSprite({ texture: layer, width: 1, height });
      addTiledSprite(row, { texture: uploaded, x: 1, width: 1, height });
      row.addSprite({ texture: filtered, x: 2, width: 1, height });
      row.addSprite({ texture: white, x: 3, width: 1, height });
      row.addSprite({ texture: layer, x: 4, width: 1, height });
      await row.ready;
      const bytes = await engine.capture(row, camera, { width, height });
      check('hook, filtered capture and stock layers, batching ' + batchTextures,
        bytes[1] === 188 && bytes[17] === 188 && bytes[13] === 255 &&
        bytes.subarray(4, 8).every((v, i) => v === bytes[8 + i]),
        { stock: bytes[1], hook: bytes[5], filtered: bytes[9], tail: bytes[17] });
      row.destroy();
    }
    // Sample the far corner of a maximum-size panel. The atlas and its
    // subregions intentionally have different sizes and wrapping periods.
    const side = 65536, pixels = new Uint8Array(13 * 11 * 4);
    for (let y = 0; y < 11; y++) for (let x = 0; x < 13; x++) {
      pixels.set([x * 16, y * 16, 255, 255], 4 * (y * 13 + x));
    }
    const atlas = engine.createTexture({ width: 13, height: 11, data: pixels });
    for (const [w, h] of [[8, 4], [8, 5], [7, 4], [7, 5], [1, 1]]) {
      const row = engine.createScene({ spriteCapacity: 1 });
      const sky = addTiledSprite(row, { texture: atlas, region: { x: 2, y: 3, width: w, height: h },
        width: side, height: side, x: width - side, y: height - side });
      await row.ready;
      let error = 0;
      for (const offset of [0, -17, Number.MAX_SAFE_INTEGER, 0]) {
        sky.sprite.flipX = offset < 0;
        sky.sprite.flipY = offset > 0;
        sky.setOffset(offset, -offset);
        const rgba = await engine.capture(row, camera, { width, height });
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const u = sky.sprite.flipX ? width - 1 - x : side - width + x;
          const v = sky.sprite.flipY ? height - 1 - y : side - height + y;
          const tx = 2 + (u + offset % w + w) % w, ty = 3 + (v - offset % h + h) % h;
          for (let c = 0; c < 4; c++) error = Math.max(error,
            Math.abs(rgba[4 * (y * width + x) + c] - pixels[4 * (ty * 13 + tx) + c]));
        }
      }
      check('large scrolling panel with atlas period ' + w + ' by ' + h, error <= 1, { error });
      row.destroy();
    }
    check('atlas uses no late pipelines and reports no GPU errors', !engine.stats.lateCompiles && !engine.stats.gpuErrors, {});
  } finally { engine.destroy(); }
}
