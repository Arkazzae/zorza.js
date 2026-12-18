import { createEngine2D, type Backend } from '../../../src/2d/index.ts';
import { width, height, half, items, opacity, shift } from './fixture.ts';

export interface Adapter {
  draw(phase: number): void;
  close(): void;
  layerBytes: number;
  format: string;
}

export async function zorza(canvas: HTMLCanvasElement, backend: Backend, errors: string[]): Promise<Adapter> {
  const engine = await createEngine2D(canvas, { backend, transparent: true, powerPreference: 'high-performance',
    onError: message => errors.push(message) });
  try {
    if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Zorza adapter mismatch');
    engine.resize(width, height, 1);
    const before = engine.stats.targetBytes;
    const target = engine.createRenderTarget(width, height);
    const layerBytes = engine.stats.targetBytes - before;
    if (layerBytes !== width * height * 8) throw new Error('Unexpected Zorza layer storage');
    const white = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
    const scene = engine.createScene({ spriteCapacity: items.length, lineCapacity: 0 });
    const final = engine.createScene({ clearColor: [0, 0, 0], spriteCapacity: 2, lineCapacity: 0 });
    const camera = engine.createCamera({ x: half, y: height / 2 });
    const sprites = items.map(t => scene.addSprite({ texture: white, x: t.x, y: t.y, width: t.w, height: t.h,
      tint: t.tint, alpha: t.a / 255 }));
    final.addSprite({ texture: white, x: half, width: half, height });
    const layer = final.addSprite({ texture: target });
    await Promise.all([scene.ready, final.ready]);
    return {
      layerBytes, format: 'rgba8unorm-srgb',
      draw(phase) {
        for (let i = 0; i < sprites.length; i++) sprites[i].x = items[i].x + shift(phase);
        layer.alpha = opacity(phase);
        engine.render(scene, camera, target);
        if (engine.stats.passCount !== 2 || engine.stats.visibleItems !== sprites.length) throw new Error('Missing layer work');
        engine.render(final, camera);
      },
      close() {
        if (engine.stats.gpuErrors || engine.stats.lateCompiles) errors.push('Zorza GPU errors or late compiles');
        engine.destroy();
      },
    };
  } catch (error) { engine.destroy(); throw error; }
}

export async function pixi(canvas: HTMLCanvasElement, backend: Backend): Promise<Adapter> {
  const module = './pixi.min.mjs';
  const P = await import(module);
  if (P.VERSION !== '8.23.0') throw new Error('Wrong PixiJS build ' + P.VERSION);
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  const context = backend === 'webgl2' ? canvas.getContext('webgl2',
    { alpha: false, antialias: false, powerPreference: 'high-performance' }) : undefined;
  if (context === null) throw new Error('Missing WebGL 2');
  await renderer.init({ canvas, context, width, height, resolution: 1, antialias: false,
    backgroundColor: 0, backgroundAlpha: 1, powerPreference: 'high-performance' });
  const scene = new P.Container(), final = new P.Container();
  const target = P.RenderTexture.create({ width, height, resolution: 1, format: 'rgba8unorm', scaleMode: 'nearest', antialias: false });
  const white = new P.Texture({ source: new P.BufferImageSource({ resource: new Uint8Array([255, 255, 255, 255]),
    width: 1, height: 1, format: 'rgba8unorm', scaleMode: 'nearest' }) });
  function close() {
    scene.destroy({ children: true });
    final.destroy({ children: true });
    white.destroy(true);
    target.destroy(true);
    renderer.destroy();
  }
  try {
    const sprites = items.map(t => scene.addChild(new P.Sprite({ texture: white, x: t.x, y: t.y, width: t.w,
      height: t.h, tint: t.tint, alpha: t.a / 255 })));
    final.addChild(new P.Sprite({ texture: white, x: half, width: half, height }));
    const layer = final.addChild(new P.Sprite({ texture: target }));
    const offscreen = { container: scene, target, clear: true, clearColor: [0, 0, 0, 0] };
    const screen = { container: final, clear: true, clearColor: [0, 0, 0, 1] };
    if (target.source.format !== 'rgba8unorm') throw new Error('Unexpected PixiJS target format');
    return {
      layerBytes: width * height * 4, format: target.source.format,
      draw(phase) {
        for (let i = 0; i < sprites.length; i++) sprites[i].x = items[i].x + shift(phase);
        layer.alpha = opacity(phase);
        renderer.render(offscreen);
        renderer.render(screen);
      },
      close,
    };
  } catch (error) { close(); throw error; }
}
