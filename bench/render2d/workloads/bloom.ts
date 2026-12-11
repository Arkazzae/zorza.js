import { createEngine2D } from '../../../src/2d/index.ts';
import { readCanvas } from '../../../examples/lifecycle/harness.ts';
import { pixi, type Fixture, type Inputs } from './setup.ts';

// HDR bloom takes only light above display white, so the hot tiles (linear red 0.2 to 0.54) are lifted past it.
const EMISSION = 4;

function linear(srgb: number): number {
  const x = srgb / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

function encode(linear: number): number {
  const x = Math.min(linear, 1);
  return Math.round(255 * (x < 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
}

export async function bloom(inputs: Inputs): Promise<Fixture> {
  const { canvas, backend, mode, width, height, match } = inputs;
  const pixels = new Uint8Array(width * height * 4);
  const x0 = Math.floor(width / 4), x1 = width - x0;
  const y0 = Math.floor(height / 4), y1 = height - y0;
  const span = Math.floor(width / 55);
  const board = mode === 'pixi' ? new Uint8Array(pixels.length) : pixels;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const hot = y >= y0 && y < y1 && x >= x0 && x < x1;
      const tile = (Math.floor(x / span) + Math.floor(y / span)) % 5;
      const ramp = Math.floor(4 * (x - x0) / (x1 - x0));
      if (hot && tile < 2) {
        pixels[o] = 125 + 23 * ramp; pixels[o + 1] = 39 + 15 * tile; pixels[o + 2] = 22;
      }
      pixels[o + 3] = 255;
      if (board !== pixels) {
        for (let c = 0; c < 3; c++) board[o + c] = encode(linear(pixels[o + c]) * (1 + EMISSION));
        board[o + 3] = 255;
      }
    }
  }

  // Mean display-luma gain in the unlit band just outside the original source.
  function gain(frame: Uint8ClampedArray): number {
    let count = 0, luma = 0;
    for (let y = y0 - span * 2; y < y1 + span * 2; y++) {
      for (let x = x0 - span * 2; x < x1 + span * 2; x++) {
        if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
        const i = (y * width + x) * 4;
        luma += 0.2126 * frame[i] + 0.7152 * frame[i + 1] + 0.0722 * frame[i + 2];
        count++;
      }
    }
    return luma / count;
  }

  if (mode === 'pixi') {
    if (match === undefined || !Number.isFinite(match) || match <= 0) throw new Error('PixiJS requires a measured native luma gain');
    const { module, renderer } = await pixi(inputs, true);
    const { AdvancedBloomFilter, BufferImageSource, Container, Rectangle, Sprite, Texture, TexturePool } = module;
    const source = new BufferImageSource({ resource: board, width, height, format: 'rgba8unorm', scaleMode: 'nearest' });
    const scene = new Container();
    const sprite = new Sprite(new Texture({ source }));
    scene.addChild(sprite);
    const filter = new AdvancedBloomFilter({ threshold: 0.1, bloomScale: 1, blur: 20 * width / 448, quality: 4 });
    scene.filterArea = new Rectangle(0, 0, width, height);
    const original = TexturePool.createTexture;
    const allocations = new Map<number, number>();
    TexturePool.createTexture = function (...args: unknown[]) {
      const texture = original.apply(this, args);
      const { pixelWidth, pixelHeight, format, antialias, uid } = texture.source;
      if (!/^(rgba8|bgra8)unorm(-srgb)?$/.test(format) || antialias) throw new Error(`unaccounted PixiJS bloom texture ${format}`);
      allocations.set(uid, pixelWidth * pixelHeight * 4);
      return texture;
    };
    function paint(): void { renderer.render(scene); }
    return {
      backend, gain, draw: paint,
      setBloomEnabled(enabled) { scene.filters = enabled ? [filter] : []; },
      async prepare() {
        paint();
        scene.filters = [filter];
        let low = 0, high = 16;
        for (let i = 0; i < 13; i++) {
          filter.bloomScale = (low + high) / 2;
          paint();
          if (gain(readCanvas(canvas)) > match!) high = filter.bloomScale;
          else low = filter.bloomScale;
        }
        filter.bloomScale = (low + high) / 2;
        paint();
      },
      verify(image) {
        const observed = gain(image);
        if (Math.abs(observed - match) > Math.max(0.5, match * 0.05)) {
          throw new Error(`PixiJS bloom gain ${observed} did not match ${match}`);
        }
      },
      targetBytes() { return [...allocations.values()].reduce((sum, bytes) => sum + bytes, 0); },
      metrics() { return { filter: 'AdvancedBloomFilter', bloomScale: filter.bloomScale, blur: filter.blur, quality: filter.quality }; },
    };
  }
  const engine = await createEngine2D(canvas, { backend, bloom: { strength: 0 }, onError: message => { throw new Error(message); } });
  engine.resize(width, height);
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 1, emission: true });
  await scene.ready;
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const texture = engine.createTexture({ width, height, data: pixels });
  scene.addSprite({ texture, emission: EMISSION });
  let beforeBloom = 0;
  return {
    backend: engine.backend, gain,
    setBloomEnabled(enabled) { engine.setBloom(enabled ? 0.4 : 0, 0.7); },
    async prepare() {
      engine.render(scene, camera);
      beforeBloom = engine.stats.targetBytes;
      engine.setBloom(0.4, 0.7);
    },
    draw() { engine.render(scene, camera); },
    targetBytes() { return engine.stats.targetBytes - beforeBloom; },
    metrics() { return { storageMode: engine.bloomMode, lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors }; },
  };
}
