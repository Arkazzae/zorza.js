// HTML elements placed in a 3D scene (createPanels). Each element gets one CSS matrix that the engine's camera makes,
// written after each rendered frame. The module is loaded only by a game that imports zorzajs/css3d, and it adds no
// code to the engine: it takes the scene's slot for labels (LabelHost.labels), which the frame already calls after
// drawing and the scene releases when it is destroyed, and passes every call on to the labels of the scene.
//
// The page: one box per createPanels that covers its view and clips to it, holding a second box that keeps the elements
// in one 3D rendering context, so that they cover and cut each other by depth (clipping on that box would flatten the
// context). The box clips with `overflow: clip`, which is no scroll container, so that focusing an element past the
// edge does not scroll the view. Scene geometry does not cover the elements: the page draws them over the canvas.
//
// Writes: an element's transform only when its matrix changed, its visibility only when that changed. A still camera
// writes nothing and allocates nothing. No layout is read during a frame: sizes are the options' and the canvas is
// measured when it changes size.

import { fail } from '../core/assert.ts';
import { updateCameraSize, type Camera } from '../scene-contract/camera.ts';
import type { Scene, ViewList } from '../engine.ts';
import type { SceneNode } from '../scene/groups.ts';
import type { LabelFrame, LabelHost } from '../ui/labels.ts';
import { cssMatrix, facesViewer, frameMatrix, matrixCss, nest } from './matrix.ts';

/** An instance of the scene (an object from `scene.add`) or a node of a group. @experimental */
export type PanelTarget = ReturnType<Scene['add']> | SceneNode;

/**
 * Which canvas view the panels are drawn over: view `index` of a list from `engine.prepareViews`, or a camera and its
 * rectangle in output pixels from the canvas's top-left corner, as `CameraView.rect` gives it. @experimental
 */
export type PanelsView =
  | { readonly list: ViewList; readonly index: number }
  | { readonly camera: Camera; readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } };

/** Options of {@link createPanels}. @experimental */
export interface PanelsOptions {
  /**
   * The element that holds the panels. It must cover the canvas, with its top-left corner on the canvas's top-left
   * corner, and be positioned. Without it, createPanels puts its own box after the canvas. Needed when the canvas is
   * not in the page. Put it before the canvas to draw the panels under a transparent canvas.
   * @default a box after the canvas
   */
  readonly container?: HTMLElement;
  /** The canvas view the panels belong to. @default the whole canvas, or the view list's last canvas view */
  readonly view?: PanelsView;
}

/** Options of {@link Panels.add}. @experimental */
export interface PanelOptions {
  /** The element's width, CSS pixels. The panel sets it, so no layout is ever read. */
  readonly width: number;
  /** The element's height, CSS pixels. */
  readonly height: number;
  /** World units per CSS pixel. @default 0.01 */
  readonly unit?: number;
  /** The centre in the world, or in the parent's frame. Not with `follow`. @default [0, 0, 0] */
  readonly position?: ArrayLike<number>;
  /** The rotation in the world, or in the parent's or the followed object's frame. @default [0, 0, 0, 1] */
  readonly quaternion?: ArrayLike<number>;
  /** The object whose space the panel stands in: it moves, turns and scales with it. */
  readonly follow?: PanelTarget | null;
  /** The centre in the followed object's own space. @default [0, 0, 0] */
  readonly offset?: ArrayLike<number>;
  /** A panel of the same Panels whose frame this one stands in. Not with `follow`. */
  readonly parent?: Panel | null;
  /** Whether the panel shows (Panel.enabled). @default true */
  readonly enabled?: boolean;
}

