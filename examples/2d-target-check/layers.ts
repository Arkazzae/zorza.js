import type { Engine2D } from '../../src/2d/index.ts';
import { check, readCanvas } from '../lifecycle/harness.ts';

export async function checkLayers(engine: Engine2D, canvas: HTMLCanvasElement, width: number, height: number): Promise<void> {
  const buffers = engine.stats.bufferBytes;
  let rejected = 0;
  for (const options of [{ blendModes: ['add'] }, { emission: true }] as const) {
    try { engine.createScene(options); } catch { rejected++; }
  }
  check('unsupported scenes fail before allocating buffers', rejected === 2 && engine.stats.bufferBytes === buffers, { rejected });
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
}
