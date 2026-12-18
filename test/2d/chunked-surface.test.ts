import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildChunkedSurface } from '../../src/2d/chunked-surface.ts';
import { createColorMap } from '../../src/2d/color-map-object.ts';
import type { PixelLayout2D } from '../../src/2d/engine.ts';
import type { Region2D, SpriteOptions2D, Texture2D } from '../../src/2d/scene.ts';
import type { Sprite2D } from '../../src/2d/sprite-objects.ts';
import type { Pixels2D } from '../../src/2d/texture-formats.ts';

function fixture() {
  const textures = new Set<Texture2D>();
  const sprites = new Map<number, SpriteOptions2D>();
  const writes: { texture: Texture2D; region: Region2D; data: Pixels2D; layout: PixelLayout2D }[] = [];
  let serial = 0, rejectUpload = false;
  const engine = {
    createTexture(texture: Texture2D) { textures.add(texture); return texture; },
    destroyTexture(texture: Texture2D) { assert.ok(textures.delete(texture)); },
    writeTextureRegion(texture: Texture2D, region: Region2D, data: Pixels2D, layout: PixelLayout2D) {
      if (rejectUpload) throw new Error('injected upload failure');
      writes.push({ texture, region: { ...region }, data, layout: { ...layout } });
    },
  };
  // A sprite is a stand-in that removes its own options: the surface only adds pages and removes them.
  const scene = {
    destroyed: false,
    addSprite(options: SpriteOptions2D): Sprite2D {
      const id = ++serial;
      sprites.set(id, options);
      return { remove() { assert.ok(sprites.delete(id)); } } as unknown as Sprite2D;
    },
  };
  return { engine, scene, textures, sprites, writes, rejectUploads: (value: boolean) => { rejectUpload = value; } };
}

test('chunked surfaces coalesce only adjacent dirty tiles with clipped edge runs', () => {
  const { engine, scene, textures, sprites, writes, rejectUploads } = fixture();
  const surface = buildChunkedSurface(engine, scene, { width: 13, height: 7, tileSize: 4, pageLimit: 9 }, 64, () => false);
  assert.equal(surface.pageCount, 2);
  assert.deepEqual([...textures].map(({ width, height }) => [width, height]), [[8, 7], [5, 7]]);
  assert.deepEqual([...sprites.values()].map(({ x, y }) => [x, y]), [[0, 0], [8, 0]]);

  surface.markDirty(3, 0, 2, 1);
  surface.markDirty(3, 0, 2, 1);
  surface.markDirty(12, 6, 1, 1);
  surface.markDirty(1, 1, 0, 1);
  rejectUploads(true);
  assert.throws(() => surface.flush(), /injected upload failure/);
  rejectUploads(false);
  assert.equal(surface.flush(), 8 * 4 * 4 + 1 * 3 * 4);
  assert.deepEqual(writes.map(({ region, layout }) => [region, layout]), [
    [{ x: 0, y: 0, width: 8, height: 4 }, { offset: 0, bytesPerRow: 52 }],
    [{ x: 4, y: 4, width: 1, height: 3 }, { offset: 256, bytesPerRow: 52 }],
  ]);
  assert.equal(writes[1].data, surface.data);
  assert.equal(surface.flush(), 0);
  assert.throws(() => surface.markDirty(12, 7, 2, 1), /outside the surface/);
  surface.destroy();
  surface.destroy();
  assert.equal(textures.size + sprites.size, 0);
  assert.throws(() => surface.flush(), /destroyed/);
});

test('chunked surfaces roll back pages if the scene reaches its sprite capacity', () => {
  const { engine, scene, textures, sprites } = fixture();
  const addSprite = scene.addSprite;
  scene.addSprite = options => {
    if (sprites.size >= 1) throw new Error('sprite capacity');
    return addSprite(options);
  };
  assert.throws(() => buildChunkedSurface(engine, scene, { width: 64, height: 64, tileSize: 16 },
    32, () => false), /sprite capacity/);
  assert.equal(textures.size + sprites.size, 0);
});

test('chunked data pages keep byte offsets aligned and retain the supplied array', () => {
  const formats = [
    { format: 'r8', data: new Uint8Array(32), bytes: 1 },
    { format: 'rg8', data: new Uint8Array(64), bytes: 2 },
    { format: 'r16uint', data: new Uint16Array(32), bytes: 2 },
    { format: 'r32float', data: new Float32Array(32), bytes: 4 },
  ] as const;
  for (const { format, data, bytes } of formats) {
    const { engine, scene, writes } = fixture();
    const palette = { width: 16, height: 1 };
    const surface = buildChunkedSurface(engine, scene, {
      format, data, width: 8, height: 4, tileSize: 2, colorMap: createColorMap({ palette, mode: 'range', min: 0, max: 1 }),
    }, 4, () => false);
    assert.equal(surface.pageCount, 2);
    assert.deepEqual(writes.map(({ data, layout }) => [data, layout]), [
      [surface.data, { offset: 0, bytesPerRow: 8 * bytes }], [surface.data, { offset: 4 * bytes, bytesPerRow: 8 * bytes }],
    ]);
    writes.length = 0;
    surface.markDirty(7, 3, 1, 1);
    assert.equal(surface.flush(), 4 * bytes);
    assert.deepEqual(writes[0].layout, { offset: 22 * bytes, bytesPerRow: 8 * bytes });
  }
});
