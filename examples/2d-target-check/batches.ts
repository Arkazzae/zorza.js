import type { Engine2D } from '../../src/2d/index.ts';
import { check } from '../lifecycle/harness.ts';

/** Cross both slot limits. A resize also replaces the scratch view without replacing the public texture. */
export async function checkBatches(engine: Engine2D, width: number, height: number) {
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const layer = engine.createRenderTarget(width, height);
  const others = Array.from({ length: 34 }, (_, i) => engine.createTexture({
    width: 1, height: 1, data: new Uint8Array([255, 255, 255, i ? 128 : 255]),
  }));
  const source = engine.createScene({ spriteCapacity: 2 });
  for (const tint of [0xff0000, 0x00ff00]) {
    source.addSprite({ texture: others[0], width: 4, height: 4, alpha: 128 / 255, tint });
  }
  await source.ready;
  engine.render(source, camera, layer);
  function make(batchTextures: boolean) {
    const scene = engine.createScene({ spriteCapacity: 36, clearColor: [0, 0, 0], batchTextures });
    const adjacent = others.slice(0, 33).map((texture, i) => scene.addSprite({ texture, x: i + 5, tint: 0xff0000 }));
    const item = scene.addSprite({ texture: layer });
    const tail = scene.addSprite({ texture: others[33], x: 40, tint: 0x0000ff });
    return { scene, adjacent, item, tail };
  }
  const plain = make(false), mixed = make(true);
  await Promise.all([plain.scene.ready, mixed.scene.ready]);
  const capture = (row: typeof plain) => engine.capture(row.scene, camera, { width, height });
  for (const count of [0, 1, 15, 16, 31, 32, 33, 2, 0]) {
    for (const row of [plain, mixed]) {
      row.adjacent.forEach((sprite, i) => { sprite.visible = i < count; });
      row.tail.visible = count > 0;
    }
    const a = await capture(plain), b = await capture(mixed);
    check('nearest layer green and all RGBA bytes with ' + count + ' neighbours',
      a[1] === 188 && b.every((v, i) => v === a[i]), { plain: a[1], mixed: b[1] });
  }
  for (const row of [plain, mixed]) {
    row.adjacent[0].visible = true;
    row.item.alpha = 128 / 255;
    row.item.tint = 0x80ff80;
  }
  for (const scale of [1, 2, 1]) {
    engine.resizeRenderTarget(layer, width * scale, height * scale);
    engine.render(source, engine.createCamera({ x: width * scale / 2, y: height * scale / 2 }), layer);
    const a = await capture(plain), b = await capture(mixed);
    check('mixed layer tint and opacity at scale ' + scale, a[1] > 0 && b.every((v, i) => v === a[i]),
      { plain: a[1], mixed: b[1] });
  }
  // No sprite mutations between these captures. A cached slot word must follow the latest writer.
  for (const row of [plain, mixed]) { row.item.alpha = 1; row.item.tint = 0xffffff; }
  async function expect(label: string, green: number) {
    const a = await capture(plain), b = await capture(mixed);
    check(label, a[1] === green && b.every((v, i) => v === a[i]), { plain: a[1], mixed: b[1] });
  }
  await expect('render before upload', 188);
  engine.writeTextureRegion(layer, { x: 0, y: 0, width: 1, height: 1 }, new Uint8Array([0, 255, 0, 255]));
  await expect('region upload replaces layer sample', 255);
  engine.render(source, camera, layer);
  await expect('render restores layer sample', 188);
  engine.writeTexture(layer, new Uint8Array(width * height * 4));
  await expect('full upload clears layer sample', 0);
  engine.render(source, camera, layer);
  await expect('render after full upload', 188);
  // Faults after clearing GL scratch or before submitting WebGPU commands must not publish the wrong source.
  const failed = engine.createScene({ clearColor: [0, 0, 1, 1], spriteCapacity: 1 });
  failed.addSprite({ texture: others[0], tint: 0xff0000, width, height });
  const green = engine.createScene({ clearColor: [0, 1, 0, 1] });
  await Promise.all([failed.ready, green.ready]);
  const points: [object, string][] = engine.backend === 'webgpu'
    ? [[GPUCommandEncoder.prototype, 'finish'], [GPUQueue.prototype, 'submit']]
    : [[WebGL2RenderingContext.prototype, 'drawArraysInstanced'], [WebGL2RenderingContext.prototype, 'drawArrays']];
  for (const [proto, method] of points) {
    if (engine.backend === 'webgpu') {
      engine.render(failed, camera, layer);
      engine.writeTextureRegion(layer, { x: 0, y: 0, width: 1, height: 1 }, new Uint8Array([0, 255, 0, 255]));
    } else engine.render(green, camera, layer);
    await expect('warm slots before ' + method, 255);
    const original = Object.getOwnPropertyDescriptor(proto, method)!;
    const fault = new Error(method);
    let caught = false;
    Object.defineProperty(proto, method, { ...original, value() { throw fault; } });
    try { engine.render(failed, camera, layer); }
    catch (error) { if (error !== fault) throw error; caught = true; }
    finally { Object.defineProperty(proto, method, original); }
    check('fault reached ' + method, caught, {});
    await expect('retain last resolved or uploaded pixels after ' + method, 255);
    engine.render(source, camera, layer);
    await expect('recover after ' + method, 188);
  }
  green.destroy();
  failed.destroy();
  engine.resizeRenderTarget(layer, width * 2, height * 2);
  await expect('resize leaves an empty layer', 0);
  source.destroy();
  plain.scene.destroy();
  mixed.scene.destroy();
  engine.destroyTexture(layer);
  for (const texture of others) engine.destroyTexture(texture);
}
