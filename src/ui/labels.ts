// Labels (createLabels): HTML elements that follow places in a scene and move by themselves after each rendered frame.
// This file is the part 3D and 2D share: the table of labels, the element that holds them, and the writes to their
// style. The projection of each kind of scene (labels-3d.ts) fills the table's places and then calls writeLabels.
//
// A game that never calls createLabels downloads none of src/ui. Its scene keeps one slot, LabelHost.labels, which is
// null until createLabels sets it; the frame reads it once and makes no call while it is null.
//
// Writes: an element's transform is written only when its place moved by more than 0.1 CSS pixels, and its visibility
// only when it changed. A still camera writes nothing and allocates nothing. No layout is read during a frame: the
// anchor is a percent translate of the element's own box, so the element is never measured.

import { fail } from '../core/assert.ts';

/** The part of an element a label writes. An HTMLElement has this shape. */
export interface LabelElement {
  readonly style: CSSStyleDeclaration | LabelStyle;
  remove(): void;
}

/** The style members a label writes. */
export interface LabelStyle {
  position: string;
  left: string;
  top: string;
  transform: string;
  visibility: string;
}

/** The element that holds the labels. An HTMLElement has this shape. */
export interface LabelContainer {
  appendChild(node: never): unknown;
}

/** What the frame calls on the labels of its scene. @internal */
export interface LabelFrame<C> {
  /** True for a slot that holds no labels yet, only the panels of zorzajs/css3d: createLabels may write it. */
  readonly open?: boolean;
  readonly count: number;
  readonly visible: number;
  /**
   * Places and writes every label, `camera` at its final pose for the frame. The camera drew into the rectangle
   * `left`, `top`, `width`, `height` of the canvas, in CSS pixels from the canvas's top-left corner. The canvas's own
   * size in those pixels follows when the rectangle is only a part of it; labels do not read it.
   */
  frame(camera: C, left: number, top: number, width: number, height: number, canvasWidth?: number, canvasHeight?: number): void;
  hide(): void;
  prune(): void;
  /** The scene was destroyed: every label goes, with the element createLabels made. */
  release(): void;
}

/** A scene's slot for its labels, made with the scene. @internal */
export interface LabelHost<C> {
  /** The canvas the scene's engine draws into. */
  canvas: HTMLCanvasElement | OffscreenCanvas | null;
  /** Set by createLabels, null without labels. */
  labels: LabelFrame<C> | null;
}

/** Options of {@link createLabels}. */
export interface LabelsOptions {
  /**
   * The element that holds the labels. It must cover the canvas, with its top-left corner on the canvas's
   * top-left corner, and be positioned (`position: relative`, `absolute` or `fixed`), so that its children's
   * `left: 0; top: 0` is that corner. Without it, createLabels puts a `<div>` after the canvas that covers it, clips
   * to it and lets pointers through (`pointer-events: none`). Needed when the canvas is an `OffscreenCanvas`.
   * @default a `<div>` after the canvas
   */
  readonly container?: HTMLElement;
}

/** Vector of a label's place: world units of the scene. Writing a member moves the label at the next frame. */
export class LabelPosition {
  /** @internal */
  readonly _label: Label<unknown>;
  /** @internal */
  constructor(label: Label<unknown>) { this._label = label; }
  /** The place's x. */
  get x(): number { return placeOf(this._label)[this._label._slot * 3]; }
  /** The place's y. */
  get y(): number { return placeOf(this._label)[this._label._slot * 3 + 1]; }
  /** The place's z (0 in 2D). */
  get z(): number { return placeOf(this._label)[this._label._slot * 3 + 2]; }
  set x(v: number) { placeOf(this._label)[this._label._slot * 3] = v; }
  set y(v: number) { placeOf(this._label)[this._label._slot * 3 + 1] = v; }
  set z(v: number) { placeOf(this._label)[this._label._slot * 3 + 2] = v; }
  /** Sets all three numbers. Allocation-free. */
  set(x: number, y: number, z = 0): void {
    const p = placeOf(this._label), o = this._label._slot * 3;
    p[o] = x; p[o + 1] = y; p[o + 2] = z;
  }
}

