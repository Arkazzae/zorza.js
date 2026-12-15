// Text items of a 2D scene (docs/reference/api/2d.md, Text). A label is a run of ordinary sprite slots, one per glyph
// with ink, on its font's atlas pages, so glyphs batch with today's sprites: one draw per page run. The label's handle
// is its first glyph slot's handle; its glyphs order by the label's serial plus a fraction, so a label that grows
// keeps them together. Setters record the text and mark the label; prepare() lays out marked labels once per frame
// at the camera's scale and writes their glyph records, so an unchanged label costs nothing per frame.

import { fail } from '../core/assert.ts';
import { acquire, createIndexPool, release, type IndexPool } from '../core/pool.ts';
import { finite32 } from './camera.ts';
import { DrawScene, QUAD_FLOATS, validColor, type SpriteOptions2D, type TextureRecord } from './scene.ts';
import type { BlendMode2D } from './shapes.ts';
import { BitmapFont, DynamicFont, type Face, type Glyph } from './text-font.ts';
import {
  EMPTY, LayoutScratch, MAX_CODES, NEWLINE, SPACE, breakLines, codeCount, codeFlags, decode, formatNumber,
  joins, markBreaks, rightToLeft, shaped,
} from './text-layout.ts';
import type { Font2D, TextOptions2D, TextScene2D } from './text-types.ts';

export type TextFont<R extends TextureRecord> = BitmapFont<R> | DynamicFont<R>;

/** What the text scenes of one engine share. */
export interface TextShared<R extends TextureRecord> {
  readonly fonts: ReadonlyMap<Font2D, TextFont<R>>;
  /** The texture of glyph slots that draw nothing yet. */
  readonly placeholder: R;
  readonly scratch: LayoutScratch<Glyph<R>>;
  readonly segmenter: Intl.Segmenter | null;
  /** Counts atlas resets of every font: a scene that saw another count re-lays out the labels of reset fonts. */
  resets: number;
}

// Per-label numbers.
const X = 0, Y = 1, ANGLE = 2, SIZE = 3, PIVOT_X = 4, PIVOT_Y = 5, MAX_WIDTH = 6, LINE_HEIGHT = 7, SPACING = 8;
const STRIDE = 9;
const ALIGN: Readonly<Record<string, number>> = { left: 0, center: 0.5, right: 1 };
/** A glyph slot that draws nothing sits here, where every view culls it. */
const PARKED = -1e30;
/** A label's k-th glyph orders at its serial plus k / 2^20. */
const GLYPH_STEP = 2 ** -20;
const NUMBER_CODES = new Uint32Array(400);
const REGION = 6, TINT = 10;

interface Labels<R extends TextureRecord> {
  readonly shared: TextShared<R>;
  readonly pool: IndexPool;
  readonly spriteCapacity: number;
  readonly glyphCapacity: number;
  sprites: number;
  glyphs: number;
  readonly font: (TextFont<R> | null)[];
  readonly numbers: Float64Array;
  readonly align: Float32Array;
  readonly color: Float32Array;
  readonly layer: Int32Array;
  readonly hidden: Uint8Array;
  readonly blend: BlendMode2D[];
  readonly emission: Float64Array;
  readonly ordinal: Float64Array;
  /** Font generation the label was laid out against. */
  readonly generation: Uint32Array;
  readonly codes: Uint32Array[];
  readonly codeCount: Uint32Array;
  /** Glyph slots and their handles; the first is the label's handle. */
  readonly slots: Uint32Array[];
  readonly handles: Uint32Array[];
  readonly slotCount: Uint32Array;
  /** Slots that drew a glyph at the last layout. */
  readonly drawn: Uint32Array;
  readonly dirty: Uint8Array;
  readonly dirtyList: Uint32Array;
  dirtyCount: number;
  /** By scene slot: the label whose first glyph it is, else −1; and whether it is a caller's sprite. */
  readonly labelOf: Int32Array;
  readonly sprite: Uint8Array;
  scale: number;
  bucket: number;
  resets: number;
}

