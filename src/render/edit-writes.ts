// Rectangles written to editable textures on WebGPU (RFC 22 writeTextures). An editable texture is RGBA8 at its
// image's size on every tier (texture-decode.ts decodeTextures), so a rectangle the ledger checked against the image lies
// in the texture's base level as given. Prepare finds each write's texture and checks it takes the rectangle; a write
// to a texture the same edit adds goes at once, as nothing samples that texture before the publish point. The others
// go at the publish point, between frames, in the order they were staged: the base-level rectangles first (one
// queue.writeTexture each, rows tightly packed, so no alignment pads them), then, in one submission, the mip texels
// each rectangle changed (refreshMipRegion). The last submitted frame sampled the old texels and the
// next samples the new; a failed edit wrote nothing to a live texture. EditReport.uploadBytes counts the base-level
// bytes; the mip work is GPU work, counted apart (texels drawn again per level).

import { EngineError, fail } from '../core/assert.ts';
import type { MipGenerator } from '../gpu/mipmaps.ts';
import { mipRegions } from '../gpu/mip-regions.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import type { ResolvedTexture } from './content-defaults.ts';
import type { Renderer, RenderScene } from './renderer.ts';

/** A rectangle to write: `data` (width × height × 4 bytes, rows tightly packed) at (x, y) of `texture`'s base level. */
export interface TextureWrite {
  readonly texture: GPUTexture;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** The writes of a plan: those that go at the publish point, their base-level bytes and the mip texels they refresh. */
export interface PreparedWrites {
  readonly live: readonly TextureWrite[];
  readonly bytes: number;
  readonly mipTexels: number;
}

const WRITABLE: ReadonlySet<GPUTextureFormat> = new Set(['rgba8unorm', 'rgba8unorm-srgb']);

/**
 * Checks `plan`'s writes against their textures (`added`: the textures this edit adds, uploaded), writes those to added
 * textures now, and returns the rest for the publish point. Refuses a write it cannot apply, by name.
 */
export function prepareTextureWrites(
  r: Renderer, scene: RenderScene, plan: EditPlan,
  added: readonly { readonly index: number; readonly texture: GPUTexture; readonly desc: ResolvedTexture }[],
): PreparedWrites {
  const live: TextureWrite[] = [], early: TextureWrite[] = [];
  let bytes = 0, mipTexels = 0;
  for (const w of plan.writeTextures) {
    const fresh = added.find((a) => a.index === w.texture);
    const texture = fresh?.texture ?? scene.textures[w.texture];
    const desc = fresh?.desc ?? scene.edits?.textures[w.texture];
    const where = `scene edit: writeTextureRegion: texture ${w.texture} (${desc?.name ?? 'not in the scene'})`;
    if (texture === undefined) fail(`${where} is not in the scene`);
    if (!WRITABLE.has(texture.format)) fail(`${where} is ${texture.format}, not RGBA8; only an editable texture's RGBA8 texels take written rectangles`);
    if (w.x + w.width > texture.width || w.y + w.height > texture.height) {
      fail(`${where}: the rectangle ${w.width} × ${w.height} at (${w.x}, ${w.y}) does not lie inside its ${texture.width} × ${texture.height} texels`);
    }
    const write = { texture, x: w.x, y: w.y, width: w.width, height: w.height, data: w.data };
    (fresh !== undefined ? early : live).push(write);
    bytes += w.data.byteLength;
    mipTexels += refreshedTexels(texture, w.x, w.y, w.width, w.height);
  }
  if (early.length > 0) writeRectangles(r, early);
  return { live, bytes, mipTexels };
}

/** Writes the rectangles in order, then refreshes the mip texels each changed, in one submission. */
export function writeRectangles(r: Renderer, writes: readonly TextureWrite[]): void {
  if (writes.length === 0) return;
  for (const w of writes) {
    r.device.queue.writeTexture({ texture: w.texture, origin: { x: w.x, y: w.y } }, w.data as Uint8Array<ArrayBuffer>,
      { bytesPerRow: w.width * 4, rowsPerImage: w.height }, { width: w.width, height: w.height });
  }
  const withMips = writes.filter((w) => w.texture.mipLevelCount > 1);
  if (withMips.length === 0) return;
  const encoder = r.device.createCommandEncoder({ label: 'scene edit: mip regions' });
  for (const w of withMips) refreshMipRegion(r.mips, w.texture, encoder, w.x, w.y, w.width, w.height);
  r.device.queue.submit([encoder.finish()]);
}

/** The texels refreshMipRegion draws again, over levels 1 and up, for a rectangle written at (x, y). */
function refreshedTexels(texture: GPUTexture, x: number, y: number, width: number, height: number): number {
  if (texture.mipLevelCount < 2) return 0;
  const regions = mipRegions(texture.width, texture.height, texture.mipLevelCount, x, y, width, height);
  let texels = 0;
  for (let level = 1; level < texture.mipLevelCount; level++) {
    const k = level * 4;
    texels += (regions[k + 2] - regions[k]) * (regions[k + 3] - regions[k + 1]);
  }
  return texels;
}

/**
 * Refreshes the mip texels that a write of w × h texels at (x, y) of level 0 changed (mip-regions.ts), in layer 0: each
 * level's region is drawn again under a scissor and the rest of the level is kept. For scene edits that write a
 * rectangle to a texture; it allocates views and bind groups, as an edit may.
 */
function refreshMipRegion(gen: MipGenerator, texture: GPUTexture, encoder: GPUCommandEncoder, x: number, y: number, w: number, h: number): void {
  const pipeline = gen.pipelines.get(texture.format);
  if (!pipeline) throw new EngineError(`no mip pipeline for ${texture.format}`);
  const regions = mipRegions(texture.width, texture.height, texture.mipLevelCount, x, y, w, h);
  for (let level = 1; level < texture.mipLevelCount; level++) {
    const r = level * 4;
    const src = texture.createView({ dimension: '2d', baseMipLevel: level - 1, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 1 });
    const dst = texture.createView({ dimension: '2d', baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 1 });
    const bindGroup = gen.device.createBindGroup({
      layout: gen.layout,
      entries: [{ binding: 0, resource: src }, { binding: 1, resource: gen.sampler }],
    });
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: dst, loadOp: 'load', storeOp: 'store' }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setScissorRect(regions[r], regions[r + 1], regions[r + 2] - regions[r], regions[r + 3] - regions[r + 1]);
    pass.draw(3);
    pass.end();
  }
}