/** The place array of a live label; throws for a removed one. */
function placeOf(label: Label<unknown>): Float64Array {
  const set = label._set;
  return set !== null ? set.place : removedLabel();
}

function removedLabel(): never {
  return fail('label: the label was removed (by remove(), with the object it followed, or with its scene)');
}

/**
 * One HTML element that follows a place in the scene ({@link Labels.add}). The engine moves the element after each
 * rendered frame, with the camera that drew into the canvas last.
 */
export class Label<F> {
  /** The element the label moves. */
  readonly element: HTMLElement;
  /**
   * The label's place. For a label that follows an object it is the offset in the object's own space, which turns
   * and scales with the object; else it is a place in the world.
   */
  readonly position: LabelPosition;
  /** The object the label follows, or null for a label at a place in the world. */
  readonly follow: F | null;
  /** @internal */
  _set: LabelTable<F> | null;
  /** @internal */
  _slot: number;
  /** @internal */
  constructor(set: LabelTable<F>, slot: number, element: HTMLElement, follow: F | null) {
    this._set = set;
    this._slot = slot;
    this.element = element;
    this.follow = follow;
    this.position = new LabelPosition(this as Label<unknown>);
  }

  /** Whether the place was inside the camera's view at the last frame: in front of it and inside the canvas. */
  get visible(): boolean {
    const set = this._set;
    return set !== null && set.visible[this._slot] === 1;
  }

  /** The place's x at the last frame, in CSS pixels from the canvas's left edge. A removed label keeps its last. */
  get x(): number { return this._set !== null ? this._set.x[this._slot] : this._lastX; }

  /** The place's y at the last frame, in CSS pixels from the canvas's top edge (y goes down). */
  get y(): number { return this._set !== null ? this._set.y[this._slot] : this._lastY; }

  /**
   * Whether the label shows. A disabled label hides its element and is still placed, so `visible`, `x` and `y` go on.
   * @default true
   */
  get enabled(): boolean { return this._set !== null && this._set.enabled[this._slot] === 1; }
  set enabled(v: boolean) {
    const set = this._set ?? removedLabel();
    set.enabled[this._slot] = v ? 1 : 0;
  }

  /** Whether the label was removed: by remove(), with the object it followed, or with its scene. */
  get removed(): boolean { return this._set === null; }

  /** Takes the element out of the page and ends the label. Safe to call twice. */
  remove(): void {
    const set = this._set;
    if (set !== null) dropLabel(set, this._slot);
  }

  /** @internal */
  _lastX = 0;
  /** @internal */
  _lastY = 0;
}

/** The labels of one scene, structure of arrays by slot. @internal */
export interface LabelTable<F> {
  /** Slots used so far; the frame loops over [0, count). */
  count: number;
  /** The label in each slot, null for a free one. */
  owner: (Label<F> | null)[];
  /** What each label follows, null for a place in the world. */
  follow: (F | null)[];
  /** The world place, or the offset in the followed object's space: 3 per slot. */
  place: Float64Array;
  /** The place in CSS pixels from the canvas's top-left corner, at the last frame. */
  x: Float64Array;
  y: Float64Array;
  /** 1 when the place was in view at the last frame. */
  visible: Uint8Array;
  /** 1 when the label shows (Label.enabled). */
  enabled: Uint8Array;
  /** Last written: shown (1), hidden (0), never written (−1); and the place written. */
  shown: Int8Array;
  writtenX: Float64Array;
  writtenY: Float64Array;
  /** The element of each slot, and the translate that puts its anchor on the place ('' for [0, 0]). */
  element: (LabelElement | null)[];
  anchor: string[];
  /** Free slots, a stack. */
  free: number[];
  /** Labels alive. */
  alive: number;
  /** Style writes since the labels were made (transform and visibility), for tests. */
  visibleCount: number;
  writes: number;
}

/** @internal */
export function createLabelTable<F>(capacity: number): LabelTable<F> {
  return {
    count: 0, owner: [], follow: [], place: new Float64Array(capacity * 3), x: new Float64Array(capacity), y: new Float64Array(capacity),
    visible: new Uint8Array(capacity), enabled: new Uint8Array(capacity), shown: new Int8Array(capacity), writtenX: new Float64Array(capacity),
    writtenY: new Float64Array(capacity), element: [], anchor: [], free: [], alive: 0, visibleCount: 0, writes: 0,
  };
}