/** One element placed in the scene ({@link Panels.add}). @experimental */
export class Panel {
  /** The element the panel moves. */
  readonly element: HTMLElement;
  /** The centre: in the world, in the parent's frame, or, for a follower, in the followed object's own space. */
  readonly position = new Float64Array(3);
  /** The rotation in the same frame, as a quaternion [x, y, z, w]. */
  readonly quaternion = new Float64Array(4);
  /** The object the panel follows, or null. */
  readonly follow: PanelTarget | null;
  /** The panel it is nested in, or null. */
  readonly parent: Panel | null;
  /** Whether the panel shows; a disabled panel and the panels nested in it are hidden. @default true */
  enabled: boolean;
  /** @internal [width, height, unit, view width, view height, depth scale]. */
  readonly _size = new Float64Array(6);
  /** @internal Its frame in the world at the last frame. */
  readonly _place = new Float64Array(16);
  /** @internal */
  readonly _matrix = new Float64Array(16);
  /** @internal The matrix the element has. */
  readonly _written = new Float64Array(16).fill(NaN);
  /** @internal Last written: shown (true), hidden (false). */
  _shown = false;
  /** @internal False while the panel or what it stands on is hidden: nested panels hide with it. */
  _open = false;
  /** @internal */
  _layer: Layer | null;

  /** @internal */
  constructor(layer: Layer, element: HTMLElement, options: PanelOptions, follow: PanelTarget | null, parent: Panel | null) {
    this._layer = layer;
    this.element = element;
    this.follow = follow;
    this.parent = parent;
    this.enabled = options.enabled !== false;
    this._size[0] = options.width;
    this._size[1] = options.height;
  }

  /** World units per CSS pixel. */
  get unit(): number { return this._size[2]; }
  set unit(v: number) {
    if (!(v > 0 && v < Infinity)) fail(`panel: unit must be positive, not ${v}`);
    this._size[2] = v;
  }

  /** The element's width, CSS pixels. */
  get width(): number { return this._size[0]; }
  /** The element's height, CSS pixels. */
  get height(): number { return this._size[1]; }
  /** Whether the element showed at the last frame: its front towards the camera, not wholly behind it, not hidden. */
  get visible(): boolean { return this._shown && this._layer !== null && this._layer.displayed; }
  /** Whether the panel was removed: by remove(), with its parent, with the object it followed, or with its scene. */
  get removed(): boolean { return this._layer === null; }

  /** Takes the element out of the page and ends the panel and the panels nested in it. Safe to call twice. */
  remove(): void {
    const layer = this._layer;
    if (layer === null) return;
    this._layer = null;
    const panels = layer.panels;
    panels.splice(panels.indexOf(this), 1);
    for (const child of panels.filter((p) => p.parent === this)) child.remove();
    this.element.remove();
  }
}

/** What a followed object is read through: the scene's instances. Their arrays are replaced when storage grows. */
interface Instances {
  readonly transforms: Float32Array;
  readonly slotMask: number;
  readonly visible: ArrayLike<number>;
  readonly st?: { readonly ratios: Float32Array } | null;
}

/** What createPanels reads from a scene. */
interface PanelScene {
  readonly destroyed: boolean;
  readonly internal: { readonly dynamic: Instances };
  readonly labelHost: LabelHost<Camera>;
}

/** frameMatrix's input. */
const pose = new Float64Array(10);

/**
 * The followed object's frame into `out`; false when it is hidden. An instance gives its transform, per-axis ratios
 * included, a group node its world pose.
 */
function followedFrame(out: Float64Array, inst: Instances, target: PanelTarget): boolean {
  let shown: boolean;
  if ('_g' in target) {
    const w = target._w, l = target._l, s = target._parent === null ? 1 : target._parent._w[3];
    pose[0] = w[0]; pose[1] = w[1]; pose[2] = w[2];
    pose[3] = w[4]; pose[4] = w[5]; pose[5] = w[6]; pose[6] = w[7];
    // Scale on each axis is the node's own (l[3 … 5]) under the parent's uniform one.
    pose[7] = s * l[3]; pose[8] = s * l[4]; pose[9] = s * l[5];
    shown = target._shown;
  } else {
    const slot = target._handle & inst.slotMask, tr = inst.transforms, b = slot * 8, st = inst.st;
    pose[0] = tr[b]; pose[1] = tr[b + 1]; pose[2] = tr[b + 2];
    pose[3] = tr[b + 4]; pose[4] = tr[b + 5]; pose[5] = tr[b + 6]; pose[6] = tr[b + 7];
    pose[7] = pose[8] = pose[9] = tr[b + 3];
    if (st !== undefined && st !== null) {
      pose[7] *= st.ratios[slot * 4]; pose[8] *= st.ratios[slot * 4 + 1]; pose[9] *= st.ratios[slot * 4 + 2];
    }
    shown = inst.visible[slot] !== 0;
  }
  frameMatrix(out, pose);
  return shown;
}

