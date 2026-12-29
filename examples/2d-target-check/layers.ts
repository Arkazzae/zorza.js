import { addCachedGroup, createEngine2D, type Engine2D } from '../../src/2d/index.ts';
import { check, readCanvas } from '../lifecycle/harness.ts';

export async function checkLayers(engine: Engine2D, canvas: HTMLCanvasElement, width: number, height: number): Promise<void> {
  const buffers = engine.stats.bufferBytes;
  let rejected = 0;
  for (const options of [{ blendModes: ['add'] }, { blendModes: ['multiply'] }, { emission: true }] as const) {
    try { engine.createScene(options); } catch { rejected++; }
  }
  check('unsupported scenes fail before allocating buffers', rejected === 3 && engine.stats.bufferBytes === buffers, { rejected });
  const before = engine.stats.targetBytes;
  const layer = engine.createRenderTarget(width, height);
  const layerBytes = engine.stats.targetBytes - before;
  const second = engine.createRenderTarget(width, height);
  const source = engine.createScene({ clearColor: [0, 0, 0, 0], spriteCapacity: 2 });
  const result = engine.createScene({ clearColor: [0, 0, 1], spriteCapacity: 1 });
  const white = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  source.addSprite({ texture: white, width: 32, height: 16, tint: 0xff0000, alpha: 0.5 });
  source.addSprite({ texture: white, x: 16, width: 16, height: 16, tint: 0x00ff00, alpha: 0.5 });
  const item = result.addSprite({ texture: layer });
  await Promise.all([source.ready, result.ready]);
  engine.render(source, camera, layer);
  const passes = engine.stats.passCount;
  check('transparent target uses two RGBA8 surfaces and two passes',
    layerBytes === width * height * 8 && passes === 2, { layerBytes, passes });
  const capture = () => engine.capture(result, camera, { width, height });
  function pixel(label: string, bytes: Uint8Array | Uint8ClampedArray, x: number, y: number, expected: number[]): void {
    const start = 4 * (y * width + x);
    const rgba = Array.from(bytes.subarray(start, start + 4));
    check(label, rgba.every((v, i) => Math.abs(v - expected[i]) <= 2), { rgba: rgba.join(','), expected: expected.join(',') });
  }
  const rgba = engine.createScene({ clearColor: [0.25, 1, 0, 0.5] });
  const raw = await engine.capture(rgba, camera, { width, height });
  pixel('RGBA clear in straight capture', raw, 3, 5, [137, 255, 0, 128]);
  engine.render(rgba, camera);
  pixel('RGBA clear on the browser canvas', readCanvas(canvas), 3, 5, [137, 255, 0, 128]);
  engine.resize(width + 2, height + 2);
  engine.render(rgba, camera);
  pixel('RGBA clear after canvas resize', readCanvas(canvas), 0, 0, [137, 255, 0, 128]);
  engine.resize(width, height);
  rgba.destroy();
  let invalid = false;
  try { engine.createScene({ clearColor: [0, 0, 0, 1.1] }); } catch { invalid = true; }
  check('invalid clear alpha rejected', invalid, { invalid });
  engine.render(source, camera);
  const screen = readCanvas(canvas);
  pixel('translucent red edge on canvas', screen, 8, 8, [255, 0, 0, 128]);
  pixel('linear overlap on canvas', screen, 24, 8, [156, 213, 0, 192]);
  pixel('transparent black on canvas', screen, 8, 32, [0, 0, 0, 0]);
  const repeat = engine.createScene({ spriteCapacity: 2 });
  repeat.addSprite({ texture: layer });
  repeat.addSprite({ texture: layer });
  engine.render(repeat, camera, second);
  item.texture = second;
  pixel('two red edges give three quarters coverage over blue', await capture(), 8, 8, [225, 0, 137, 255]);
  repeat.destroy();
  item.texture = layer;
  const pixels = await capture();
  // Linear red over blue gives (.5,0,.5), then green gives (.25,.5,.25).
  pixel('layer alpha applies once', pixels, 8, 8, [188, 0, 188, 255]);
  pixel('overlapping sprites composite in linear light', pixels, 24, 8, [137, 188, 137, 255]);
  pixel('empty layer pixels show the background', pixels, 8, 32, [0, 0, 255, 255]);
  item.alpha = 0.5;
  pixel('second scene opacity multiplies layer coverage', await capture(), 8, 8, [137, 0, 225, 255]);
  let blocked = false;
  try { engine.render(result, camera, layer); } catch { blocked = true; }
  check('transparent target rejects feedback', blocked, { blocked });
  item.alpha = 1;
  item.texture = second;
  engine.render(source, camera, second);
  pixel('second target preserves empty pixels', await capture(), 8, 32, [0, 0, 255, 255]);
  item.texture = layer;
  const allocated = engine.stats.targetBytes;
  engine.resizeRenderTarget(layer, width * 2, height * 2);
  const growth = engine.stats.targetBytes - allocated;
  check('resize replaces both surfaces', growth === layerBytes * 3, { growth });
  engine.resizeRenderTarget(layer, width, height);
  engine.render(source, camera, layer);
  pixel('second scene samples the resized layer', await capture(), 8, 8, [188, 0, 188, 255]);
  result.destroy();
  source.destroy();
  engine.destroyTexture(white);
  engine.destroyTexture(second);
  const previous = engine.stats.targetBytes;
  engine.destroyTexture(layer);
  const freed = previous - engine.stats.targetBytes;
  check('layer releases both surfaces', freed === layerBytes, { freed });
  await checkSlotTransitions(engine, canvas, width, height);
  await checkTextLayer(engine.backend);
}

