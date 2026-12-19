import { createEngine2D, type Backend } from '../../../src/2d/index.ts';
import { width, height, half, items, opacity, shift } from './fixture.ts';

import { linearPresenter } from './present.ts';
export interface Adapter {
  draw(phase: number, verify?: boolean): void;
  close(): void;
  readonly targetBytes: number;
  layerBytes: number;
  format: string;
}

export async function zorza(canvas: HTMLCanvasElement, backend: Backend, errors: string[], direct: boolean, batchTextures: boolean): Promise<Adapter> {
  const engine = await createEngine2D(canvas, { backend, transparent: true, powerPreference: 'high-performance',
    onError: message => errors.push(message) });
  try {
    if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Zorza adapter mismatch');
    engine.resize(width, height, 1);
    const before = engine.stats.targetBytes;
    const target = direct ? null : engine.createRenderTarget(width, height);
    const layerBytes = engine.stats.targetBytes - before;
    if (layerBytes !== (direct ? 0 : width * height * 8)) throw new Error('Unexpected Zorza layer storage');
    const white = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
    const scene = engine.createScene({ spriteCapacity: items.length, lineCapacity: 0 });
    const final = engine.createScene({ clearColor: [0, 0, 0], spriteCapacity: 2, lineCapacity: 0, batchTextures });
    const camera = engine.createCamera({ x: half, y: height / 2 });
    const sprites = items.map(t => scene.addSprite({ texture: white, x: t.x, y: t.y, width: t.w, height: t.h,
      tint: t.tint, alpha: t.a / 255 }));
    final.addSprite({ texture: white, x: half, width: half, height });
    const layer = target && final.addSprite({ texture: target });
    await Promise.all([scene.ready, final.ready]);
    return {
      get targetBytes() { return engine.stats.targetBytes; },
      layerBytes, format: 'rgba8unorm-srgb',
      draw(phase, verify = false) {
        for (let i = 0; i < sprites.length; i++) sprites[i].x = items[i].x + shift(phase);
        if (!target || !layer) { engine.render(scene, camera); return; }
        layer.alpha = opacity(phase);
        engine.render(scene, camera, target);
        if (verify && (engine.stats.passCount !== 2 || engine.stats.visibleItems !== sprites.length)) throw new Error('Missing layer work');
        engine.render(final, camera);
        if (verify && (engine.stats.drawCalls !== (batchTextures ? 1 : 2) || engine.stats.visibleItems !== 2)) {
          throw new Error('Unexpected final composition');
        }
      },
      close() {
        if (engine.stats.gpuErrors || engine.stats.lateCompiles) errors.push('Zorza GPU errors or late compiles');
        engine.destroy();
      },
    };
  } catch (error) { engine.destroy(); throw error; }
}

export async function loadPixi() {
  const module = './pixi.min.mjs';
  const P = await import(module);
  if (P.VERSION !== '8.23.0') throw new Error('Wrong PixiJS build ' + P.VERSION);
  return pixi.bind(null, P);
}

async function pixi(P: any, canvas: HTMLCanvasElement, backend: Backend, direct: boolean, space: string): Promise<Adapter> {
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  const context = backend === 'webgl2' ? canvas.getContext('webgl2',
    { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'high-performance' }) : undefined;
  if (context === null) throw new Error('Missing WebGL 2');
  await renderer.init({ canvas, context, width, height, resolution: 1, antialias: false,
    backgroundColor: 0, backgroundAlpha: 0, powerPreference: 'high-performance' });
  const scene = new P.Container(), final = new P.Container();
  const linear = space !== 'native';
  const format = space === 'linear' ? 'rgba8unorm-srgb' : 'rgba8unorm';
  const make = () => P.RenderTexture.create({ width, height, resolution: 1, format, scaleMode: 'nearest', antialias: false });
  const target = direct ? null : make();
  const output = linear ? make() : null;
  const presenter = output && linearPresenter(P, output.source);
  const white = new P.Texture({ source: new P.BufferImageSource({ resource: new Uint8Array([255, 255, 255, 255]),
    width: 1, height: 1, format: 'rgba8unorm', scaleMode: 'nearest' }) });
  function close() {
    scene.destroy({ children: true });
    final.destroy({ children: true });
    white.destroy(true);
    presenter?.destroy();
    output?.destroy(true);
    target?.destroy(true);
    renderer.destroy();
  }
  try {
    const sprites = items.map(t => scene.addChild(new P.Sprite({ texture: white, x: t.x, y: t.y, width: t.w,
      height: t.h, tint: t.tint, alpha: t.a / 255 })));
    final.addChild(new P.Sprite({ texture: white, x: half, width: half, height }));
    const layer = target && final.addChild(new P.Sprite({ texture: target }));
    const offscreen = { container: scene, target, clear: true, clearColor: [0, 0, 0, 0] };
    const screen = { container: direct ? scene : final, target: output ?? undefined, clear: true, clearColor: [0, 0, 0, direct ? 0 : 1] };
    const encode = presenter && { container: presenter.container, clear: true, clearColor: [0, 0, 0, 0] };
    if ([target, output].some(t => t && t.source.format !== format)) throw new Error('Unexpected PixiJS target format');
    return {
      targetBytes: (Number(!direct) + Number(linear)) * width * height * 4,
      layerBytes: direct ? 0 : width * height * 4, format,
      draw(phase) {
        for (let i = 0; i < sprites.length; i++) sprites[i].x = items[i].x + shift(phase);
        if (layer) {
          layer.alpha = opacity(phase);
          renderer.render(offscreen);
        }
        renderer.render(screen);
        if (encode) renderer.render(encode);
      },
      close,
    };
  } catch (error) { close(); throw error; }
}