/** The followed object's frame of the panel being placed. */
const base = new Float64Array(16);

/** The panels of one createPanels: one view of one canvas. */
interface Layer {
  readonly panels: Panel[];
  /** The box that covers the view, and clips to it. */
  readonly box: HTMLElement;
  /** The box inside it that holds the elements: one 3D rendering context. */
  readonly inner: HTMLElement;
  view: PanelsView | null;
  /** Measured: the canvas's size in CSS pixels, and where its corner is from the box's parent. */
  width: number;
  height: number;
  left: number;
  top: number;
  /** The box as written: left, top, width, height; and whether the elements are displayed. */
  readonly rect: Float64Array;
  displayed: boolean;
}

/** The scene's label slot, shared by its labels and its panels. */
interface Hub {
  labels: LabelFrame<Camera> | null;
  readonly layers: Panels[];
}

const hubs = new WeakMap<object, Hub>();

/** Takes the scene's label slot: what createLabels writes to it is kept, and the frame calls both. */
function hubOf(host: LabelHost<Camera>): Hub {
  const found = hubs.get(host);
  if (found !== undefined) return found;
  const hub: Hub = { labels: host.labels, layers: [] };
  const frame: LabelFrame<Camera> = {
    get open() { return hub.labels === null; },
    get count() { return hub.labels?.count ?? 0; },
    get visible() { return hub.labels?.visible ?? 0; },
    // The engine's frame() draws over the whole canvas and leaves the canvas's size out: it is the rectangle's.
    frame(camera, left, top, width, height, canvasWidth = width, canvasHeight = height) {
      hub.labels?.frame(camera, left, top, width, height);
      for (let i = 0; i < hub.layers.length; i++) hub.layers[i]._frame(camera, left, top, width, height, canvasWidth, canvasHeight);
    },
    hide() {
      hub.labels?.hide();
      for (let i = 0; i < hub.layers.length; i++) hub.layers[i]._display(false);
    },
    prune() {
      hub.labels?.prune();
      for (let i = 0; i < hub.layers.length; i++) hub.layers[i]._prune();
    },
    release() {
      while (hub.layers.length > 0) hub.layers[hub.layers.length - 1].remove();
      hub.labels?.release();
    },
  };
  Object.defineProperty(host, 'labels', { configurable: true, enumerable: true, get: () => frame, set: (v: LabelFrame<Camera> | null) => { hub.labels = v; } });
  hubs.set(host, hub);
  return hub;
}

/** Gives the label slot back to the labels alone. */
function leaveHub(host: LabelHost<Camera>, hub: Hub): void {
  Object.defineProperty(host, 'labels', { configurable: true, enumerable: true, writable: true, value: hub.labels });
  hubs.delete(host);
}

function finite(v: unknown, n: number, what: string): ArrayLike<number> {
  const a = v as ArrayLike<number>;
  if (a === null || typeof a !== 'object' || a.length !== n) fail(`panels: ${what} must be ${n} finite numbers`);
  for (let i = 0; i < n; i++) if (!Number.isFinite(a[i])) fail(`panels: ${what} must be ${n} finite numbers`);
  return a;
}

function checkView(view: PanelsView): PanelsView {
  if (view === null || typeof view !== 'object') fail('panels: view must be { list, index } or { camera, rect }');
  if ('list' in view) {
    const { list, index } = view;
    if (list === null || typeof list !== 'object' || !Array.isArray(list.views)) fail('panels: view.list must come from engine.prepareViews');
    if (list.released) fail('panels: view.list was released');
    if (!(Number.isInteger(index) && index >= 0 && index < list.views.length)) fail(`panels: view.index ${index} out of range (the list has ${list.views.length})`);
    const destination = list.views[index].destination ?? -1;
    if (destination !== -1) fail(`panels: view ${index} draws into texture target ${destination}, and elements stand only over the canvas`);
    return { list, index };
  }
  const { camera, rect } = view;
  if (camera === null || typeof camera !== 'object' || !(camera.viewProj instanceof Float32Array)) fail('panels: view.camera must be a camera');
  if (rect === null || typeof rect !== 'object') fail('panels: view.rect must be { x, y, width, height }');
  const { x, y, width, height } = rect;
  if (!(Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0 && width < Infinity && height < Infinity)) fail('panels: view.rect must have a finite place and a positive size');
  return { camera, rect: { x, y, width, height } };
}

