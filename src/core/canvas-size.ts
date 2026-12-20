// The engine follows the CSS size and pixel ratio of its canvas, for both the 3D and the 2D engine, until the game sets
// a size itself. Only a canvas whose size the page did not choose is followed: one with no `width` and no `height`
// attribute when the engine is made. Setting canvas.width in script sets the attribute, so hasAttribute tells.
//
// The observer only records the size. The backing store is written at the start of the next frame, just before it is
// drawn: written in the observer's callback, it would clear the canvas after its frame was drawn and before it was
// shown, and a window being dragged would flicker.
//
// A canvas without a CSS size takes its size from its attributes: at a pixel ratio of 2, writing 600 makes it 600 CSS
// pixels wide, the observer fires again, and it grows without end. Such a canvas is recognised once, by writing a
// different size and measuring again, also at a ratio of 1, and its CSS size is pinned (style.width, style.height) to
// what it was. Only the axis that moved is pinned.

/** What the engine gives: where its cap on the pixel ratio lives, and where the CSS size goes. */
export interface CanvasSizeHost {
  /** Read at each write, so a later change to the cap takes effect. */
  readonly knobs: { readonly maxDpr: number };
  /** The canvas's CSS size changed (anchors and the 2D camera work in CSS pixels). */
  css(width: number, height: number): void;
  /** Request a frame without clearing the canvas in the observer. */
  pending(): void;
}

/** Whether the engine follows this canvas: a page canvas without size attributes, in a browser with ResizeObserver. */
export function followsCanvas(canvas: HTMLCanvasElement | OffscreenCanvas): canvas is HTMLCanvasElement {
  return typeof ResizeObserver === 'function' && typeof HTMLCanvasElement === 'function' && canvas instanceof HTMLCanvasElement
    && !canvas.hasAttribute('width') && !canvas.hasAttribute('height');
}

/**
 * Follows `canvas` (see followsCanvas): measures it now and writes its size, so the first frame is right, then records
 * each new size for apply() at the start of a frame.
 */
export class CanvasSize {
  readonly #canvas: HTMLCanvasElement;
  readonly #host: CanvasSizeHost;
  readonly #observer: ResizeObserver;
  // −0 is a heap number, so V8 gives these fields a double representation from the start and stores later values in
  // place: a field that starts as a small integer boxes every fraction written to it.
  /** CSS size of the content box; 0 until the canvas has an area. */
  #cssWidth = -0;
  #cssHeight = -0;
  /** Device pixels of the content box from the observer, 0 where the browser does not give them. */
  #deviceWidth = -0;
  #deviceHeight = -0;
  /** Device pixels per CSS pixel when the size was recorded. */
  #ratio = -0;
  /** The cap the last write used. */
  #maxDpr = -0;
  /** The size the engine last wrote: a different one was the game's. */
  #writtenWidth = 0;
  #writtenHeight = 0;
  #pending = false;
  #probed = false;
  #ended = false;
  /** The inline style.width and style.height before the engine pinned them, or null where it did not. */
  #styleWidth: string | null = null;
  #styleHeight: string | null = null;

  constructor(canvas: HTMLCanvasElement, host: CanvasSizeHost) {
    this.#canvas = canvas;
    this.#host = host;
    this.#writtenWidth = canvas.width;
    this.#writtenHeight = canvas.height;
    this.#observer = new ResizeObserver(entries => this.#observed(entries[entries.length - 1]));
    try {
      this.#observer.observe(canvas, { box: 'device-pixel-content-box' });
    } catch {
      this.#observer.observe(canvas); // no device pixels: the size times the ratio
    }
    this.#measure();
    this.#pending = true;
    this.apply();
  }

