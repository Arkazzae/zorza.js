// What a scene declares beyond the stock items, loaded by engine.ts once a scene declares one: batches that bind up
// to 16 or 32 textures (SceneOptions2D.batchTextures). The scene keeps its items and their painter order (scene.ts); for a
// scene with features, prepare() here replaces its gather. It writes the same batch tables, plus a word per drawn quad
// (its texture's slot in the batch) and the textures each batch binds. A scene that declares nothing never loads this.

import { GlyphRegion } from './glyph-layout.ts';
import { MAP_FLOAT, MAP_UINT } from './color-map.ts';
import type { Renderer2D, SceneStyles2D } from './renderer.ts';
import { QUAD_BYTES, type DrawScene, type TextureRecord } from './scene.ts';
import type { ColorMapRecord } from './color-map.ts';
import type { SpriteHookRecord } from './sprite-hook-record.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';
import type { GlVariants2D } from './variants-gl.ts';

/** Targets, hooks and bloom request the same module at engine creation that a styled scene can request later.
 * Share a pending load across concurrent scenes. A subsequent declaration can retry a failed load. */
export function loadGlVariants(base: GlBase2D, startup: Promise<void>[] = []): Promise<GlVariants2D> {
  if (!base.loading) {
    base.loading = base.load().then(async module => {
      base.checkActive();
      return base.variants = await module.createGlVariants2D(base, startup);
    });
    base.loading.catch(() => { base.loading = undefined; });
  }
  return base.loading;
}

/** Blend modes alone need only GL state. Already loaded variants start compilation synchronously. */
async function prepareGlStyles(base: GlBase2D, styles: SceneStyles2D): Promise<void> {
  if (styles.emission || styles.shapeBlends || styles.maps || styles.features) {
    await (base.variants ?? await loadGlVariants(base)).prepareStyles(styles);
  }
  base.checkActive();
}

/** Textures a batch binds at most: the sampled textures a fragment stage has on every WebGPU device and WebGL 2 context. */
export const BATCH_TEXTURES = 16;
/** WebGL 2 registers its engine scope when its optional 32-sampler variant loads, before scene.ready. */
export const wideTextureBatches = new WeakSet<import('../gpu/resources.ts').GpuMemory>();

/** Feature bits of a scene's declaration, which select its pipeline variants (SceneStyles2D.features). */
export const FEATURE_TEXTURES = 1;
export const FEATURE_GLYPH = 2;

const QUAD = QUAD_BYTES / 4;
const MIN_NORMAL = 2 ** -126;

/** The item tables a scene lends its features (DrawScene.attach). */
export interface SceneTables2D<R extends TextureRecord> {
  readonly quads: Float32Array;
  readonly order: Uint32Array;
  readonly layers: Int32Array;
  /** Creation ordinals; negative for a hidden item. */
  readonly creation: Float64Array;
  readonly textures: readonly (R | null)[];
  readonly blends: Uint8Array | null;
  readonly emissions: Float32Array | null;
  /** Live items. */
  readonly count: number;
  readonly effects: readonly ({ readonly effect: ColorMapRecord<R> | SpriteHookRecord<R> } | null)[] | null;
}

export interface SceneFeatureOptions2D {
  readonly textures: boolean;
}