/** Reuse the same buffers as the tail changes from stock to batched and back. */
async function checkSlotTransitions(engine: Engine2D, canvas: HTMLCanvasElement, width: number, height: number): Promise<void> {
  const gl = engine.backend === 'webgl2' ? canvas.getContext('webgl2')! : null;
  // The slots of the renderer's batches: the largest power of two the fragment stage takes, 32 at most.
  const limit = gl ? 1 << Math.min(5, 31 - Math.clz32(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS))) : 16;
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const first = engine.createRenderTarget(1, 1), last = engine.createRenderTarget(1, 1);
  const red = engine.createScene({ clearColor: [1, 0, 0, 0.5] });
  const green = engine.createScene({ clearColor: [0, 1, 0, 0.5] });
  const textures = Array.from({ length: limit + 1 }, (_, i) =>
    i === 0 ? first : i === limit - 1 ? last : engine.createTexture({
      width: 1, height: 1, data: Uint8Array.of(7 * i, 255 - 5 * i, 32 + i, 96 + 3 * i),
    }));
  // The repeated first layer occupies slot 1 of the second batch. GL rotates firstUnit to limit - 1.
  function make(batchTextures: boolean) {
    const scene = engine.createScene({ batchTextures, spriteCapacity: limit + 2, lineCapacity: 0 });
    const sprites = [...textures, first].map((texture, x) => scene.addSprite({ texture, x, height }));
    return { scene, sprites };
  }
  const stock = make(false), mixed = make(true);
  await Promise.all([red.ready, green.ready, stock.scene.ready, mixed.scene.ready]);
  engine.render(red, camera, first);
  engine.render(green, camera, last);
  let visible = 0, offset = 0;
  function move(dx: number) {
    for (const row of [stock, mixed]) for (const sprite of row.sprites) sprite.x += dx;
    offset += dx;
  }
  function compare(phase: string, count: number, blue = false, shifted = false) {
    if (count !== visible) {
      for (const row of [stock, mixed]) row.sprites.forEach((sprite, i) => { sprite.visible = i < count; });
      visible = count;
    }
    engine.render(stock.scene, camera);
    const reference = readCanvas(canvas);
    engine.render(mixed.scene, camera);
    const { drawCalls, visibleItems, instanceUploadBytes } = engine.stats;
    const unitZero = !gl || gl.getParameter(gl.ACTIVE_TEXTURE) === gl.TEXTURE0;
    const actual = readCanvas(canvas);
    const at = reference.findIndex((value, i) => value !== actual[i]);
    const layer = (x: number, channel: number) =>
      actual[4 * (x + offset) + channel] >= 252 && Math.abs(actual[4 * (x + offset) + 3] - 128) <= 1;
    check('layer sampler transition ' + phase, at === -1 && unitZero && visibleItems === count &&
      drawCalls === Math.ceil(count / limit) && (!shifted || !gl || instanceUploadBytes === 0) && layer(0, blue ? 2 : 0) &&
      (count < limit || layer(limit - 1, 1)) && (count < limit + 2 || layer(limit + 1, blue ? 2 : 0)),
      { at, limit, count, visibleItems, drawCalls, unitZero, offset, instanceUploadBytes });
  }
  compare('single', 1);
  compare('full', limit);
  compare('stock tail', limit + 1);
  compare('rotated tail', limit + 2);
  // A common translation can keep both batches resident. Changing the layer's writer must
  // still update both slot words and sample the new texture at the translated position.
  move(1);
  compare('shift with rotated tail', limit + 2, false, true);
  engine.writeTextureRegion(first, { x: 0, y: 0, width: 1, height: 1 }, Uint8Array.of(0, 0, 255, 128));
  compare('shifted after region upload', limit + 2, true);
  engine.render(red, camera, first);
  compare('shifted after layer render', limit + 2);
  move(-1);
  compare('return after layer render', limit + 2, false, true);
  engine.writeTexture(first, Uint8Array.of(0, 0, 255, 128));
  compare('full after straight upload', limit, true);
  engine.render(red, camera, first);
  compare('full after layer render without sprite edits', limit);
  compare('two', 2);
  compare('back to single', 1);
  const error = gl?.getError() ?? 0;
  check('layer sampler transitions have no GPU errors', !error && !engine.stats.gpuErrors && !engine.stats.lateCompiles, { error });
  for (const scene of [stock.scene, mixed.scene, red, green]) scene.destroy();
  for (const texture of textures) engine.destroyTexture(texture);
}

/** A new atlas or an empty visible set can change a cached image without changing a single quad byte. */
async function checkTextLayer(backend: Engine2D['backend']): Promise<void> {
  const canvas = document.createElement('canvas');
  const engine = await createEngine2D(canvas, { backend, transparent: true, text: true });
  try {
    engine.resize(16, 16);
    const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
    const panel = addCachedGroup(scene, { width: 16, height: 16 });
    const camera = engine.createCamera({ x: 8, y: 8 });
    const red = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 0, 0, 255) });
    const green = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(0, 255, 0, 255) });
    const sprite = panel.group.addSprite({ texture: red, width: 16, height: 16 });
    await Promise.all([scene.ready, panel.ready]);
    function expect(label: string, r: number, g: number) {
      engine.render(scene, camera);
      const rgba = readCanvas(canvas);
      const expected = [r, g, 0, r + g];
      const wrong = rgba.findIndex((v, i) => v !== expected[i % 4]);
      check('text-enabled cached layer ' + label, wrong === -1 && !engine.stats.gpuErrors, { wrong, value: rgba[wrong] });
    }
    expect('initial', 255, 0);
    sprite.texture = green;
    expect('same-size atlas swap', 0, 255);
    sprite.x = 20;
    expect('fully culled', 0, 0);
    sprite.x = 0;
    expect('visible again', 0, 255);
    sprite.remove();
    expect('empty', 0, 0);
  } finally { engine.destroy(); }
}