function sameView(a: PanelsView | null, b: PanelsView | null): boolean {
  if (a === null || b === null) return a === b;
  if ('list' in a) return 'list' in b && a.list === b.list && a.index === b.index;
  return !('list' in b) && a.camera === b.camera && a.rect.x === b.rect.x && a.rect.y === b.rect.y && a.rect.width === b.rect.width && a.rect.height === b.rect.height;
}

/** The elements placed in a scene over one view ({@link createPanels}). @experimental */
export class Panels {
  /** @internal */
  readonly _layer: Layer;
  /** @internal */
  readonly _dynamic: Instances;
  /** @internal */
  _host: LabelHost<Camera> | null;
  /** @internal */
  readonly _canvas: HTMLCanvasElement | OffscreenCanvas;
  /** @internal The element whose content box is the canvas's: the container, or the canvas. */
  readonly _measured: HTMLElement;
  /** @internal Whether the box stands in the game's container, at its corner. */
  readonly _contained: boolean;
  /** @internal */
  _observer: ResizeObserver | null = null;

  /** @internal */
  constructor(host: LabelHost<Camera>, dynamic: Instances, options: PanelsOptions) {
    const view = options.view === undefined ? null : checkView(options.view);
    if (hubs.get(host)?.layers.some((l) => sameView(l._layer.view, view))) {
      fail('createPanels: the scene has panels for this view already; add to them, or call remove() on them first');
    }
    const given = options.container;
    if (given !== undefined && (given === null || typeof given !== 'object' || typeof (given as { appendChild?: unknown }).appendChild !== 'function')) {
      fail('createPanels: container must be an element');
    }
    const canvas = host.canvas as HTMLCanvasElement;
    if (given === undefined && (typeof (canvas as { after?: unknown }).after !== 'function' || canvas.parentNode === null)) {
      fail('createPanels: the canvas is not in a page; give the panels a container (createPanels(scene, { container }))');
    }
    const box = document.createElement('div'), inner = document.createElement('div');
    box.style.cssText = 'position:absolute;left:0px;top:0px;width:0px;height:0px;margin:0;padding:0;border:0;overflow:clip;pointer-events:none';
    inner.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;transform-style:preserve-3d;pointer-events:none';
    box.appendChild(inner);
    if (given === undefined) canvas.after(box);
    else given.appendChild(box);
    this._host = host;
    this._dynamic = dynamic;
    this._canvas = canvas;
    this._measured = given ?? canvas;
    this._contained = given !== undefined;
    this._layer = { panels: [], box, inner, view, width: 0, height: 0, left: 0, top: 0, rect: new Float64Array(4), displayed: true };
    this.fit();
    if (typeof ResizeObserver === 'function') {
      this._observer = new ResizeObserver(() => this.fit());
      this._observer.observe(this._measured);
    }
    hubOf(host).layers.push(this);
  }

  /** The box that covers the view and clips to it. */
  get container(): HTMLElement { return this._layer.box; }

  /** Panels alive. */
  get count(): number { return this._layer.panels.length; }