function grown<T extends Float64Array | Uint8Array | Int8Array>(a: T, n: number): T {
  const b = new (a.constructor as new (n: number) => T)(n);
  b.set(a);
  return b;
}

/** A free slot for a new label, growing the table when it is full. Load time. */
function takeSlot<F>(t: LabelTable<F>): number {
  const s = t.free.pop();
  if (s !== undefined) return s;
  const n = t.x.length;
  if (t.count >= n) {
    const m = Math.max(8, n * 2);
    t.place = grown(t.place, m * 3); t.x = grown(t.x, m); t.y = grown(t.y, m); t.visible = grown(t.visible, m);
    t.enabled = grown(t.enabled, m); t.shown = grown(t.shown, m); t.writtenX = grown(t.writtenX, m); t.writtenY = grown(t.writtenY, m);
  }
  return t.count++;
}

/** @internal Ends the label in `slot`: its element leaves the page and its slot is free. */
export function dropLabel<F>(t: LabelTable<F>, slot: number): void {
  const label = t.owner[slot]!, el = t.element[slot]!;
  label._lastX = t.x[slot]; label._lastY = t.y[slot];
  label._set = null;
  t.owner[slot] = null; t.follow[slot] = null; t.element[slot] = null;
  t.visible[slot] = 0;
  t.free.push(slot);
  t.alive--;
  el.remove();
}

/** The translate that puts point `anchor` of an element (0 to 1 of its box) on the place. */
function anchorTranslate(ax: number, ay: number): string {
  return ax === 0 && ay === 0 ? '' : ` translate(${-ax * 100}%, ${-ay * 100}%)`;
}

function finitePlace(v: unknown, what: string, n: number): ArrayLike<number> {
  const a = v as ArrayLike<number>;
  if (a === null || typeof a !== 'object' || a.length !== n || !Number.isFinite(a[0]) || !Number.isFinite(a[1]) || (n === 3 && !Number.isFinite(a[2]))) {
    fail(`labels.add: ${what} must be ${n === 3 ? 'three' : 'two'} finite numbers`);
  }
  return a;
}

/** What Labels.add takes besides the element; `F` is what a label can follow. */
export interface AddLabelOptions<F> {
  /** The object to follow. Without it the label stays at `position`. */
  readonly follow?: F | null;
  /** The place in the world, for a label that follows nothing. Units of the scene. @default [0, 0, 0] */
  readonly position?: ArrayLike<number>;
  /** The place in the followed object's own space: it turns and scales with the object. @default [0, 0, 0] */
  readonly offset?: ArrayLike<number>;
  /**
   * The point of the element that stands on the place, 0 to 1 of its width and height from its top-left corner:
   * `[0.5, 1]` is the middle of its bottom edge.
   * @default [0.5, 0.5]
   */
  readonly anchor?: ArrayLike<number>;
  /** Whether the label shows (Label.enabled). @default true */
  readonly enabled?: boolean;
}

/** How a kind of scene places its labels: the projection and the check of what a label follows. @internal */
export interface LabelKind<C, F> {
  readonly dimensions?: 2 | 3;
  prune?(table: LabelTable<F>): void;
  /** Throws when `follow` is not something a label of this scene can follow. */
  checkFollow(source: unknown, follow: F): void;
  /** Fills x, y and visible of every label; drops the labels whose followed object is gone. */
  project(t: LabelTable<F>, source: unknown, camera: C, left: number, top: number, width: number, height: number): void;
}

/** The labels of one scene ({@link createLabels}). */
export class Labels<F> {
  /** @internal */
  readonly _table: LabelTable<F>;
  /** @internal */
  readonly _kind: LabelKind<unknown, F>;
  /** @internal What the projection reads: the scene's instances in 3D. */
  _source: unknown;
  /** @internal */
  _host: LabelHost<unknown> | null;
  /** @internal */
  readonly _container: LabelContainer & LabelElement;
  /** @internal Whether createLabels made the container (and removes it). */
  readonly _own: boolean;
  /** @internal */
  _observer: ResizeObserver | null = null;