/** A scene that declared `textCapacity`. */
export class TextScene<R extends TextureRecord = TextureRecord, B = unknown> extends DrawScene<R, B> implements TextScene2D {
  #t!: Labels<R>;
  // Only a text scene keeps a shadow of the last submitted instance stream.
  // Compare integer words so signed zero and every float bit are preserved.
  readonly #words = new Uint32Array(this.upload.buffer);
  readonly #previous = new Uint32Array(this.#words.length);
  #previousSlots: Uint32Array | undefined;
  #previousEmission: Float32Array | undefined;
  #previousCount = 0;

  /** Engine creation: sets up the label tables (the constructor's arguments are the stock scene's). */
  attachText(shared: TextShared<R>, spriteCapacity: number, textCapacity: number, glyphCapacity: number): void {
    const slots = this.records.length / QUAD_FLOATS;
    this.#t = {
      shared, pool: createIndexPool(textCapacity), spriteCapacity, glyphCapacity, sprites: 0, glyphs: 0,
      font: Array<TextFont<R> | null>(textCapacity).fill(null), numbers: new Float64Array(textCapacity * STRIDE),
      align: new Float32Array(textCapacity), color: new Float32Array(textCapacity * 4), layer: new Int32Array(textCapacity),
      hidden: new Uint8Array(textCapacity), blend: Array<BlendMode2D>(textCapacity).fill('alpha'), emission: new Float64Array(textCapacity),
      ordinal: new Float64Array(textCapacity), generation: new Uint32Array(textCapacity),
      codes: Array.from({ length: textCapacity }, () => new Uint32Array(0)), codeCount: new Uint32Array(textCapacity),
      slots: Array.from({ length: textCapacity }, () => new Uint32Array(0)),
      handles: Array.from({ length: textCapacity }, () => new Uint32Array(0)),
      slotCount: new Uint32Array(textCapacity), drawn: new Uint32Array(textCapacity),
      dirty: new Uint8Array(textCapacity), dirtyList: new Uint32Array(textCapacity), dirtyCount: 0,
      labelOf: new Int32Array(slots).fill(-1), sprite: new Uint8Array(slots), scale: 1, bucket: 1, resets: shared.resets,
    };
  }

  #label(handle: number): number {
    const label = this.#t.labelOf[this.slotOf(handle)];
    if (label < 0) fail('2D text: expected a text handle');
    return label;
  }

  #mark(label: number): void {
    const t = this.#t;
    if (t.dirty[label]) return;
    t.dirty[label] = 1;
    t.dirtyList[t.dirtyCount++] = label;
  }

  /** Room for `count` code points and as many glyph slots; fails before changing the label. */
  #reserve(label: number, count: number): Uint32Array {
    const t = this.#t;
    if (count > MAX_CODES) fail('2D text: longer than 65,536 code points');
    const have = t.slotCount[label], need = Math.max(1, count);
    if (need > have && t.glyphs + need - have > t.glyphCapacity) fail('2D scene glyph capacity exceeded');
    if (t.codes[label].length < count) {
      const codes = new Uint32Array(Math.max(count, t.codes[label].length * 2, 8));
      codes.set(t.codes[label].subarray(0, t.codeCount[label]));
      t.codes[label] = codes;
    }
    if (need > have) this.#grow(label, need);
    return t.codes[label];
  }

  #grow(label: number, need: number): void {
    const t = this.#t;
    let slots = t.slots[label], handles = t.handles[label];
    if (slots.length < need) {
      const size = Math.max(need, slots.length * 2, 4);
      const nextSlots = new Uint32Array(size), nextHandles = new Uint32Array(size);
      nextSlots.set(slots);
      nextHandles.set(handles);
      t.slots[label] = slots = nextSlots;
      t.handles[label] = handles = nextHandles;
    }
    const records = this.records, blend = t.blend[label], emission = t.emission[label];
    for (let k = t.slotCount[label]; k < need; k++) {
      const handle = this.addGlyph(t.shared.placeholder, t.layer[label], t.ordinal[label] + k * GLYPH_STEP);
      const slot = this.slotOf(handle);
      handles[k] = handle;
      slots[k] = slot;
      records[slot * QUAD_FLOATS] = PARKED;
      records[slot * QUAD_FLOATS + 1] = PARKED;
      if (blend !== 'alpha') super.setBlend(handle, blend);
      if (emission !== 0) super.setEmission(handle, emission);
      if (t.hidden[label]) super.setVisible(handle, false);
      t.slotCount[label] = k + 1;
      t.glyphs++;
    }
  }

  addText(options: TextOptions2D): number {
    const t = this.#t;
    if (this.destroyed) fail('2D scene was destroyed');
    const font = t.shared.fonts.get(options.font);
    if (!font) fail('2D text: font is destroyed or belongs to another engine');
    const text = options.text ?? '';
    if (typeof text !== 'string') fail('2D text: text must be a string');
    const x = options.x ?? 0, y = options.y ?? 0, angle = options.angle ?? 0, layer = options.layer ?? 0;
    const size = options.size ?? (font.kind === 'bitmap' ? font.px : 16), color = options.color ?? WHITE;
    const maxWidth = options.maxWidth ?? Infinity, lineHeight = options.lineHeight ?? NaN, spacing = options.letterSpacing ?? 0;
    const pivotX = options.pivotX ?? 0, pivotY = options.pivotY ?? 0, align = options.align ?? 'left';
    const capacity = options.capacity ?? 0, emission = options.emission ?? 0, blend = options.blend ?? 'alpha';
    if (!finite32(x) || !finite32(y) || !Number.isFinite(angle) || !(pivotX >= 0 && pivotX <= 1 && pivotY >= 0 && pivotY <= 1)) {
      fail('2D text: expected a finite position and angle and a pivot in [0, 1]');
    }
    if (!(size > 0 && size <= 65536) || !(maxWidth > 0) || !(Number.isNaN(lineHeight) || (lineHeight > 0 && lineHeight <= 1e6)) ||
      !(Math.abs(spacing) <= 65536)) {
      fail('2D text: expected a positive size, maxWidth and lineHeight up to their limits and a finite letterSpacing');
    }
    if (!Object.hasOwn(ALIGN, align)) fail('2D text: align must be left, center or right');
    if (!Number.isInteger(capacity) || capacity < 0) fail('2D text: capacity must be a non-negative integer');
    if ((layer | 0) !== layer) fail('2D layer: expected a signed 32-bit integer');
    if (!Array.isArray(color) || color.length !== 4 || !validColor(color[0], color[1], color[2], color[3])) fail('2D tint: expected RGBA components in [0, 1]');
    const label = acquire(t.pool);
    if (label < 0) fail('2D scene text capacity exceeded');
    const o = label * STRIDE, n = t.numbers;
    n[o + X] = x; n[o + Y] = y; n[o + ANGLE] = angle; n[o + SIZE] = size; n[o + PIVOT_X] = pivotX; n[o + PIVOT_Y] = pivotY;
    n[o + MAX_WIDTH] = maxWidth; n[o + LINE_HEIGHT] = lineHeight; n[o + SPACING] = spacing;
    t.align[label] = ALIGN[align];
    t.color.set(color, label * 4);
    t.font[label] = font;
    t.layer[label] = layer;
    t.hidden[label] = 0;
    t.blend[label] = 'alpha';
    t.emission[label] = 0;
    t.ordinal[label] = this.nextOrdinal();
    t.slotCount[label] = t.drawn[label] = t.codeCount[label] = 0;
    try {
      const count = codeCount(text);
      this.#reserve(label, Math.max(count, capacity));
      // The first glyph checks the blend mode and emission like any item.
      super.setBlend(t.handles[label][0], blend);
      super.setEmission(t.handles[label][0], emission);
    } catch (error) {
      this.#free(label);
      throw error;
    }
    t.blend[label] = blend;
    t.emission[label] = emission;
    for (let k = 1; k < t.slotCount[label]; k++) {
      super.setBlend(t.handles[label][k], blend);
      super.setEmission(t.handles[label][k], emission);
    }
    t.codeCount[label] = decode(text, t.codes[label]);
    t.labelOf[t.slots[label][0]] = label;
    font.labels++;
    this.#mark(label);
    return t.handles[label][0];
  }

  #free(label: number): void {
    const t = this.#t;
    for (let k = 0; k < t.slotCount[label]; k++) {
      t.labelOf[t.slots[label][k]] = -1;
      super.remove(t.handles[label][k]);
    }
    t.glyphs -= t.slotCount[label];
    t.slotCount[label] = t.drawn[label] = 0;
    t.font[label] = null;
    // The dirty list still owns this entry. If the pool reuses it before prepare, #mark
    // must keep its place in the list instead of appending the same slot twice.
    release(t.pool, label);
  }

  setText(handle: number, text: string): void {
    const label = this.#label(handle), t = this.#t;
    if (typeof text !== 'string') fail('2D text: text must be a string');
    const codes = this.#reserve(label, codeCount(text));
    t.codeCount[label] = decode(text, codes);
    this.#mark(label);
  }

  setTextNumber(handle: number, value: number, fractionDigits = 0): void {
    const label = this.#label(handle), t = this.#t;
    if (typeof value !== 'number' || !Number.isInteger(fractionDigits) || fractionDigits < 0 || fractionDigits > 9) {
      fail('2D text: expected a number and 0 to 9 fraction digits');
    }
    const count = formatNumber(value, fractionDigits, NUMBER_CODES);
    const codes = this.#reserve(label, count);
    for (let i = 0; i < count; i++) codes[i] = NUMBER_CODES[i];
    t.codeCount[label] = count;
    this.#mark(label);
  }

  setTextCodes(handle: number, codes: ArrayLike<number>, count = codes.length): void {
    const label = this.#label(handle), t = this.#t;
    if (!Number.isInteger(count) || count < 0 || count > codes.length) fail('2D text: count exceeds the code array');
    for (let i = 0; i < count; i++) {
      const code = codes[i];
      if (!(code >= 0 && code <= 0x10ffff) || (code | 0) !== code) fail('2D text: expected code points from 0 to 0x10FFFF');
    }
    const out = this.#reserve(label, count);
    for (let i = 0; i < count; i++) out[i] = codes[i];
    t.codeCount[label] = count;
    this.#mark(label);
  }

  setTextPose(handle: number, x: number, y: number, angle = 0): void {
    const label = this.#label(handle), n = this.#t.numbers, o = label * STRIDE;
    if (!finite32(x) || !finite32(y) || !Number.isFinite(angle)) fail('2D text: expected a finite position and angle');
    if (n[o + X] === x && n[o + Y] === y && n[o + ANGLE] === angle) return;
    n[o + X] = x; n[o + Y] = y; n[o + ANGLE] = angle;
    this.#mark(label);
  }

  // Scene setters: a text handle applies to every glyph of its label.

  override addSprite(options: SpriteOptions2D): number {
    const t = this.#t;
    if (t.sprites >= t.spriteCapacity) fail('2D scene sprite capacity exceeded');
    const handle = super.addSprite(options);
    t.sprite[this.slotOf(handle)] = 1;
    t.sprites++;
    return handle;
  }

  override remove(handle: number): void {
    const t = this.#t, slot = this.slotOf(handle), label = t.labelOf[slot];
    if (label >= 0) {
      t.font[label]!.labels--;
      this.#free(label);
      return;
    }
    super.remove(handle);
    if (t.sprite[slot]) {
      t.sprite[slot] = 0;
      t.sprites--;
    }
  }

  override setTint(handle: number, r: number, g: number, b: number, a = 1): void {
    const t = this.#t, label = t.labelOf[this.slotOf(handle)];
    if (label < 0) {
      super.setTint(handle, r, g, b, a);
      return;
    }
    if (!validColor(r, g, b, a)) fail('2D tint: expected RGBA components in [0, 1]');
    const c = t.color, o = label * 4;
    c[o] = r; c[o + 1] = g; c[o + 2] = b; c[o + 3] = a;
    const records = this.records, slots = t.slots[label];
    for (let k = 0; k < t.drawn[label]; k++) {
      const q = slots[k] * QUAD_FLOATS + TINT;
      records[q] = r; records[q + 1] = g; records[q + 2] = b; records[q + 3] = a;
    }
    this.touch();
  }

  override setLayer(handle: number, layer: number): void {
    const t = this.#t, label = t.labelOf[this.slotOf(handle)];
    if (label < 0) {
      super.setLayer(handle, layer);
      return;
    }
    for (let k = 0; k < t.slotCount[label]; k++) super.setLayer(t.handles[label][k], layer);
    t.layer[label] = layer;
  }

  override setVisible(handle: number, visible: boolean): void {
    const t = this.#t, label = t.labelOf[this.slotOf(handle)];
    if (label < 0) {
      super.setVisible(handle, visible);
      return;
    }
    for (let k = 0; k < t.slotCount[label]; k++) super.setVisible(t.handles[label][k], visible);
    t.hidden[label] = visible ? 0 : 1;
  }

  override setBlend(handle: number, blend: BlendMode2D): void {
    const t = this.#t, label = t.labelOf[this.slotOf(handle)];
    if (label < 0) {
      super.setBlend(handle, blend);
      return;
    }
    for (let k = 0; k < t.slotCount[label]; k++) super.setBlend(t.handles[label][k], blend);
    t.blend[label] = blend;
  }

  override setEmission(handle: number, strength: number): void {
    const t = this.#t, label = t.labelOf[this.slotOf(handle)];
    if (label < 0) {
      super.setEmission(handle, strength);
      return;
    }
    for (let k = 0; k < t.slotCount[label]; k++) super.setEmission(t.handles[label][k], strength);
    t.emission[label] = strength;
  }

  override prepare(x0: number, y0: number, x1: number, y1: number, zoom = 1, ratio = 1): boolean {
    try {
      this.#layOut(zoom, ratio);
    } catch (error) {
      // A failure can occur halfway through the dirty list or during atlas upload.
      // Keep every label eligible for retry, including ones already processed.
      const t = this.#t;
      // The face caches a glyph when it reserves a box, before the upload. Invalidate those reservations
      // so another scene sharing this atlas never replays failed glyphs or reads an unwritten box.
      for (let i = 0; i < t.dirtyCount; i++) {
        const font = t.font[t.dirtyList[i]];
        if (font?.kind === 'dynamic' && font.pending) {
          font.reset();
          t.shared.resets++;
        }
      }
      t.dirtyCount = 0;
      t.dirty.fill(0);
      this.#markAll(false);
      throw error;
    }
    if (!super.prepare(x0, y0, x1, y1)) return false;
    return this.#changes();
  }

  /** Preserve matching prefix and suffix records in the GPU buffers. Check the
   * final gathered order so reflow, culling, layering and atlas changes agree. */
  #changes(): boolean {
    const words = this.#words, previous = this.#previous, count = this.visible;
    const slots = this.features?.items, emission = this.uploadEmission;
    if (slots) this.#previousSlots ??= new Uint32Array(slots.length);
    if (emission) this.#previousEmission ??= new Float32Array(emission.length);
    const oldSlots = this.#previousSlots, oldEmission = this.#previousEmission;
    let first = count, end = 0;
    for (let i = 0; i < count; i++) {
      const start = i * QUAD_FLOATS;
      let changed = i >= this.#previousCount || (slots && slots[i] !== oldSlots![i]) ||
        (emission && emission[i] !== oldEmission![i]);
      if (!changed) {
        for (let j = start; j < start + QUAD_FLOATS; j++) {
          if (previous[j] !== words[j]) { changed = true; break; }
        }
        if (!changed) continue;
      }
      if (first === count) first = i;
      end = i + 1;
      for (let j = start; j < start + QUAD_FLOATS; j++) previous[j] = words[j];
      if (slots) oldSlots![i] = slots[i];
      if (emission) oldEmission![i] = emission[i];
    }
    this.#previousCount = count;
    this.firstUpload = first;
    this.uploadCount = end ? end - first : 0;
    return end !== 0;
  }

  override destroy(): void {
    if (this.destroyed) return;
    const t = this.#t;
    for (let label = 0; label < t.pool.high; label++) if (t.pool.live[label]) t.font[label]!.labels--;
    super.destroy();
  }

  /** Marks every live label, or those of fonts whose atlas was reset since they were laid out. */
  #markAll(resetOnly: boolean): void {
    const t = this.#t, live = t.pool.live;
    for (let label = 0; label < t.pool.high; label++) {
      if (live[label] && (!resetOnly || t.generation[label] !== t.font[label]!.generation)) this.#mark(label);
    }
  }

  #layOut(zoom: number, ratio: number): void {
    const t = this.#t;
    // Dynamic text rasterizes at the device pixel ratio times the zoom rounded to an eighth of an octave.
    const scale = zoom * ratio, bucket = ratio * 2 ** (Math.round(Math.log2(zoom) * 8) / 8);
    if (scale !== t.scale || bucket !== t.bucket) {
      t.scale = scale;
      t.bucket = bucket;
      this.#markAll(false);
    }
    if (t.resets !== t.shared.resets) {
      t.resets = t.shared.resets;
      this.#markAll(true);
    }
    if (t.dirtyCount === 0) return;
    for (let attempt = 0; ; attempt++) {
      for (let i = 0; i < t.dirtyCount; i++) {
        const label = t.dirtyList[i];
        if (t.dirty[label] && t.pool.live[label]) this.#layOutLabel(label);
        t.dirty[label] = 0;
      }
      // Work only on fonts used by these labels. A flush or reset clears pending, so multiple labels
      // on one font still batch into a single flush without allocating a set on every layout.
      let reset = false;
      for (let i = 0; i < t.dirtyCount; i++) {
        const font = t.font[t.dirtyList[i]];
        if (font?.kind !== 'dynamic' || !font.pending) continue;
        if (font.full) {
          if (attempt > 0) fail('2D font: the glyphs drawn at once do not fit its atlas; raise its pageSize or maxPages');
          font.reset();
          t.shared.resets++;
          reset = true;
        } else {
          font.flush();
        }
      }
      t.dirtyCount = 0;
      if (!reset) break;
      t.resets = t.shared.resets;
      this.#markAll(true);
    }
    this.touch();
  }

  /** Fills the scratch items of a label: one per code point, or per cluster and shaped run on the slow path. */
  #resolve(face: Face<R>, codes: Uint32Array, count: number, spacing: number, bitmap: boolean): void {
    const s = this.#t.shared.scratch;
    s.reserve(count);
    let complex = false;
    if (!bitmap) for (let i = 0; i < count && !complex; i++) complex = joins(codes[i]);
    if (complex) {
      this.#resolveClusters(face, codes, count, spacing);
      return;
    }
    let n = 0, previous: Glyph<R> | null = null;
    for (let i = 0; i < count; i++) {
      const code = codes[i];
      if (code === 0x0a && i > 0 && codes[i - 1] === 0x0d) continue;
      n = this.#item(face, n, code, spacing, previous);
      previous = s.glyph[n - 1];
    }
    s.items = n;
    markBreaks(s.flags, n);
  }

  #item(face: Face<R>, n: number, code: number, spacing: number, previous: Glyph<R> | null): number {
    const s = this.#t.shared.scratch, flags = codeFlags(code);
    s.flags[n] = flags;
    s.text[n] = null;
    if ((flags & (NEWLINE | EMPTY)) !== 0) {
      s.glyph[n] = null;
      s.advance[n] = s.kern[n] = 0;
      return n + 1;
    }
    const glyph = face.glyph(code === 0x09 ? 0x20 : code);
    s.glyph[n] = glyph;
    s.advance[n] = glyph.advance + spacing;
    s.kern[n] = previous === null ? 0 : face.kern(previous, glyph);
    return n + 1;
  }

  /** The slow path: grapheme clusters, and runs of shaped or right-to-left script rasterized whole. Allocates. */
  #resolveClusters(face: Face<R>, codes: Uint32Array, count: number, spacing: number): void {
    const s = this.#t.shared.scratch;
    let text = '';
    for (let i = 0; i < count; i++) text += String.fromCodePoint(codes[i]);
    const clusters: string[] = [];
    const segmenter = this.#t.shared.segmenter;
    if (segmenter) for (const part of segmenter.segment(text)) clusters.push(part.segment);
    else for (const part of text) clusters.push(part);
    const first = (cluster: string): number => cluster.codePointAt(0)!;
    const neutral = (cluster: string): boolean => {
      const code = first(cluster);
      return cluster.length <= 2 && (code === 0x20 || (code >= 0x21 && code <= 0x40) || code === 0xa0);
    };
    let n = 0, previous: Glyph<R> | null = null;
    for (let i = 0; i < clusters.length;) {
      const cluster = clusters[i], code = first(cluster);
      if (rightToLeft(code) || shaped(code)) {
        // A run: following clusters of the same kind and, between right-to-left ones, spaces, digits and punctuation.
        const rtl = rightToLeft(code);
        let end = i + 1;
        for (;;) {
          let next = end;
          if (rtl) while (next < clusters.length && neutral(clusters[next])) next++;
          if (next < clusters.length && (rtl ? rightToLeft(first(clusters[next])) : shaped(first(clusters[next])))) end = next + 1;
          else break;
        }
        const run = clusters.slice(i, end).join('');
        const glyph = face.cluster(run);
        s.flags[n] = 0;
        s.text[n] = run;
        s.glyph[n] = glyph;
        s.advance[n] = glyph.advance + spacing;
        s.kern[n++] = 0;
        previous = null;
        i = end;
      } else if (cluster.length === 1 || (cluster.length === 2 && code > 0xffff)) {
        if (!(code === 0x0a && i > 0 && clusters[i - 1] === '\r')) {
          n = this.#item(face, n, code, spacing, previous);
          previous = s.glyph[n - 1];
        }
        i++;
      } else if (cluster === '\r\n') {
        n = this.#item(face, n, 0x0a, spacing, null);
        previous = null;
        i++;
      } else {
        const glyph = face.cluster(cluster);
        s.flags[n] = codeFlags(code) & ~(SPACE | NEWLINE | EMPTY);
        s.text[n] = cluster;
        s.glyph[n] = glyph;
        s.advance[n] = glyph.advance + spacing;
        s.kern[n++] = 0;
        previous = null;
        i++;
      }
    }
    s.items = n;
    markBreaks(s.flags, n);
  }

  #layOutLabel(label: number): void {
    const t = this.#t, font = t.font[label]!, n = t.numbers, o = label * STRIDE;
    const size = n[o + SIZE], scale = t.scale;
    // Face units: device pixels of the raster size for dynamic text, texels for bitmap text.
    let face: Face<R>, unitsPerWorld: number, worldPerUnit: number, round: boolean;
    if (font.kind === 'dynamic') {
      // Drawn one texel per device pixel, unless the size is above the font's largest raster size.
      const want = size * t.bucket, dynamic = font.face(Math.min(want, font.maxPx));
      const stretch = want > font.maxPx ? want / dynamic.px : 1;
      face = dynamic;
      unitsPerWorld = t.bucket / stretch;
      worldPerUnit = stretch / scale;
      round = stretch === 1;
    } else {
      face = font;
      unitsPerWorld = font.px / size;
      worldPerUnit = size / font.px;
      round = false;
    }
    t.generation[label] = font.generation;
    const s = t.shared.scratch;
    this.#resolve(face, t.codes[label], t.codeCount[label], n[o + SPACING] * unitsPerWorld, font.kind === 'bitmap');
    const maxWidth = n[o + MAX_WIDTH] * unitsPerWorld;
    const lines = breakLines(s, maxWidth);
    let blockWidth = maxWidth;
    if (!(blockWidth < Infinity)) {
      blockWidth = 0;
      for (let l = 0; l < lines; l++) blockWidth = Math.max(blockWidth, s.width[l]);
    }
    const lineHeight = Number.isNaN(n[o + LINE_HEIGHT]) ? face.lineHeight : n[o + LINE_HEIGHT] * unitsPerWorld;
    const firstBaseline = (lineHeight - face.lineHeight) / 2 + face.baseline;
    const pivotX = n[o + PIVOT_X] * blockWidth, pivotY = n[o + PIVOT_Y] * lines * lineHeight;
    const x = n[o + X], y = n[o + Y], angle = n[o + ANGLE], align = t.align[label];
    const cos = Math.cos(angle), sin = Math.sin(angle), snap = angle === 0;
    const records = this.records, slots = t.slots[label], c = t.color, co = label * 4;
    let used = 0;
    for (let i = 0; i < s.items; i++) {
      const glyph = s.glyph[i];
      if (glyph === null || glyph.page === null) continue;
      const line = s.line[i];
      let px = s.x[i] + (blockWidth - s.width[line]) * align, py = firstBaseline + line * lineHeight;
      if (round) {
        px = Math.round(px);
        py = Math.round(py);
      }
      const lx = (px + glyph.ox - pivotX) * worldPerUnit, ly = (py + glyph.oy - pivotY) * worldPerUnit;
      const w = glyph.width * worldPerUnit, h = glyph.height * worldPerUnit;
      const slot = slots[used++];
      this.retexture(slot, glyph.page);
      const q = slot * QUAD_FLOATS;
      if (snap) {
        records[q] = Math.round((x + lx) * scale) / scale;
        records[q + 1] = Math.round((y + ly) * scale) / scale;
        records[q + 2] = w; records[q + 3] = 0; records[q + 4] = 0; records[q + 5] = h;
      } else {
        records[q] = x + cos * lx - sin * ly;
        records[q + 1] = y + sin * lx + cos * ly;
        records[q + 2] = cos * w; records[q + 3] = sin * w; records[q + 4] = -sin * h; records[q + 5] = cos * h;
      }
      records[q + REGION] = glyph.u; records[q + REGION + 1] = glyph.v;
      records[q + REGION + 2] = glyph.uw; records[q + REGION + 3] = glyph.vh;
      records[q + TINT] = c[co]; records[q + TINT + 1] = c[co + 1]; records[q + TINT + 2] = c[co + 2]; records[q + TINT + 3] = c[co + 3];
    }
    for (let k = used; k < t.drawn[label]; k++) {
      const q = slots[k] * QUAD_FLOATS;
      records[q] = records[q + 1] = PARKED;
      records[q + 2] = records[q + 3] = records[q + 4] = records[q + 5] = 0;
    }
    t.drawn[label] = used;
  }
}

const WHITE = [1, 1, 1, 1] as const;
