import { createEngine2D } from '../../../src/2d/index.ts';
import type { Backend } from '../workloads/setup.ts';
import { fontHeight, fontName, fontPixels, fontWidth, glyphs, height, labels, labelSize, spriteHeight, sprites,
  spriteWidth, texturePixels, width } from './fixture.ts';

declare const PIXI_SMALL_FRAMES: boolean;

export interface Adapter {
  stats?: { readonly passCount: number; readonly targetBytes: number; readonly lateCompiles: number; readonly gpuErrors: number };
  draw(phase: number): void;
  pick?(x: number, y: number): number;
  close(): void;
}

const labelItems = labels();
const edited = Math.floor(labelItems.length / 2);
const editValues = [labelItems[edited].text, labelItems[edited].text.slice(0, -1) + '1'];

export async function zorza(canvas: HTMLCanvasElement, backend: Backend, textureCount: number, errors: string[]): Promise<Adapter> {
  const engine = await createEngine2D(canvas, { backend, text: true, onError: message => errors.push(message) });
  if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Zorza started on an unexpected adapter');
  engine.resize(width, height, 1);
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  if (textureCount) {
    const items = sprites(textureCount);
    const scene = engine.createScene({ spriteCapacity: items.length, lineCapacity: 0, batchTextures: true, picking: true });
    const textures = Array.from({ length: textureCount }, (_, i) => engine.createTexture({ width: 2, height: 2, data: texturePixels(i) }));
    const drawn = items.map(({ x, y, texture }) => scene.addSprite({ texture: textures[texture], x, y, width: spriteWidth, height: spriteHeight }));
    const ids = new Map(drawn.map((sprite, i) => [sprite, i + 1]));
    await scene.ready;
    let lastPhase = 0;
    return {
      ...(typeof PIXI_SMALL_FRAMES !== 'undefined' && PIXI_SMALL_FRAMES && { stats: engine.stats }),
      draw(phase) {
        if (phase !== lastPhase) {
          for (let i = 0; i < items.length; i++) {
            const sprite = drawn[i];
            sprite.x = items[i].x + phase; sprite.y = items[i].y;
          }
          lastPhase = phase;
        }
        engine.render(scene, camera);
      },
      pick: (x, y) => {
        const hit = scene.pick(x, y);
        return hit === null ? 0 : ids.get(hit) ?? 0;
      },
      close: () => engine.destroy(),
    };
  }
  const scene = engine.createScene({ spriteCapacity: 0, lineCapacity: 0, textCapacity: labelItems.length, batchTextures: true });
  const texture = engine.createTexture({ width: fontWidth, height: fontHeight, data: fontPixels() });
  const font = engine.createFont({ kind: 'bitmap', pages: [texture], size: labelSize, lineHeight: labelSize, base: labelSize, chars: glyphs });
  const texts = labelItems.map(label => scene.addText({ ...label, font, size: labelSize }));
  await scene.ready;
  return {
    ...(typeof PIXI_SMALL_FRAMES !== 'undefined' && PIXI_SMALL_FRAMES && { stats: engine.stats }),
    draw(phase) {
      texts[edited].text = editValues[phase];
      engine.render(scene, camera);
    },
    close: () => engine.destroy(),
  };
}

export async function pixi(canvas: HTMLCanvasElement, backend: Backend, textureCount: number): Promise<Adapter> {
  const modulePath = './pixi.min.mjs';
  const { BitmapFont, BitmapText, BufferImageSource, Cache, Container, EventBoundary, Sprite, Texture, WebGLRenderer, WebGPURenderer, VERSION }
    = await import(modulePath);
  const expected = new URLSearchParams(location.search).get('pixi-version') ?? '8.22.0';
  if (expected !== '8.22.0' && expected !== '8.23.0') throw new Error('Unsupported PixiJS version');
  if (VERSION !== expected) throw new Error('Expected PixiJS ' + expected + ', got ' + VERSION);
  const renderer = backend === 'webgpu' ? new WebGPURenderer() : new WebGLRenderer();
  const context = backend === 'webgl2' ? canvas.getContext('webgl2', { alpha: false, antialias: false }) : undefined;
  if (context === null) throw new Error('PixiJS could not open WebGL 2');
  await renderer.init({ canvas, context, width, height, resolution: 1, antialias: false, backgroundColor: 0, backgroundAlpha: 1 });
  const stage = new Container({ eventMode: 'passive' });
  const texture = (resource: Uint8Array, textureWidth: number, textureHeight: number) => new Texture({ source: new BufferImageSource({
    resource, width: textureWidth, height: textureHeight, format: 'rgba8unorm', scaleMode: 'nearest',
  }) });
  if (textureCount) {
    const items = sprites(textureCount);
    const textures = Array.from({ length: textureCount }, (_, i) => texture(texturePixels(i), 2, 2));
    const handles = items.map(({ x, y, texture: slot }) => {
      const sprite = new Sprite({ texture: textures[slot], x, y, width: spriteWidth, height: spriteHeight, eventMode: 'static' });
      stage.addChild(sprite);
      return sprite;
    });
    const ids = new Map(handles.map((handle, i) => [handle, i + 1]));
    const boundary = new EventBoundary(stage);
    let lastPhase = 0;
    return {
      draw(phase) {
        if (phase !== lastPhase) {
          for (let i = 0; i < items.length; i++) handles[i].position.set(items[i].x + phase, items[i].y);
          lastPhase = phase;
        }
        renderer.render(stage);
      },
      pick: (x, y) => ids.get(boundary.hitTest(x, y)) ?? 0,
      close() {
        stage.destroy({ children: true });
        for (const item of textures) item.destroy(true);
        renderer.destroy();
      },
    };
  }
  const page = texture(fontPixels(), fontWidth, fontHeight);
  const chars = Object.fromEntries(glyphs.map(({ id, xoffset, yoffset, xadvance, ...glyph }) => {
    const letter = String.fromCharCode(id);
    return [letter, { ...glyph, id, letter, xOffset: xoffset, yOffset: yoffset, xAdvance: xadvance }];
  }));
  const font = new BitmapFont({ data: { fontFamily: fontName, fontSize: labelSize, lineHeight: labelSize, baseLineOffset: 0,
    pages: [{ id: 0, file: 'digits' }], chars }, textures: [page] });
  const key = `${fontName}-bitmap`;
  Cache.set(key, font);
  const handles = labelItems.map(({ text, x, y }) => {
    const label = new BitmapText({ text, x, y, style: { fontFamily: fontName, fontSize: labelSize, fill: 0xffffff } });
    stage.addChild(label);
    return label;
  });
  return {
    draw(phase) {
      handles[edited].text = editValues[phase];
      renderer.render(stage);
    },
    close() {
      stage.destroy({ children: true });
      Cache.remove(key);
      font.destroy();
      renderer.destroy();
    },
  };
}