  /** @internal */
  constructor(host: LabelHost<unknown>, kind: LabelKind<unknown, F>, source: unknown, options: LabelsOptions | undefined) {
    if (options !== undefined && (options === null || typeof options !== 'object')) fail('createLabels: expected an options object');
    if (host.labels !== null && !host.labels.open) fail('createLabels: the scene has labels already; add to them, or call remove() on them first');
    this._table = createLabelTable<F>(8);
    this._kind = kind;
    this._source = source;
    this._host = host;
    const given = options?.container;
    if (given !== undefined) {
      if (given === null || typeof given !== 'object' || typeof (given as { appendChild?: unknown }).appendChild !== 'function') fail('createLabels: container must be an element');
      this._container = given as unknown as LabelContainer & LabelElement;
      this._own = false;
    } else {
      this._container = defaultContainer(this, host.canvas);
      this._own = true;
    }
    const labels = this;
    host.labels = {
      get count() { return labels.count; },
      get visible() { return labels.count ? labels._table.visibleCount : 0; },
      frame(camera, left, top, width, height) {
        const t = labels._table;
        if (t.alive === 0) return;
        labels._kind.project(t, labels._source, camera, left, top, width, height);
        writeLabels(t);
      },
      hide() {
        const t = labels._table;
        t.visible.fill(0, 0, t.count);
        writeLabels(t);
      },
      prune() { labels._kind.prune?.(labels._table); },
      release() { labels.remove(); },
    };
  }

  /** The element that holds the labels: the `container` option, or the `<div>` createLabels put after the canvas. */
  get container(): HTMLElement { return this._container as unknown as HTMLElement; }

  /** Labels alive. */
  get count(): number { return this._table.alive; }

  /**
   * Adds a label: moves `element` into the container (out of where it was in the page) and moves it with a place or
   * an object after each rendered frame. The element gets `position: absolute`, `left: 0` and `top: 0`, and the engine
   * writes its `transform` and `visibility`; style it through a class or an inner element. It shows from the first
   * frame after this call. Load time: it allocates the label.
   * @param element The element to move. One element belongs to one label.
   * @param options The place or the object to follow, and the anchor. Without options the label stands at the world's origin.
   * @returns The label.
   * @throws When the labels were removed, an option is not of its type, `position` comes with `follow` or `offset`
   * without it, or `follow` is not a live object of this scene.
   * @example
   * const name = labels.add(element, { follow: crate, offset: [0, 0.8, 0], anchor: [0.5, 1] });
   */
  add(element: HTMLElement, options?: AddLabelOptions<F>): Label<F> {
    if (this._host === null) fail('labels.add: the labels were removed');
    if (element === null || typeof element !== 'object' || typeof (element as { style?: unknown }).style !== 'object') fail('labels.add: expected an element');
    if (options !== undefined && (options === null || typeof options !== 'object')) fail('labels.add: expected an options object');
    const follow = options?.follow ?? null;
    if (follow !== null) {
      if (options!.position !== undefined) fail('labels.add: a label that follows an object takes offset, not position');
      this._kind.checkFollow(this._source, follow);
    } else if (options?.offset !== undefined) fail('labels.add: offset is the place on a followed object; a label that follows nothing takes position');
    const p = follow !== null ? options!.offset : options?.position;
    const place = p === undefined ? null : finitePlace(p, follow !== null ? 'offset' : 'position', this._kind.dimensions ?? 3);
    let ax = 0.5, ay = 0.5;
    if (options?.anchor !== undefined) {
      const a = options.anchor;
      if (a === null || typeof a !== 'object' || a.length !== 2 || !Number.isFinite(a[0]) || !Number.isFinite(a[1])) fail('labels.add: anchor must be two finite numbers');
      ax = a[0]; ay = a[1];
    }
    const t = this._table;
    for (let s = 0; s < t.count; s++) if (t.element[s] === element) fail('labels.add: the element belongs to a label already');
    const s = takeSlot(t);
    const label = new Label<F>(t, s, element, follow);
    t.owner[s] = label; t.follow[s] = follow; t.element[s] = element as unknown as LabelElement; t.anchor[s] = anchorTranslate(ax, ay);
    t.place[s * 3] = place?.[0] ?? 0; t.place[s * 3 + 1] = place?.[1] ?? 0; t.place[s * 3 + 2] = place?.[2] ?? 0;
    t.x[s] = 0; t.y[s] = 0; t.visible[s] = 0; t.enabled[s] = options?.enabled === false ? 0 : 1; t.shown[s] = -1;
    t.alive++;
    const style = element.style;
    style.position = 'absolute'; style.left = '0px'; style.top = '0px'; style.visibility = 'hidden';
    this._container.appendChild(element as never);
    return label;
  }