  /**
   * Places `element` in the scene: moves it into the panels' box (out of where it was in the page) and gives it a CSS
   * matrix after each rendered frame. The element gets its size, `position: absolute`, `transform-origin: 0 0`,
   * `pointer-events: auto` and `backface-visibility: hidden`, and the engine writes its `transform` and `visibility`.
   * It shows from the first frame after this call. Elements take the Tab order of the calls. Load time.
   * @param element The element to place. One element belongs to one panel.
   * @param options The size, and where the panel stands: `position` in the world, `follow` with `offset`, or `parent`.
   * @returns The panel.
   * @throws {EngineError} When the panels were removed or an option is not of its type, `follow` is not a live object
   * of this scene, or `parent` is not a live panel of these panels.
   * @example
   * const screen = panels.add(element, { width: 320, height: 180, follow: kiosk, offset: [0, 1.4, 0.3] });
   */
  add(element: HTMLElement, options: PanelOptions): Panel {
    if (this._host === null) fail('panels.add: the panels were removed');
    if (element === null || typeof element !== 'object' || typeof (element as { style?: unknown }).style !== 'object') fail('panels.add: expected an element');
    if (options === null || typeof options !== 'object') fail('panels.add: expected an options object with width and height');
    const { width, height, unit = 0.01 } = options;
    if (!(width > 0 && height > 0 && width < Infinity && height < Infinity)) fail('panels.add: width and height must be positive numbers');
    if (!(unit > 0 && unit < Infinity)) fail(`panels.add: unit must be positive, not ${unit}`);
    const panels = this._layer.panels;
    const follow = options.follow ?? null, parent = options.parent ?? null;
    if (follow !== null) {
      if (parent !== null) fail('panels.add: a panel follows an object or stands in a parent panel, not both');
      if (options.position !== undefined) fail('panels.add: a panel that follows an object takes offset, not position');
      const dyn = '_g' in Object(follow) ? (follow as SceneNode)._g.scene.dyn : (follow as ReturnType<Scene['add']>)._root?.dyn;
      if ((dyn as unknown) !== this._dynamic || !follow.alive) fail('panels.add: follow must be a live object or group node of this scene');
    } else if (options.offset !== undefined) fail('panels.add: offset is the place on a followed object; a panel that follows nothing takes position');
    if (parent !== null && parent._layer !== this._layer) fail('panels.add: parent must be a live panel of these panels');
    const given = follow !== null ? options.offset : options.position;
    const position = given === undefined ? null : finite(given, 3, follow !== null ? 'offset' : 'position');
    const turn = options.quaternion === undefined ? null : finite(options.quaternion, 4, 'quaternion');
    if (turn !== null && turn[0] === 0 && turn[1] === 0 && turn[2] === 0 && turn[3] === 0) fail('panels.add: quaternion must not be all 0');
    for (const p of panels) if (p.element === element) fail('panels.add: the element belongs to a panel already');
    const panel = new Panel(this._layer, element, options, follow, parent);
    panel._size[2] = unit;
    if (position !== null) panel.position.set(position);
    if (turn !== null) panel.quaternion.set(turn);
    else panel.quaternion[3] = 1;
    const style = element.style;
    style.position = 'absolute'; style.left = '0px'; style.top = '0px'; style.margin = '0px'; style.boxSizing = 'border-box';
    style.width = `${width}px`; style.height = `${height}px`; style.transformOrigin = '0 0';
    style.pointerEvents = 'auto'; style.backfaceVisibility = 'hidden'; style.visibility = 'hidden';
    this._layer.inner.appendChild(element);
    panels.push(panel);
    return panel;
  }

  /**
   * Moves the panels to another canvas view, or back to the whole canvas with null. A view list made again after a
   * resize needs this call: the panels keep their elements.
   */
  setView(view: PanelsView | null): void {
    if (this._host === null) fail('panels.setView: the panels were removed');
    const next = view === null ? null : checkView(view);
    if (hubs.get(this._host)!.layers.some((l) => l !== this && sameView(l._layer.view, next))) fail('panels.setView: the scene has other panels for this view');
    this._layer.view = next;
  }

