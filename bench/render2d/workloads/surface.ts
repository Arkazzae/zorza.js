import { createEngine2D } from '../../../src/2d/index.ts';
import type { Fixture, Inputs } from './setup.ts';

const CHANGED_ROWS = 252;
const PALETTE = Uint8Array.of(17, 26, 34, 255, 215, 187, 105, 255, 236, 83, 55, 255, 51, 117, 129, 255);

function cell(x: number, y: number, frame: number): number {
  return y < CHANGED_ROWS ? (x * 7 + y * 11 + frame) & 3 : (x * 3 + y * 17) & 3;
}

export async function plane({ canvas, backend, mode, width, height }: Inputs): Promise<Fixture> {
  const count = width * height, active = width * CHANGED_ROWS;
  const values = new Uint8Array(count * 2);
  for (let i = active; i < count; i++) values[i * 2] = cell(i % width, Math.floor(i / width), 0);
  function mutate(frame: number): void {
    for (let y = 0; y < CHANGED_ROWS; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) values[(row + x) * 2] = cell(x, y, frame);
    }
  }
  function verify(pixels: Uint8ClampedArray, frame: number): void {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const color = cell(x, y, frame) * 4, offset = (y * width + x) * 4;
        for (let channel = 0; channel < 4; channel++) {
          if (pixels[offset + channel] !== PALETTE[color + channel]) throw new Error(`half-settled board differs at ${x},${y}`);
        }
      }
    }
  }
  if (mode === 'canvas2d') {
    const context = canvas.getContext('2d', { alpha: false })!;
    const image = new ImageData(width, height), colors = new Uint32Array(PALETTE.buffer), packed = new Uint32Array(image.data.buffer);
    for (let i = active; i < count; i++) packed[i] = colors[values[i * 2]];
    context.putImageData(image, 0, 0);
    return { backend: 'canvas2d', verify, draw(frame) {
      for (let y = 0; y < CHANGED_ROWS; y++) {
        const start = y * width;
        for (let x = 0; x < width; x++) packed[start + x] = colors[cell(x, y, frame)];
      }
      context.putImageData(image, 0, 0, 0, 0, width, CHANGED_ROWS);
    } };
  }
  const engine = await createEngine2D(canvas, { backend, onError: message => { throw new Error(message); } });
  engine.resize(width, height);
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 1 });
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const palette = engine.createTexture({ width: 4, height: 1, data: PALETTE });
  const colorMap = { palette, mode: 'index' } as const;
  const surface = mode === 'chunks'
    ? engine.createChunkedSurface(scene, { width, height, tileSize: 16, format: 'rg8', data: values, colorMap }) : null;
  const texture = surface ? null : engine.createTexture({ width, height, format: 'rg8', data: values });
  if (texture) scene.addSprite({ texture, colorMap });
  let uploadBytes = 0;
  return { backend: engine.backend, verify, metrics() {
    return { uploadBytes, lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors };
  }, draw(frame) {
    mutate(frame);
    if (surface) {
      surface.markDirty(0, 0, width, CHANGED_ROWS);
      surface.flush();
    } else engine.writeTexture(texture!, values);
    engine.render(scene, camera);
    uploadBytes = engine.stats.textureUploadBytes;
  } };
}