export class SceneFeatures2D<R extends TextureRecord = TextureRecord, B = unknown> {
  readonly scene: DrawScene<R, B>;
  /** Whether plain quads on different textures share batches. */
  readonly textures: boolean;
  /** Bits 0–4 select a slot. Bit 5 marks a premultiplied layer read in a multi-texture batch. */
  readonly items: Uint32Array<ArrayBuffer>;
  /** An in-place refresh of poses or glyphs leaves the existing GPU texture slots intact. */
  reuseSlots = false;
  /** A WebGL text batch can override one resident quad's UV rectangle. A negative index selects the regular draw.
   * During a bitmap edit, start and words describe the changed fields relative to the first changed quad. */
  readonly glyph?: { buffer: B; index: number; start: number; words: number };
  /** A failed upload requires a full gather and replacement of every retained stream. */
  retryUpload = false;
  /** World offset of all visible quads relative to the unchanged GPU buffer. */
  shiftX = 0;
  shiftY = 0;
  readonly #gl: boolean;
  #canShift = false;
  readonly itemBuffer!: B; // Only the texture-batching variant uses it.
  /** Per batch: how many textures it binds; a batch of one draws as a stock batch does. */
  readonly slotCounts: Uint8Array;
  /** From each batchStart, one texture per distinct slot. Each batch has at least as many quads as slots. */
  readonly slotTextures: (R | null)[];
  /** The backend's objects for this scene, made at its first draw. */
  gpu: unknown = null;
  readonly #tables: SceneTables2D<R>;
  readonly #sortedShapes: number[] | null;

