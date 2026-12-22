// DOM elements placed in a 3D scene over the engine's canvas. Main thread only: it writes styles. Call update() after
// engine.frame(), when the camera is the one that drew. A layer covers one view of one canvas: an element stands in
// one place in the page, so a split screen takes a layer and its own elements per view.
//
// The layer is two boxes. The outer one covers the view and clips to it. The inner one keeps the elements in one 3D
// rendering context, so that they cover and cut each other by depth; clipping on that box would flatten the context.
// Scene geometry does not cover the elements: they are drawn over the canvas.

import { fail } from '../../src/core/assert.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import { cssMatrix, matrixCss, placeMatrix } from './css-3d-math.ts';

/** What {@link Css3dLayer.add} takes besides the element. */
export interface PanelOptions {
  /** The element's size, CSS pixels. The layer sets it, so no layout is ever read. */
  readonly width: number;
  readonly height: number;
  /** World units per CSS pixel. @default 0.01 */
  readonly unit?: number;
  /** The centre, in the world or in the parent's frame. @default [0, 0, 0] */
  readonly position?: ArrayLike<number>;
  /** @default [0, 0, 0, 1] */
  readonly quaternion?: ArrayLike<number>;
  /** The panel whose frame this one moves and turns with. It was added before. */
  readonly parent?: Panel | null;
}

/** An element placed by a layer ({@link Css3dLayer.add}). */
export interface Panel {
  readonly element: HTMLElement;
  readonly width: number;
  readonly height: number;
  unit: number;
  /** Write and the next update() moves the element. */
  readonly position: Float64Array;
  readonly quaternion: Float64Array;
  /** The frame in the world at the last update(). */
  readonly place: Float64Array;
  remove(): void;
}

/** The elements over one view of one canvas ({@link createCss3dLayer}). */
export interface Css3dLayer {
  /** The outer box. */
  readonly container: HTMLElement;
  add(element: HTMLElement, options: PanelOptions): Panel;
  /** The view's rectangle in CSS pixels from the canvas's top-left corner; without it, the whole canvas. */
  setView(rect: { x: number; y: number; width: number; height: number } | null): void;
  /** Measures the canvas again. Its size is followed by itself; call this after it moved in the page. */
  fit(): void;
  /** Writes each element's matrix for this camera. An element is written only when its matrix changed. */
  update(camera: Pick<Camera, 'viewProj' | 'projection' | 'near'>): void;
  /** Style writes so far. */
  readonly writes: number;
  remove(): void;
}

interface Entry extends Panel {
  readonly parent: Entry | null;
  readonly matrix: Float64Array;
  readonly written: Float64Array;
}

/**
 * A layer over `canvas`, put after it in the page. With `before` it goes in front of the canvas in page order, so that
 * a transparent canvas is drawn over the elements.
 */
