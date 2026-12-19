import { createEngine2D, type Backend } from '../../../src/2d/index.ts';
import { createLayerMask } from '../../../src/2d/layer-mask.ts';
import { fontHeight, fontName, fontPixels, fontWidth, glyphs, labelSize } from '../pixi-compare/fixture.ts';
import { centre, width, height, size, pixels, maskWidth, maskHeight, text } from './fixture.ts';

const bar = { x: 224, y: 20, width: 80, height: 208, rotation: Math.PI / 2 };
const digits = { x: 38, y: 116, text };
const white = new Uint8Array([255, 255, 255, 255]);

export async function zorza(canvas: HTMLCanvasElement, backend: Backend, errors: string[]) {
  const engine = await createEngine2D(canvas, { backend, transparent: true, text: true,
    powerPreference: 'high-performance', onError: message => errors.push(message) });
  if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Zorza adapter mismatch');
  engine.resize(width, height, 1);
  const scene = engine.createScene({ textCapacity: 1, glyphCapacity: text.length, clearColor: [0, 0, 0, 0] });
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const nested = scene.addGroup().addGroup();
  nested.x = 8;
  nested.y = 4;
  nested.addSprite({ ...bar, texture: engine.createTexture({ data: white, width: 1, height: 1 }) });
  const page = engine.createTexture({ data: fontPixels(), width: fontWidth, height: fontHeight });
  const font = engine.createFont({ kind: 'bitmap', pages: [page], size: labelSize, lineHeight: labelSize, base: labelSize, chars: glyphs });
  scene.addText({ ...digits, font, size: labelSize });
  const alpha = engine.createTexture({ data: pixels, width: maskWidth, height: maskHeight });
  const source = engine.createRenderTarget(width, height);
  await scene.ready;
  engine.render(scene, camera, source);
  const final = engine.createScene({ clearColor: [0, 0, 0, 0] });
  await final.ready;
  return {
    async setup(sprite: boolean, inverse: boolean) {
      const mask = await createLayerMask(engine, source, { x: centre(0), y: height / 2, width: size, height: size,
        mask: sprite ? alpha : 'rect', inverse });
      const display = final.addSprite({ texture: mask.texture });
      return {
        draw(phase: number) {
          mask.x = centre(phase);
          mask.update();
          engine.render(final, camera);
        },
        close() { display.remove(); mask.remove(); },
      };
    },
    close() {
      if (engine.stats.gpuErrors || engine.stats.lateCompiles) errors.push('Zorza errors or late compiles');
      engine.destroy();
    },
  };
}

export async function pixi(canvas: HTMLCanvasElement, backend: Backend) {
  const module = './pixi.min.mjs', P = await import(module);
  if (P.VERSION !== '8.23.0') throw new Error('Unexpected PixiJS ' + P.VERSION);
  // PixiJS 8.23 WebGPU samples both uMaskTexture and uTexture with the filter input's sampler.
  // Match nearest sampling on the pooled filter input as well as on the mask itself.
  const pool = P.TexturePool.textureOptions;
  const previous = pool.scaleMode;
  pool.scaleMode = 'nearest';
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  const context = backend === 'webgl2' ? canvas.getContext('webgl2',
    { alpha: true, premultipliedAlpha: true, antialias: false, stencil: true, powerPreference: 'high-performance' }) : undefined;
  if (context === null) throw new Error('Missing WebGL 2');
  await renderer.init({ canvas, context, width, height, resolution: 1, antialias: false, backgroundAlpha: 0, powerPreference: 'high-performance' });
  const texture = (resource: Uint8Array, width: number, height: number) => new P.Texture({ source: new P.BufferImageSource({
    resource, width, height, format: 'rgba8unorm', scaleMode: 'nearest',
  }) });
  const scene = new P.Container(), nested = scene.addChild(new P.Container()).addChild(new P.Container());
  nested.position.set(8, 4);
  const solid = texture(white, 1, 1), alpha = texture(pixels, maskWidth, maskHeight);
  nested.addChild(new P.Sprite({ ...bar, texture: solid }));
  const chars = Object.fromEntries(glyphs.map(({ id, xoffset, yoffset, xadvance, ...glyph }) => {
    const letter = String.fromCharCode(id);
    return [letter, { ...glyph, id, letter, xOffset: xoffset, yOffset: yoffset, xAdvance: xadvance }];
  }));
  const font = new P.BitmapFont({ data: { fontFamily: fontName, fontSize: labelSize, lineHeight: labelSize,
    baseLineOffset: 0, pages: [{ id: 0, file: 'digits' }], chars }, textures: [texture(fontPixels(), fontWidth, fontHeight)] });
  P.Cache.set(fontName + '-bitmap', font);
  scene.addChild(new P.BitmapText({ ...digits, style: { fontFamily: fontName, fontSize: labelSize, fill: 0xffffff } }));
  const target = P.RenderTexture.create({ width, height, resolution: 1, scaleMode: 'nearest', antialias: false });
  renderer.render({ container: scene, target, clear: true, clearColor: [0, 0, 0, 0] });
  return {
    async setup(sprite: boolean, inverse: boolean) {
      const final = new P.Container(), display = final.addChild(new P.Sprite({ texture: target }));
      const mask = final.addChild(sprite ? new P.Sprite({ texture: alpha, width: size, height: size })
        : new P.Graphics().rect(0, 0, size, size).fill(0xffffff));
      mask.y = 8;
      display.setMask({ mask, inverse, channel: 'alpha' });
      return {
        draw(phase: number) {
          mask.x = centre(phase) - size / 2;
          renderer.render(final);
        },
        close() { final.destroy({ children: true }); },
      };
    },
    close() {
      scene.destroy({ children: true });
      solid.destroy(true);
      alpha.destroy(true);
      target.destroy(true);
      P.Cache.remove(fontName + '-bitmap');
      font.destroy();
      renderer.destroy();
      if (previous === undefined) delete pool.scaleMode;
      else pool.scaleMode = previous;
    },
  };
}
