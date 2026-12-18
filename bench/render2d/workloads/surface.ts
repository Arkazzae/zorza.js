import { createChunkedSurface, createColorMap, createEngine2D } from '../../../src/2d/index.ts';
import type { Fixture, Inputs } from './setup.ts';

const CHANGED_ROWS = 252, TILE_SIZE = 16;
const PALETTE = Uint8Array.of(17, 26, 34, 255, 215, 187, 105, 255, 236, 83, 55, 255, 51, 117, 129, 255);

const PATCH_WIDTH = 40, PATCH_HEIGHT = 32, PATCH_Y = 128;

function patchX(frame: number): number {
  const phase = frame % 64;
  return 32 + Math.min(phase, 64 - phase) * 3;
}

export async function plane({ canvas, backend, mode, width, height, scene: workload }: Inputs): Promise<Fixture> {
  const patch = workload === 'chunks-patch';
  const values = new Uint8Array(width * height * 2);
  let prevX = patchX(0), left = 0, right = width;
  const top = patch ? PATCH_Y : 0, bottom = patch ? PATCH_Y + PATCH_HEIGHT : CHANGED_ROWS;
  function colorAt(x: number, y: number, frame: number, x0: number): number {
    const changed = patch ? x >= x0 && x < x0 + PATCH_WIDTH && y >= top && y < bottom : y < bottom;
    return changed ? (x * 7 + y * 11 + frame) & 3 : (x * 3 + y * 17) & 3;
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) values[(y * width + x) * 2] = colorAt(x, y, 0, prevX);
  function bounds(frame: number): number {
    const x = patchX(frame);
    if (patch) {
      left = Math.min(prevX, x);
      right = Math.max(prevX, x) + PATCH_WIDTH;
      prevX = x;
    }
    return x;
  }
  function verify(pixels: Uint8ClampedArray, frame: number): void {
    const x0 = patchX(frame);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const color = colorAt(x, y, frame, x0) * 4, offset = (y * width + x) * 4;
        for (let channel = 0; channel < 4; channel++) {
          if (pixels[offset + channel] !== PALETTE[color + channel]) throw new Error(`board differs at ${x},${y}`);
        }
      }
    }
  }
  // Profile in a separate window so clock reads do not change the timed draw lane.
  const phases = { samples: 0, writeCells: 0, markDirty: 0, upload: 0, draw: 0 };
  function profileClock(enabled: boolean): number { return enabled ? performance.now() : 0; }
  function finishProfile(enabled: boolean, start: number, wrote: number, marked: number, uploaded: number): void {
    if (!enabled) return;
    phases.samples++;
    phases.writeCells += wrote - start;
    phases.markDirty += marked - wrote;
    phases.upload += uploaded - marked;
    phases.draw += performance.now() - uploaded;
  }
  if (mode === 'canvas2d') {
    const context = canvas.getContext('2d', { alpha: false })!;
    const image = new ImageData(width, height), colors = new Uint32Array(PALETTE.buffer), packed = new Uint32Array(image.data.buffer);
    for (let i = 0; i < packed.length; i++) packed[i] = colors[values[i * 2]];
    context.putImageData(image, 0, 0);
    function paint(frame: number, profile = false): void {
      const start = profileClock(profile), x0 = bounds(frame);
      for (let y = top; y < bottom; y++) {
        const start = y * width;
        for (let x = left; x < right; x++) packed[start + x] = colors[colorAt(x, y, frame, x0)];
      }
      const wrote = profileClock(profile);
      context.putImageData(image, 0, 0, left, top, right - left, bottom - top);
      finishProfile(profile, start, wrote, wrote, wrote);
    }
    return { backend: 'canvas2d', verify, draw: paint, profile: frame => paint(frame, true),
      metrics: () => ({ phaseTotalsMs: phases }) };
  }
  const engine = await createEngine2D(canvas, { backend, onError: message => { throw new Error(message); } });
  engine.resize(width, height);
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 1, colorMaps: ['rg8'] });
  await scene.ready;
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const palette = engine.createTexture({ width: 4, height: 1, data: PALETTE });
  const colorMap = createColorMap({ palette, mode: 'index' });
  const surface = mode === 'chunks'
    ? createChunkedSurface(scene, { width, height, tileSize: TILE_SIZE, format: 'rg8', data: values, colorMap }) : null;
  const texture = surface ? null : engine.createTexture({ width, height, format: 'rg8', data: values });
  if (texture) scene.addSprite({ texture, colorMap });
  let uploadBytes = 0, maxUploadBytes = 0;
  function paint(frame: number, profile = false): void {
    const start = profileClock(profile), x0 = bounds(frame);
    for (let y = top; y < bottom; y++) {
      const row = y * width;
      for (let x = left; x < right; x++) values[(row + x) * 2] = colorAt(x, y, frame, x0);
    }
    const wrote = profileClock(profile);
    surface?.markDirty(left, top, right - left, bottom - top);
    const marked = profileClock(profile);
    if (surface) surface.flush();
    else engine.writeTexture(texture!, values);
    const uploaded = profileClock(profile);
    engine.render(scene, camera);
    finishProfile(profile, start, wrote, marked, uploaded);
    uploadBytes = engine.stats.textureUploadBytes;
    const tileWidth = Math.min(width, Math.ceil(right / TILE_SIZE) * TILE_SIZE) - Math.floor(left / TILE_SIZE) * TILE_SIZE;
    const tileHeight = Math.min(height, Math.ceil(bottom / TILE_SIZE) * TILE_SIZE) - Math.floor(top / TILE_SIZE) * TILE_SIZE;
    const expected = surface ? tileWidth * tileHeight * 2 : values.byteLength;
    if (uploadBytes !== expected) throw new Error(`reported upload ${uploadBytes} bytes, expected ${expected}`);
    maxUploadBytes = Math.max(uploadBytes, maxUploadBytes);
  }
  return { backend: engine.backend, verify, prepare: async () => { engine.render(scene, camera); },
    draw: paint, profile: frame => paint(frame, true), metrics() {
      return { uploadBytes, maxUploadBytes, phaseTotalsMs: phases, lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors };
    } };
}