export function createCss3dLayer(canvas: HTMLCanvasElement, options: { readonly before?: boolean } = {}): Css3dLayer {
  if (!canvas.parentNode) fail('css 3d: the canvas is not in a page');
  const outer = document.createElement('div'), inner = document.createElement('div');
  outer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;margin:0;padding:0;border:0;overflow:hidden;pointer-events:none';
  inner.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;transform-style:preserve-3d;pointer-events:none';
  outer.append(inner);
  if (options.before) canvas.before(outer);
  else canvas.after(outer);
  const panels: Entry[] = [];
  let view: { x: number; y: number; width: number; height: number } | null = null;
  let left = 0, top = 0, width = 0, height = 0, writes = 0;

  const fit = (): void => {
    const canvasBox = canvas.getBoundingClientRect(), box = outer.getBoundingClientRect();
    const style = getComputedStyle(canvas);
    // The content box, which the drawing buffer is stretched over, to a fraction of a pixel.
    const px = (name: string): number => parseFloat(style.getPropertyValue(name)) || 0;
    const insetLeft = px('border-left-width') + px('padding-left'), insetTop = px('border-top-width') + px('padding-top');
    width = view?.width ?? canvasBox.width - insetLeft - px('border-right-width') - px('padding-right');
    height = view?.height ?? canvasBox.height - insetTop - px('border-bottom-width') - px('padding-bottom');
    left += canvasBox.left + insetLeft + (view?.x ?? 0) - box.left;
    top += canvasBox.top + insetTop + (view?.y ?? 0) - box.top;
    outer.style.left = `${left}px`; outer.style.top = `${top}px`;
    outer.style.width = `${width}px`; outer.style.height = `${height}px`;
    for (const panel of panels) panel.written[15] = NaN;
  };
  fit();
  const observer = new ResizeObserver(fit);
  observer.observe(canvas);

  return {
    container: outer,
    get writes() { return writes; },
    fit,
    setView(rect) { view = rect === null ? null : { ...rect }; fit(); },
    add(element, o) {
      if (!(o.width > 0 && o.height > 0 && Number.isFinite(o.width) && Number.isFinite(o.height))) fail('css 3d: add needs a positive width and height');
      const unit = o.unit ?? 0.01;
      if (!(unit > 0 && unit < Infinity)) fail(`css 3d: unit must be positive, not ${unit}`);
      if (panels.some((p) => p.element === element)) fail('css 3d: the element is in the layer already');
      const parent = (o.parent ?? null) as Entry | null;
      if (parent !== null && !panels.includes(parent)) fail('css 3d: the parent is not a panel of this layer');
      const position = Float64Array.from(o.position ?? [0, 0, 0]), quaternion = Float64Array.from(o.quaternion ?? [0, 0, 0, 1]);
      if (position.length !== 3 || !position.every(Number.isFinite)) fail('css 3d: position must be three finite numbers');
      if (quaternion.length !== 4 || !quaternion.every(Number.isFinite) || quaternion.every((v) => v === 0)) fail('css 3d: quaternion must be four finite numbers, not all 0');
      Object.assign(element.style, {
        position: 'absolute', left: '0px', top: '0px', margin: '0', boxSizing: 'border-box', width: `${o.width}px`, height: `${o.height}px`,
        transformOrigin: '0 0', pointerEvents: 'auto', backfaceVisibility: 'hidden', visibility: 'hidden',
      });
      inner.append(element);
      const panel: Entry = {
        element, width: o.width, height: o.height, unit, position, quaternion, parent,
        place: new Float64Array(16), matrix: new Float64Array(16), written: new Float64Array(16).fill(NaN),
        remove() {
          const at = panels.indexOf(panel);
          if (at < 0) return;
          // Panels nested in this one go with it.
          for (const child of panels.filter((p) => p.parent === panel)) child.remove();
          panels.splice(panels.indexOf(panel), 1);
          element.remove();
        },
      };
      panels.push(panel);
      return panel;
    },
    update(camera) {
      const depthScale = camera.projection === 'perspective' ? 1000 / camera.near : 1000;
      // In order of adding, so a parent's place is this frame's before a child reads it.
      for (let i = 0; i < panels.length; i++) {
        const p = panels[i];
        placeMatrix(p.place, p.position, p.quaternion, p.parent === null ? null : p.parent.place);
        cssMatrix(p.matrix, camera.viewProj, p.place, p.width, p.height, p.unit, width, height, depthScale);
        let same = true;
        for (let k = 0; k < 16 && same; k++) same = p.matrix[k] === p.written[k];
        if (same) continue;
        p.written.set(p.matrix);
        p.element.style.transform = matrixCss(p.matrix);
        // With no corner in front of the camera there is nothing to draw.
        const m = p.matrix, u = p.width, v = p.height;
        p.element.style.visibility = m[15] > 0 || m[3] * u + m[15] > 0 || m[7] * v + m[15] > 0 || m[3] * u + m[7] * v + m[15] > 0 ? 'visible' : 'hidden';
        writes++;
      }
    },
    remove() {
      observer.disconnect();
      panels.length = 0;
      outer.remove();
    },
  };
}
