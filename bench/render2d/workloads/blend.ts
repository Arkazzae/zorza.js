import { createEngine2D, type Color2D, type Sprite2D } from '../../../src/2d/index.ts';
import type { Fixture, Inputs } from './setup.ts';

const tints: readonly Color2D[] = [[0.8, 0.2, 0.1, 0.6], [0.2, 0.7, 0.1, 0.4], [0.5, 0.4, 0.8, 0.5]];
const modes = ['alpha', 'add', 'multiply'] as const;
const TILE = 4;
const ATLAS_COLORS = [[255, 255, 255], [205, 235, 186], [176, 204, 245], [245, 188, 166]] as const;

// The 0.6.0 engine keeps its handle API: a sprite is a number, moved through its scene.
interface SpriteScene060 {
  addSprite(options: { texture: unknown; width: number; height: number; layer: number; tint: Color2D; blend?: string }): number;
  setSpriteRegion(handle: number, x: number, y: number, width: number, height: number): void;
  setSpritePose(handle: number, x: number, y: number): void;
}

function atlasColor(cell: number, frame: number): number {
  return cell === 0 ? 0 : (cell + frame) % ATLAS_COLORS.length;
}

function linear(byte: number): number {
  const x = byte / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

function expectedChannel(color: number, channel: number, layered: boolean, mixed: boolean): number {
  const a = color * tints[0][channel] * tints[0][3];
  if (!layered) return srgb(a);
  const b = color * tints[1][channel] * tints[1][3];
  const c = color * tints[2][channel] * tints[2][3];
  return srgb(mixed ? (a + b) * (1 - tints[2][3] + c) : (a * (1 - tints[1][3]) + b) * (1 - tints[2][3]) + c);
}

function srgb(linear: number): number {
  return Math.round(255 * (linear < 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055));
}

export async function blend({ canvas, backend, mode, width, height, scene: id }: Inputs): Promise<Fixture> {
  const count = id.endsWith('10000') ? 10_000 : 1000;
  const layered = id.startsWith('blend-mixed'), mixed = mode === 'mixed';
  const cells = layered ? Math.ceil(count / 3) : count;
  const columns = Math.ceil(Math.sqrt(cells * width / height));
  const size = Math.min(Math.floor((width - 16) / columns), Math.floor((height - 16) / Math.ceil(cells / columns)));
  const side = size - 2;
  const legacy = './v060/src/2d/index.js';
  const create = mode === 'alpha060' ? (await import(legacy) as { createEngine2D: typeof createEngine2D }).createEngine2D : createEngine2D;
  const engine = await create(canvas, { backend, onError: message => { throw new Error(message); } });
  engine.resize(width, height);
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: count, blendModes: mixed ? ['add', 'multiply'] : undefined });
  // The 0.6.0 engine has no scene.ready; awaiting undefined is a no-op there.
  await scene.ready;
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const atlasWidth = TILE * ATLAS_COLORS.length, data = new Uint8Array(atlasWidth * TILE * 4);
  for (let i = 0; i < atlasWidth * TILE; i++) {
    data.set(ATLAS_COLORS[Math.floor((i % atlasWidth) / TILE)], i * 4);
    data[i * 4 + 3] = 255;
  }
  const texture = engine.createTexture({ width: atlasWidth, height: TILE, data });
  const legacy060 = mode === 'alpha060' ? scene as unknown as SpriteScene060 : null;
  const handles = new Uint32Array(legacy060 ? count : 0), sprites: Sprite2D[] = [];
  for (let i = 0; i < count; i++) {
    const layer = layered ? i % 3 : 0, [r, g, b, alpha] = tints[layer], blend = mixed ? modes[layer] : undefined;
    if (legacy060) handles[i] = legacy060.addSprite({ texture, width: side, height: side, layer, tint: tints[layer], blend });
    else sprites.push(scene.addSprite({ texture, width: side, height: side, layer, tint: [r, g, b], alpha, blend }));
  }
  // One region object, rewritten per sprite: the scene reads it at the write, so the draw loop allocates nothing.
  const region = { x: 0, y: 0, width: TILE, height: TILE };
  return { backend: engine.backend, metrics() {
    return { items: count, drawCalls: engine.stats.drawCalls, lateCompiles: engine.stats.lateCompiles, gpuErrors: engine.stats.gpuErrors };
  }, verify(pixels, frame) {
    for (const cell of [0, 3, 5, cells - 2]) {
      const x = 8 + (cell % columns) * size + (frame & 1), y = 8 + Math.floor(cell / columns) * size;
      const offset = (y * width + x) * 4, color = ATLAS_COLORS[atlasColor(cell, frame)];
      for (let c = 0; c < 3; c++) {
        const expected = expectedChannel(linear(color[c]), c, layered, mixed);
        if (Math.abs(pixels[offset + c] - expected) > 2) throw new Error(`atlas blend probe differs at ${x},${y} in channel ${c} for ${mode}`);
      }
    }
  }, draw(frame) {
    const move = frame & 1;
    if (legacy060) {
      for (let i = 0; i < handles.length; i++) {
        const cell = layered ? Math.floor(i / 3) : i;
        legacy060.setSpriteRegion(handles[i], atlasColor(cell, frame) * TILE, 0, TILE, TILE);
        legacy060.setSpritePose(handles[i], 8 + (cell % columns) * size + move, 8 + Math.floor(cell / columns) * size);
      }
    } else {
      for (let i = 0; i < sprites.length; i++) {
        const cell = layered ? Math.floor(i / 3) : i, sprite = sprites[i];
        region.x = atlasColor(cell, frame) * TILE;
        sprite.region = region;
        sprite.x = 8 + (cell % columns) * size + move;
        sprite.y = 8 + Math.floor(cell / columns) * size;
      }
    }
    engine.render(scene, camera);
  } };
}
