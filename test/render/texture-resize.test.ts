// TextureOptions.resize: false keeps a picture and block-compressed levels at their own size past the tier's texture
// size, and past the device's limit shrinks them with one warning that names the texture.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import { blockLevelBytes } from '../../src/gpu/block-formats.ts';
import { decodeTextures } from '../../src/render/texture-decode.ts';
import { textureSourceKind } from '../../src/render/texture-sources.ts';
import type { ResolvedTexture } from '../../src/render/content-defaults.ts';
import type { CompressedLevels } from '../../src/scene-contract/content-types.ts';

const pixels = (name: string, side: number, extra: object = {}): ResolvedTexture =>
  ({ name, usage: 'orm', colorSpace: 'linear', image: { width: side, height: side, data: new Uint8Array(side * side * 4) }, ...extra }) as ResolvedTexture;

/** createImageBitmap stubbed to report the size it is asked for, and the warnings of `run`. */
async function stubbed<T>(run: () => Promise<T>): Promise<{ out: T; warned: string[] }> {
  const g = globalThis as Record<string, unknown>, saved = [g.ImageData, g.createImageBitmap], warn = console.warn;
  const warned: string[] = [];
  g.ImageData = class { width: number; height: number; constructor(_: unknown, w: number, h: number) { this.width = w; this.height = h; } };
  g.createImageBitmap = (s: { width: number; height: number }, o: ImageBitmapOptions = {}) =>
    Promise.resolve({ width: o.resizeWidth ?? s.width, height: o.resizeHeight ?? s.height, close() {} });
  console.warn = (m: string) => { warned.push(m); };
  try {
    return { out: await run(), warned };
  } finally {
    [g.ImageData, g.createImageBitmap] = saved;
    console.warn = warn;
  }
}

const sides = (sources: readonly unknown[]): number[] => sources.map((s) => (s as { width: number }).width);

test('a picture with resize false keeps its size past the tier and is shrunk only past the device, naming it', async () => {
  const descs = [pixels('photo', 16), pixels('atlas', 16, { resize: false }), pixels('huge', 64, { resize: false })];
  const { out, warned } = await stubbed(() => decodeTextures(descs, 8, 32, null));
  assert.deepEqual(sides(out.sources), [8, 16, 32]);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /texture huge is past this device's 32 texels a side/);
});

test('block-compressed levels with resize false keep the levels the device takes', async () => {
  const levels = (name: string, side: number, resize?: boolean): ResolvedTexture => {
    const chain: CompressedLevels = {
      format: 'bc7-rgba-unorm', width: side, height: side,
      levels: Array.from({ length: Math.log2(side) - 1 }, (_, i) => new Uint8Array(blockLevelBytes('bc7-rgba-unorm', side >> i, side >> i))),
    };
    return { name, usage: 'orm', colorSpace: 'linear', compressed: chain, resize } as unknown as ResolvedTexture;
  };
  const { fitCompressedLevels } = await import('../../src/gpu/block-formats.ts');
  const kit = { check: () => {}, format: (): GPUTextureFormat => 'bc7-rgba-unorm', fit: (t: ResolvedTexture, max: number) => fitCompressedLevels(t.compressed!, max) };
  const { out, warned } = await stubbed(() => decodeTextures([levels('tier', 16), levels('map', 16, false), levels('big', 64, false)], 8, 32, kit));
  assert.deepEqual(sides(out.sources), [8, 16, 32]);
  assert.deepEqual(warned.map((w) => w.match(/texture (\w+)/)![1]), ['big']);
});

test('resize is a boolean', () => {
  assert.throws(() => textureSourceKind(pixels('a', 4, { resize: 0 })), (e: Error) => e instanceof EngineError && /resize must be true or false/.test(e.message));
});