  /**
   * Measures the canvas again. Its size is followed by itself (a ResizeObserver); call this after the canvas moved in
   * the page without changing size.
   */
  fit(): void {
    const layer = this._layer, target = this._measured;
    const style = getComputedStyle(target);
    if (!this._contained) layer.box.style.position = style.position === 'fixed' ? 'fixed' : 'absolute';
    const outer = target.getBoundingClientRect();
    const px = (name: string): number => parseFloat(style.getPropertyValue(name)) || 0;
    // The content box, which the drawing buffer is stretched over, to a fraction of a pixel.
    const insetLeft = px('border-left-width') + px('padding-left'), insetTop = px('border-top-width') + px('padding-top');
    layer.width = Math.max(0, outer.width - insetLeft - px('border-right-width') - px('padding-right'));
    layer.height = Math.max(0, outer.height - insetTop - px('border-bottom-width') - px('padding-bottom'));
    if (this._contained) {
      // A child's left: 0 is the padding edge; the content box starts inside it.
      const x = layer.rect[0] - layer.left, y = layer.rect[1] - layer.top;
      layer.left = px('padding-left');
      layer.top = px('padding-top');
      this._writeBox(layer.left + x, layer.top + y, layer.rect[2], layer.rect[3]);
      return;
    }
    // Where the box's containing block begins: the box stands at rect[0], rect[1] from it.
    const box = layer.box.getBoundingClientRect(), x = layer.rect[0] - layer.left, y = layer.rect[1] - layer.top;
    layer.left = outer.left + insetLeft - (box.left - layer.rect[0]);
    layer.top = outer.top + insetTop - (box.top - layer.rect[1]);
    this._writeBox(layer.left + x, layer.top + y, layer.rect[2], layer.rect[3]);
  }

  /** Removes every panel with its element, and the box. Destroying the scene does the same. Safe to call twice. */
  readonly remove = (): void => {
    const host = this._host;
    if (host === null) return;
    const panels = this._layer.panels;
    while (panels.length > 0) panels[panels.length - 1].remove();
    this._observer?.disconnect();
    this._observer = null;
    this._layer.box.remove();
    this._host = null;
    const hub = hubs.get(host)!;
    hub.layers.splice(hub.layers.indexOf(this), 1);
    if (hub.layers.length === 0) leaveHub(host, hub);
  };

  /** @internal */
  _display(shown: boolean): void {
    const layer = this._layer;
    if (layer.displayed === shown) return;
    layer.displayed = shown;
    // The inner box: the outer one keeps its place, so that fit() can still measure it.
    layer.inner.style.display = shown ? '' : 'none';
  }

  /** @internal Drops the panels whose followed object is gone. */
  _prune(): void {
    const panels = this._layer.panels;
    for (let i = 0; i < panels.length; i++) {
      const follow = panels[i].follow;
      // Nested panels were added later, so removing them leaves the earlier indices.
      if (follow !== null && !follow.alive) panels[i--].remove();
    }
  }

  /** @internal Writes the box's style where it differs from what it has. */
  _writeBox(x: number, y: number, width: number, height: number): void {
    const rect = this._layer.rect, style = this._layer.box.style;
    if (rect[0] !== x) { rect[0] = x; style.left = `${x}px`; }
    if (rect[1] !== y) { rect[1] = y; style.top = `${y}px`; }
    if (rect[2] !== width) { rect[2] = width; style.width = `${width}px`; }
    if (rect[3] !== height) { rect[3] = height; style.height = `${height}px`; }
  }

  /**
   * @internal Places and writes every panel. `camera` drew into the rectangle `left`, `top`, `width`, `height` of the
   * canvas, CSS pixels of the engine's viewport, `canvasWidth` × `canvasHeight`: what a layer without a view of its own
   * follows. The page may show the canvas at another size than the viewport, so the rectangle is scaled to what was
   * measured.
   */
  _frame(camera: Camera, left: number, top: number, width: number, height: number, canvasWidth: number, canvasHeight: number): void {
    const layer = this._layer, view = layer.view;
    let drawn = camera, restoreWidth = 0, restoreHeight = 0;
    let x = left, y = top, w = width, h = height;
    if (view === null) {
      // A rectangle over the whole canvas takes the measured size as it is, with no rounding of a product.
      const kx = layer.width / canvasWidth, ky = layer.height / canvasHeight;
      x = left * kx; y = top * ky;
      w = width === canvasWidth ? layer.width : width * kx;
      h = height === canvasHeight ? layer.height : height * ky;
    } else {
      let rect;
      if ('list' in view) {
        const list = view.list;
        if (list.released) { this._display(false); return; }
        const views = list.views;
        rect = list.rects[view.index];
        drawn = views[view.index].camera;
        // A later view that used the same camera left it with that view's aspect.
        let last = views.length - 1;
        while (last > view.index && views[last].camera !== drawn) last--;
        if (last > view.index) {
          restoreWidth = list.rects[last].width; restoreHeight = list.rects[last].height;
          updateCameraSize(drawn, rect.width, rect.height);
        }
      } else {
        rect = view.rect;
        drawn = view.camera;
      }
      // Output pixels to CSS pixels.
      const kx = layer.width / this._canvas.width, ky = layer.height / this._canvas.height;
      x = rect.x * kx; y = rect.y * ky; w = rect.width * kx; h = rect.height * ky;
    }
    this._display(true);
    this._writeBox(layer.left + x, layer.top + y, w, h);
    this._prune();
    this._place(drawn, w, h);
    if (restoreWidth !== 0) updateCameraSize(drawn, restoreWidth, restoreHeight);
  }