  /**
   * At the start of a frame: writes the size recorded since the last frame, or the one a changed cap gives. Ends the
   * following when the canvas has a size the engine did not write. Allocates nothing when nothing changed.
   */
  apply(): void {
    const maxDpr = this.#host.knobs.maxDpr;
    if (this.#ended || (!this.#pending && maxDpr === this.#maxDpr)) return;
    this.#pending = false;
    this.#maxDpr = maxDpr;
    if (!(this.#cssWidth > 0 && this.#cssHeight > 0)) return; // no area (display: none): the last size stays
    const canvas = this.#canvas;
    if (canvas.width !== this.#writtenWidth || canvas.height !== this.#writtenHeight) { this.end(); return; }
    if (!this.#probed) this.#probe();
    const width = this.#pixels(this.#cssWidth, this.#deviceWidth, maxDpr);
    const height = this.#pixels(this.#cssHeight, this.#deviceHeight, maxDpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    this.#writtenWidth = width;
    this.#writtenHeight = height;
    this.#host.css(this.#cssWidth, this.#cssHeight);
  }

  /**
   * Stops following for good: engine.resize, engine.destroy, or the game's own size. A CSS size the engine pinned goes
   * back to what the page had, so a page that sizes the canvas itself sees no trace of the following.
   */
  end(restoreAttributes = false): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#observer.disconnect();
    const canvas = this.#canvas;
    if (restoreAttributes && this.#probed && canvas.width === this.#writtenWidth && canvas.height === this.#writtenHeight) {
      canvas.removeAttribute('width');
      canvas.removeAttribute('height');
    }
    const style = this.#canvas.style;
    if (this.#styleWidth !== null) style.width = this.#styleWidth;
    if (this.#styleHeight !== null) style.height = this.#styleHeight;
  }

  #pixels(css: number, device: number, maxDpr: number): number {
    const capped = this.#ratio - maxDpr > 1e-3; // a measured ratio of 2.0000001 is 2
    return Math.max(1, !capped && device > 0 ? device : Math.round(css * (capped ? maxDpr : this.#ratio)));
  }

  #observed(entry: ResizeObserverEntry | undefined): void {
    const box = entry?.contentBoxSize?.[0];
    if (this.#ended || !box || !(box.inlineSize > 0 && box.blockSize > 0)) return;
    const device = entry!.devicePixelContentBoxSize?.[0];
    const changed = box.inlineSize !== this.#cssWidth || box.blockSize !== this.#cssHeight;
    this.#cssWidth = box.inlineSize;
    this.#cssHeight = box.blockSize;
    this.#deviceWidth = device ? device.inlineSize : 0;
    this.#deviceHeight = device ? device.blockSize : 0;
    // Device pixels per CSS pixel as the browser draws this element: devicePixelRatio times any CSS zoom.
    this.#ratio = device ? device.inlineSize / box.inlineSize : ratioNow();
    this.#pending = true;
    const max = this.#host.knobs.maxDpr;
    if (changed || this.#writtenWidth !== this.#pixels(this.#cssWidth, this.#deviceWidth, max) ||
        this.#writtenHeight !== this.#pixels(this.#cssHeight, this.#deviceHeight, max)) this.#host.pending();
  }

  /** Reads the content box's CSS size now (a layout), for the first frame; no device pixels until the observer's. */
  #measure(): void {
    const canvas = this.#canvas, rect = canvas.getBoundingClientRect(), style = getComputedStyle(canvas);
    const px = (v: string): number => parseFloat(v) || 0;
    this.#cssWidth = rect.width - px(style.borderLeftWidth) - px(style.borderRightWidth) - px(style.paddingLeft) - px(style.paddingRight);
    this.#cssHeight = rect.height - px(style.borderTopWidth) - px(style.borderBottomWidth) - px(style.paddingTop) - px(style.paddingBottom);
    this.#deviceWidth = 0;
    this.#deviceHeight = 0;
    this.#ratio = ratioNow();
  }

  /**
   * Once, at the first size with an area: writes a backing store 16 pixels larger on each axis and measures again. An
   * axis that moved takes its size from the attributes and is pinned to the CSS size it had.
   */
  #probe(): void {
    this.#probed = true;
    const canvas = this.#canvas, width = this.#cssWidth, height = this.#cssHeight;
    canvas.width += 16;
    canvas.height += 16;
    const deviceWidth = this.#deviceWidth, deviceHeight = this.#deviceHeight;
    this.#measure();
    const movedX = Math.abs(this.#cssWidth - width) > 0.5, movedY = Math.abs(this.#cssHeight - height) > 0.5;
    if (movedX) { this.#styleWidth = canvas.style.width; canvas.style.width = `${width}px`; }
    if (movedY) { this.#styleHeight = canvas.style.height; canvas.style.height = `${height}px`; }
    this.#cssWidth = width;
    this.#cssHeight = height;
    // Device pixels stay valid for an axis that kept its size; a pinned one may round differently, so it is computed.
    this.#deviceWidth = movedX ? 0 : deviceWidth;
    this.#deviceHeight = movedY ? 0 : deviceHeight;
  }
}

/** devicePixelRatio, or 1 where it is not a positive number. */
function ratioNow(): number {
  const r = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
  return r > 0 && r < Infinity ? r : 1;
}
