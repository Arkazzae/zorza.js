import { createChunkedSurface, createColorMap, createEngine2D, type BackendPreference } from '../../src/2d/index.ts';
import { check } from '../lifecycle/harness.ts';

export async function checkResourceChurn(backend: BackendPreference): Promise<void> {
  const hidden = document.createElement('canvas');
  const width = 32, height = 16, size = { width, height };
  const engine = await createEngine2D(hidden, {
    backend, renderTargets: true,
    onError: message => { throw new Error(message); },
    spriteHooks: [{
      name: 'mask', textures: { mask: 'rgba8' }, params: { gain: 'f32' },
      wgsl: `fn sprite(i: SpriteHookIn) -> vec4f {
        return textureSample(source, spriteSampler, i.uv) * textureSample(mask, spriteSampler, i.uv) * i.params.gain;
      }`,
    }],
  });
  const resources = () => ({
    buffers: engine.stats.bufferBytes, textures: engine.stats.textureBytes, targets: engine.stats.targetBytes,
  });
  try {
    engine.resize(width, height);
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    const warmScene = engine.createScene({ lineCapacity: 0, spriteCapacity: 1 });
    const warmMask = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
    warmScene.addSprite({ texture: warmMask, hook: { name: 'mask', textures: { mask: warmMask }, params: { gain: 1 } } });
    engine.render(warmScene, camera);
    await engine.capture(warmScene, camera, size);
    const warmed = resources();
    const out = new Uint8Array(width * height * 4);
    for (let cycle = 0; cycle < 3; cycle++) {
      const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 3, colorMaps: ['r8'] });
      await scene.ready;
      const palette = engine.createTexture({ width: 2, height: 1, data: Uint8Array.of(0, 0, 0, 255, 0, 255, 0, 255) });
      const surface = createChunkedSurface(scene, {
        width, height, tileSize: 4, pageLimit: 16, format: 'r8', colorMap: createColorMap({ palette, mode: 'index' }),
      });
      const data = surface.data as Uint8Array;
      data[25] = 1;
      surface.markDirty(25, 0, 1, 1);
      const submitted = surface.flush();
      const color = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 0, 0, 255) });
      const mask = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
      const hooked = scene.addSprite({ texture: color, layer: 1, hook: { name: 'mask', textures: { mask }, params: { gain: 1 } } });
      const target = engine.createRenderTarget(width / 2, height / 2);
      engine.resizeRenderTarget(target, width, height);
      engine.render(scene, camera, target);
      const first = engine.capture(scene, camera, { ...size, out });
      const second = engine.capture(scene, camera, size);
      const pending = resources();
      const [a, b] = await Promise.all([first, second]);
      if (cycle % 2 === 0) {
        hooked.remove();
        surface.destroy();
      }
      scene.destroy();
      surface.destroy(); // Also cover the documented cleanup order after scene destruction.
      engine.destroyTexture(palette);
      engine.destroyTexture(color);
      engine.destroyTexture(mask);
      engine.destroyTexture(target);
      const settled = resources();
      check('overlapping captures render a bound hook and a dirtied surface page', a === out && a.every((byte, i) => byte === b[i]) &&
        a[0] === 255 && a[25 * 4 + 1] === 255 && submitted === 16 && surface.pageCount === 2, { cycle, submitted });
      check('target, capture, hook and surface churn returns to the warmed baseline',
        pending.buffers > warmed.buffers && pending.textures > warmed.textures && pending.targets > warmed.targets &&
        settled.buffers === warmed.buffers && settled.textures === warmed.textures && settled.targets === warmed.targets,
        { cycle, warmedBuffers: warmed.buffers, warmedTextures: warmed.textures, warmedTargets: warmed.targets,
          pendingBuffers: pending.buffers, pendingTextures: pending.textures, pendingTargets: pending.targets,
          settledBuffers: settled.buffers, settledTextures: settled.textures, settledTargets: settled.targets });
    }
    const pending = engine.capture(warmScene, camera, size);
    const lateCompiles = engine.stats.lateCompiles, gpuErrors = engine.stats.gpuErrors;
    engine.destroy();
    let rejected = false;
    try { await pending; } catch (error) { rejected = /destroyed|lost/.test(String(error)); }
    const settled = resources();
    check('destroy releases warmed resources and rejects a pending hooked capture',
      rejected && !settled.buffers && !settled.textures && !settled.targets && !lateCompiles && !gpuErrors,
      { rejected, ...settled, lateCompiles, gpuErrors });
  } finally {
    engine.destroy();
  }
}