  /** @internal */
  _place(camera: Camera, width: number, height: number): void {
    const panels = this._layer.panels, viewProj = camera.viewProj, inst = this._dynamic;
    const depthScale = camera.projection === 'perspective' ? 1000 / camera.near : 1000;
    // In order of adding, so a parent's frame is this frame's before a child reads it.
    for (let i = 0; i < panels.length; i++) {
      const p = panels[i], place = p._place, size = p._size;
      let open = p.enabled;
      pose.set(p.position);
      pose[3] = p.quaternion[0]; pose[4] = p.quaternion[1]; pose[5] = p.quaternion[2]; pose[6] = p.quaternion[3];
      pose[7] = pose[8] = pose[9] = 1;
      frameMatrix(place, pose);
      if (p.follow !== null) {
        open = followedFrame(base, inst, p.follow) && open;
        nest(place, base);
        // An odd number of negative axes mirrors the frame: the panel's front would be on the side away from the
        // object's +Z, and its text back to front. Its own x axis is turned round.
        if (pose[7] * pose[8] * pose[9] < 0) { place[0] = -place[0]; place[1] = -place[1]; place[2] = -place[2]; }
      } else if (p.parent !== null) {
        open = p.parent._open && open;
        nest(place, p.parent._place);
      }
      p._open = open;
      let shown = open;
      if (open) {
        size[3] = width; size[4] = height; size[5] = depthScale;
        const m = p._matrix, written = p._written;
        cssMatrix(m, viewProj, place, size);
        shown = facesViewer(m, size);
        if (shown) {
          let k = 0;
          while (k < 16 && m[k] === written[k]) k++;
          if (k < 16) {
            written.set(m);
            p.element.style.transform = matrixCss(m);
          }
        }
      }
      if (shown !== p._shown) {
        p._shown = shown;
        p.element.style.visibility = shown ? 'visible' : 'hidden';
      }
    }
  }
}

/**
 * Creates the panels of a scene: HTML elements that stand in the scene, turned and foreshortened by the camera. After
 * each rendered frame the engine gives every element its CSS matrix. Scene geometry cannot cover an element: it is
 * drawn over the canvas. A scene has one set of panels per view.
 * @param scene The scene the panels stand in. Destroying it removes them.
 * @param options The element that holds them and the canvas view they belong to.
 * @returns The panels; add one with `panels.add(element, options)`.
 * @throws {EngineError} In a worker or without a DOM, when the scene was destroyed, when it has panels for the view
 * already, for a bad view, or, without `container`, when the canvas is not in a page.
 * @experimental
 * @example
 * const panels = createPanels(scene);
 * panels.add(menu, { width: 240, height: 150, position: [0, 1.5, 0] });
 */
export function createPanels(scene: Scene, options: PanelsOptions = {}): Panels {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    fail('createPanels: HTML elements need a page (a DOM): call it on the main thread, not in a worker or in Node');
  }
  const sc = scene as unknown as PanelScene;
  if (sc === null || typeof sc !== 'object' || sc.labelHost === undefined) fail('createPanels: expected a scene from engine.createScene');
  if (sc.destroyed) fail('createPanels: the scene was destroyed');
  if (options === null || typeof options !== 'object') fail('createPanels: expected an options object');
  return new Panels(sc.labelHost, sc.internal.dynamic, options);
}