  /**
   * Removes every label with its element, and the `<div>` createLabels made. The scene can get new labels after it.
   * Destroying the scene does the same. Safe to call twice.
   */
  readonly remove = (): void => {
    const host = this._host;
    if (host === null) return;
    const t = this._table;
    for (let s = 0; s < t.count; s++) if (t.owner[s] !== null) dropLabel(t, s);
    this._observer?.disconnect();
    this._observer = null;
    if (this._own) this._container.remove();
    if (host.labels !== null) host.labels = null;
    this._host = null;
    this._source = null;
  };
}

/**
 * @internal Writes the elements whose place moved by more than 0.1 CSS pixels or whose shown state changed; nothing else
 * touches the page. Each transform written is a new string, so this allocates only when something moved.
 */
export function writeLabels<F>(t: LabelTable<F>): void {
  const n = t.count, x = t.x, y = t.y, visible = t.visible, enabled = t.enabled, shown = t.shown, wx = t.writtenX, wy = t.writtenY;
  let writes = 0, shownCount = 0;
  for (let s = 0; s < n; s++) {
    const el = t.element[s];
    if (el === null) continue;
    const show = visible[s] & enabled[s];
    if (show !== shown[s]) {
      el.style.visibility = show === 1 ? 'visible' : 'hidden';
      shown[s] = show;
      writes++;
      if (show === 1) wx[s] = NaN; // the place is written below
    }
    if (show === 0) continue;
    shownCount++;
    const px = x[s], py = y[s];
    if (Math.abs(px - wx[s]) > 0.1 || Math.abs(py - wy[s]) > 0.1 || wx[s] !== wx[s]) {
      el.style.transform = `translate3d(${px.toFixed(2)}px, ${py.toFixed(2)}px, 0)${t.anchor[s]}`;
      wx[s] = px; wy[s] = py;
      writes++;
    }
  }
  t.visibleCount = shownCount;
  t.writes += writes;
}

/**
 * The `<div>` after the canvas that holds the labels: it covers the canvas, clips to it and lets pointers through.
 * Its place and size are measured when it is made and whenever the canvas changes size (a ResizeObserver), never
 * during a frame. A canvas that moves in the page without changing size takes the `container` option.
 */
function defaultContainer<F>(labels: Labels<F>, canvas: HTMLCanvasElement | OffscreenCanvas | null): LabelContainer & LabelElement {
  const c = canvas as HTMLCanvasElement | null;
  if (c === null || typeof (c as { after?: unknown }).after !== 'function' || c.parentNode === null || typeof document === 'undefined') {
    fail('createLabels: the canvas is not in a page; give the labels a container (createLabels(scene, { container }))');
  }
  const div = document.createElement('div');
  const s = div.style;
  s.position = 'absolute'; s.left = '0px'; s.top = '0px'; s.width = '0px'; s.height = '0px';
  s.overflow = 'hidden'; s.pointerEvents = 'none'; s.margin = '0'; s.padding = '0'; s.border = '0';
  c.after(div);
  let left = 0, top = 0;
  const fit = (): void => {
    s.position = getComputedStyle(c).position === 'fixed' ? 'fixed' : 'absolute';
    const cr = c.getBoundingClientRect(), dr = div.getBoundingClientRect();
    left += cr.left + c.clientLeft - dr.left;
    top += cr.top + c.clientTop - dr.top;
    s.left = `${left}px`; s.top = `${top}px`; s.width = `${c.clientWidth}px`; s.height = `${c.clientHeight}px`;
  };
  fit();
  if (typeof ResizeObserver === 'function') {
    labels._observer = new ResizeObserver(fit);
    labels._observer.observe(c);
  }
  return div;
}