  /** Shared by the stock and styled GL draws. Alpha stays source-over in all three modes. */
  blendGl(gl: WebGL2RenderingContext, blend: number): void {
    gl.blendFuncSeparate(blend === 2 ? gl.DST_COLOR : gl.ONE, blend === 1 ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  /** Blend-only scenes share the stock quad program without loading GL variants. */
  drawBlendedGl(this: SceneFeatures2D<GlTextureRecord, B>, gl: WebGL2RenderingContext, pointQuadAttributes: GlBase2D['pointQuadAttributes']): void {
    const scene = this.scene;
    let currentBlend = 0;
    for (let i = 0; i < scene.batchCount; i++) {
      const blend = scene.batchBlend![i];
      if (blend !== currentBlend) {
        this.blendGl(gl, blend);
        currentBlend = blend;
      }
      const start = scene.batchStart[i];
      const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
      gl.bindTexture(gl.TEXTURE_2D, scene.batchTexture[i]!.texture.handle);
      pointQuadAttributes(start * QUAD_BYTES);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
    }
    if (currentBlend !== 0) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  constructor(scene: DrawScene<R, B>, renderer: Pick<Renderer2D<R, B>, 'createQuadBuffer' | 'backend'>, options: SceneFeatureOptions2D) {
    const capacity = scene.upload.length / QUAD, batches = scene.batchStart.length;
    this.scene = scene;
    this.#gl = renderer.backend === 'webgl2';
    this.#tables = scene.tables();
    const shapes = scene.shapeStream?.batches;
    this.#sortedShapes = shapes ? Array.from(shapes.keys()).sort((a, b) => shapes[a].layer - shapes[b].layer || a - b) : null;
    this.textures = options.textures;
    this.items = new Uint32Array(this.textures ? capacity : 0);
    if (this.textures) this.itemBuffer = renderer.createQuadBuffer(scene.mem, Math.max(4, capacity * 4));
    if (this.#gl && this.textures && !scene.emissionBuffer && !scene.shapeStream && 'addText' in scene) {
      this.glyph = { buffer: renderer.createQuadBuffer(scene.mem, GlyphRegion.size), index: -1, start: 0, words: 0 };
    }
    this.slotCounts = new Uint8Array(this.textures ? batches : 0);
    this.slotTextures = Array<R | null>(this.textures ? capacity : 0).fill(null);
  }

  /** Compare against the last actual upload, never against a previously shifted frame. */
  #translate(v: Float64Array, count: number): boolean {
    const { quads: q, order } = this.#tables, resident = this.scene.upload;
    const first = order[0] * QUAD;
    const dx = Math.fround(q[first] - resident[0]), dy = Math.fround(q[first + 1] - resident[1]);
    if (!Number.isFinite(dx) || !Number.isFinite(dy) ||
      (dx !== 0 && Math.abs(dx) < MIN_NORMAL) || (dy !== 0 && Math.abs(dy) < MIN_NORMAL)) return false;
    // A lone edit at the end of the batch would otherwise need two full passes.
    const last = order[count - 1] * QUAD, end = (count - 1) * QUAD;
    if (q[last] - resident[end] !== dx || q[last + 1] - resident[end + 1] !== dy) return false;
    const minX = v[0], minY = v[1], maxX = v[2], maxY = v[3];
    for (let i = 0; i < count; i++) {
      const o = order[i] * QUAD, start = i * QUAD;
      const x = q[o], y = q[o + 1], x0 = resident[start], y0 = resident[start + 1];
      if (x < minX || x > maxX || y < minY || y > maxY) return false;
      // Check each axis in place. Passing fractional coordinates to a non-inlined helper boxes them.
      // Require an exact displacement in both directions. GL can flush subnormals to zero on a moved axis.
      if (dx === 0 ? x !== x0 :
        x - x0 !== dx || Math.fround(x0 + dx) !== x || Math.fround(x - dx) !== x0 ||
        (x0 !== 0 && Math.abs(x0) < MIN_NORMAL) || (x !== 0 && Math.abs(x) < MIN_NORMAL)) return false;
      if (dy === 0 ? y !== y0 :
        y - y0 !== dy || Math.fround(y0 + dy) !== y || Math.fround(y - dy) !== y0 ||
        (y0 !== 0 && Math.abs(y0) < MIN_NORMAL) || (y !== 0 && Math.abs(y) < MIN_NORMAL)) return false;
      if (q[o + 2] !== resident[start + 2] || q[o + 3] !== resident[start + 3] ||
        q[o + 4] !== resident[start + 4] || q[o + 5] !== resident[start + 5]) return false;
    }
    this.shiftX = dx;
    this.shiftY = dy;
    return true;
  }

  /** If all quads stay visible, their batch boundaries and item words survive a pose-only change.
   * Any quad leaving the view falls back to the full gather, which overwrites this prefix. */
  refreshPoses(v: Float64Array): boolean {
    const t = this.#tables, count = t.count;
    if (this.scene.visible !== count) return false;
    if (this.#canShift && this.#translate(v, count)) {
      this.scene.uploadCount = 0;
      this.reuseSlots = true;
      return true;
    }
    this.shiftX = this.shiftY = 0;
    const q = t.quads, order = t.order, upload = this.scene.upload;
    for (let i = 0; i < count; i++) {
      const o = order[i] * QUAD, start = i * QUAD;
      const x = q[o], y = q[o + 1];
      // The origin belongs to the quad. If outside, the gather must test all four corners.
      if (x < v[0] || x > v[2] || y < v[1] || y > v[3]) return false;
      upload[start] = x; upload[start + 1] = y;
      upload[start + 2] = q[o + 2]; upload[start + 3] = q[o + 3];
      upload[start + 4] = q[o + 4]; upload[start + 5] = q[o + 5];
    }
    this.scene.uploadCount = count;
    this.reuseSlots = true;
    return true;
  }

  countShapes(last: { drawCalls: number; visibleItems: number; droppedShapes: number }): void {
    const shapes = this.scene.shapeStream?.batches;
    if (shapes) for (let i = 0; i < shapes.length; i++) {
      const batch = shapes[i];
      if (batch.count) last.drawCalls++;
      last.visibleItems += batch.count;
      last.droppedShapes += batch.dropped;
    }
  }

  /** Gathers the quads inside the view v (x0, y0, x1, y1, as DrawScene.view). */
  gather(v: Float64Array): void {
    this.retryUpload = false;
    this.reuseSlots = false;
    this.shiftX = this.shiftY = 0;
    const x0 = v[0], y0 = v[1], x1 = v[2], y1 = v[3];
    const scene = this.scene, t = this.#tables, q = t.quads, order = t.order, creation = t.creation, layers = t.layers;
    const sortedShapes = this.#sortedShapes, shapeBatches = scene.shapeStream?.batches;
    const blends = t.blends, effects = t.effects, emissions = t.emissions, upload = scene.upload, uploadEmission = scene.uploadEmission;
    const batchStart = scene.batchStart, batchTexture = scene.batchTexture, batchEffects = scene.batchEffect;
    const batchBlend = scene.batchBlend, batchShape = scene.batchShape;
    const limit = scene.mem.parent && wideTextureBatches.has(scene.mem.parent) ? 32 : BATCH_TEXTURES;
    const items = this.items, counts = this.slotCounts, slotTextures = this.slotTextures, mixing = this.textures;
    let visible = 0, batches = 0, quads = 0, shapes = 0, used = 0, previousBlend = 0, lastSlot = 0;
    // The texture that opened the batch, and the last quad's (whose slot repeats in runs of one texture).
    let previous: R | null = null, last: R | null = null, previousEffect: ColorMapRecord<R> | SpriteHookRecord<R> | null = null;
    // Whether the open batch takes plain quads on further textures.
    let open = false;
    if (mixing) slotTextures.fill(null, 0, scene.visible);
    for (let i = 0, count = t.count; i < count; i++) {
      const slot = order[i], o = slot * QUAD;
      if (creation[slot] < 0) continue;
      if (sortedShapes && shapeBatches) {
        while (shapes < sortedShapes.length && shapeBatches[sortedShapes[shapes]].layer <= layers[slot]) {
          batchStart[batches] = visible;
          batchTexture[batches] = null;
          if (batchEffects) batchEffects[batches] = null;
          if (mixing) counts[batches] = 0;
          batchShape![batches++] = sortedShapes[shapes++] + 1;
          previous = last = null;
          open = false;
        }
      }
      const x = q[o], y = q[o + 1], xx = q[o + 2], xy = q[o + 3], yx = q[o + 4], yy = q[o + 5];
      if (x + Math.max(0, xx) + Math.max(0, yx) < x0 || x + Math.min(0, xx) + Math.min(0, yx) > x1 ||
        y + Math.max(0, xy) + Math.max(0, yy) < y0 || y + Math.min(0, xy) + Math.min(0, yy) > y1) continue;
      const texture = t.textures[slot]!, blend = blends ? blends[slot] : 0, effect = effects?.[slot]?.effect ?? null;
      // Keep the slot word and the bound record together. useScratch invalidates both on writer changes.
      const source = mixing && texture.layer?.source && !blend && !emissions && !shapeBatches && !effect && !texture.linear
        ? texture.layer.source as R : null;
      const sampled = source ?? texture;
      let word = 0, joined = false;
      if (open && !texture.linear && effect === null && blend === previousBlend) {
        // A plain quad joins the open batch on a texture it binds already, or on a free slot. Searching at most 32
        // slots leaves the texture records, which scenes share, as they are.
        if (texture === last) {
          word = lastSlot;
          joined = true;
        } else {
          const first = batchStart[batches - 1];
          let k = 0;
          while (k < used && slotTextures[first + k] !== sampled) k++;
          if (k < limit) {
            if (k === used) {
              slotTextures[first + k] = sampled;
              counts[batches - 1] = ++used;
            }
            word = k;
            joined = true;
          }
        }
      }
      // Otherwise the stock rule: a new batch where the texture, blend or effect changes, and after a full or
      // closed batch that binds several.
      if (!joined && (open || texture !== previous || blend !== previousBlend || effect !== previousEffect)) {
        batchStart[batches] = visible;
        batchTexture[batches] = texture;
        if (batchEffects) batchEffects[batches] = effect;
        if (batchBlend) batchBlend[batches] = blend;
        if (batchShape) batchShape[batches] = 0;
        if (mixing) { counts[batches] = 1; slotTextures[visible] = sampled; }
        batches++;
        quads++;
        previous = texture;
        previousEffect = effect;
        previousBlend = blend;
        // Only the single-texture shader clamps a linear sample to the sprite's atlas region.
        open = mixing && !texture.linear && effect === null;
        used = 1;
      }
      last = texture;
      lastSlot = word;
      if (mixing) items[visible] = source ? word | 32 : word;
      if (uploadEmission) uploadEmission[visible] = emissions![slot];
      const start = visible++ * QUAD;
      for (let j = 0; j < QUAD; j++) upload[start + j] = q[o + j];
      if (texture.linear && !effect) upload[start + 13] *= -1;
    }
    if (sortedShapes) {
      while (shapes < sortedShapes.length) {
        batchStart[batches] = visible;
        batchTexture[batches] = null;
        if (batchEffects) batchEffects[batches] = null;
        if (mixing) counts[batches] = 0;
        batchShape![batches++] = sortedShapes[shapes++] + 1;
      }
    }
    batchTexture.fill(null, batches, scene.batchCount);
    batchEffects?.fill(null, batches, scene.batchCount);
    scene.quadBatches = quads;
    scene.batchCount = batches;
    scene.visible = visible;
    // Only the multi-texture GL program applies the offset. A stock tail or a shape rules it out.
    this.#canShift = this.#gl && mixing && visible > 0 && visible === t.count;
    for (let i = 0; this.#canShift && i < batches; i++) if (counts[i] < 2) this.#canShift = false;
  }
}

/** Loads a scene's features into it (engine.ts createScene, once this module has loaded). */
export function attachFeatures<R extends TextureRecord, B>(
  scene: DrawScene<R, B>, renderer: Pick<Renderer2D<R, B>, 'createQuadBuffer' | 'backend'>, options: SceneFeatureOptions2D,
): void {
  scene.styles = new SceneFeatures2D(scene, renderer, options);
  if (options.textures) scene.features = scene.styles;
}

/**
 * One bit per blend mode for plain quads, float maps, uint maps (with or without emission), and shapes.
 * All registered hooks follow the plain quad declaration, so they share its bits.
 */
function variantKeys(blends: number, emission: boolean, shapeBlends: number, maps: number): number {
  const quads = blends << (emission ? 3 : 0);
  return quads | (maps & MAP_FLOAT ? quads << 6 : 0) | (maps & MAP_UINT ? quads << 12 : 0) | shapeBlends << 18;
}

// Only renderers with extra styles need a compilation ledger. A later scene can use settled keys synchronously.
const ledgers = new WeakMap<object, { declared: number; pending: Map<Promise<void>, number> }>();

export function prepareScene<R extends TextureRecord, B>(
  scene: DrawScene<R, B>, renderer: Renderer2D<R, B>, checkOpen: () => void,
  blends: number, emission: boolean, shapeBlends: number, maps: number, batchTextures: boolean,
): Promise<void> | null {
  // Every scene of a text engine supports labels. Start the optional shader with the first non-emissive
  // texture batch, including when that first scene also declares shapes. Readiness stays the same on both APIs.
  const glyph = batchTextures && !emission && renderer.backend === 'webgl2' && 'addText' in scene;
  const features = Number(batchTextures) | (glyph ? FEATURE_GLYPH : 0);
  const keys = variantKeys(blends, emission, shapeBlends, maps) | (features ? blends << (emission ? 24 : 21) : 0);
  let ledger = ledgers.get(renderer);
  if (!ledger) ledgers.set(renderer, ledger = { declared: 1, pending: new Map() });
  const state = ledger, fresh = keys & ~state.declared, waits: Promise<void>[] = [];
  state.pending.forEach((first, done) => { if (first & keys) waits.push(done); });
  if (fresh) {
    const styles = { blends, emission, shapeBlends, maps, features };
    const pending = renderer.prepareStyles ? renderer.prepareStyles(styles) : prepareGlStyles(renderer.base as GlBase2D, styles);
    const done = Promise.resolve(pending).then(checkOpen);
    state.declared |= fresh;
    state.pending.set(done, fresh);
    done.then(() => state.pending.delete(done), () => { state.pending.delete(done); state.declared &= ~fresh; });
    waits.push(done);
  }
  if (!scene.destroyed) {
    attachFeatures(scene, renderer, { textures: !!features });
    if (scene.shapeStream) for (const batch of scene.shapeStream.batches) {
      if (batch.triangles) waits.push(batch.triangles.prepare(renderer.base, scene.mem));
    }
  }
  return waits.length > 1 ? Promise.all(waits).then(() => {}) : waits[0] ?? null;
}
