import { screenOffset } from '../core/screen-offset.ts';
import { fail } from '../core/assert.ts';

export interface CameraOptions2D {
  x?: number;
  y?: number;
  zoom?: number;
  /** Snap the world origin to the physical pixel grid. Useful for pixel art. */
  pixelSnap?: boolean;
}

export interface Point2D { x: number; y: number }

export interface CameraBounds2D extends Point2D { width: number; height: number }

export interface CameraFitOptions2D {
  mode?: 'contain' | 'cover';
  /** Inset from each edge of the viewport, in CSS pixels. */
  padding?: number;
  /** Round down to a whole physical-pixel scale when at least one pixel per world unit fits. */
  integerZoom?: boolean;
}

export class Camera2D {
  #x = 0;
  #y = 0;
  #zoom = 1;
  #snapPhaseX = 0;
  #snapPhaseY = 0;
  pixelSnap: boolean;

  constructor(options: CameraOptions2D = {}) {
    this.pixelSnap = options.pixelSnap ?? false;
    this.setView(options.x ?? 0, options.y ?? 0, options.zoom ?? 1);
  }

  get x(): number { return this.#x; }
  get y(): number { return this.#y; }
  /** CSS pixels per world unit. */
  get zoom(): number { return this.#zoom; }

  /** @internal Horizontal origin snap phase, in physical pixels. */
  get snapPhaseX(): number { return this.#snapPhaseX; }
  /** @internal Vertical origin snap phase, in physical pixels. */
  get snapPhaseY(): number { return this.#snapPhaseY; }

  setView(x: number, y: number, zoom = this.#zoom): void {
    if (!finite32(x) || !finite32(y) || !finite32(zoom) || Math.fround(zoom) <= 0 ||
      !finite32(x * zoom) || !finite32(y * zoom)) {
      fail('2D camera: expected a finite center and positive zoom');
    }
    this.#x = x;
    this.#y = y;
    this.#zoom = zoom;
    this.#snapPhaseX = this.#snapPhaseY = 0;
  }

  /** @internal Sets the origin while preserving its pixel phase across zoom or a viewport constraint. */
  setScreenOrigin(x: number, y: number, zoom: number, width: number, height: number, pixelsX: number, pixelsY: number): void {
    this.setView((width * 0.5 - x) / zoom, (height * 0.5 - y) / zoom, zoom);
    if (!this.pixelSnap) return;
    this.#snapPhaseX = snapPhase(x, width, pixelsX);
    this.#snapPhaseY = snapPhase(y, height, pixelsY);
  }
}

export function finite32(n: number): boolean {
  return Number.isFinite(Math.fround(n));
}

function snapPhase(offset: number, cssSize: number, pixels: number): number {
  if (cssSize === 0 || pixels === 0) return 0;
  const physical = offset * (pixels / cssSize);
  return physical - Math.round(physical);
}

export function checkBounds(bounds: CameraBounds2D): void {
  if (!finite32(bounds.x) || !finite32(bounds.y) || !finite32(bounds.x + bounds.width) ||
    !finite32(bounds.y + bounds.height) || !finite32(bounds.width) || !finite32(bounds.height) ||
    !(bounds.width > 0) || !(bounds.height > 0)) {
    fail('2D camera: expected finite bounds and positive dimensions');
  }
}

/** Keeps a snapped origin where the interval permits it. */
export function constrainOrigin(offset: number, low: number, high: number, cssSize: number, pixels: number, snap: boolean): number {
  if (snap && cssSize > 0 && pixels > 0) {
    const ratio = pixels / cssSize;
    const minPixel = Math.ceil(low * ratio), maxPixel = Math.floor(high * ratio);
    if (minPixel <= maxPixel) return Math.max(minPixel, Math.min(maxPixel, Math.round(offset * ratio))) / ratio;
  }
  return Math.max(low, Math.min(high, offset));
}

export function clampOrigin(offset: number, near: number, far: number, cssSize: number, pixels: number, snap: boolean): number {
  if (near <= far) return (near + far) * 0.5;
  if (offset >= far && offset <= near) return offset;
  return constrainOrigin(offset, far, near, cssSize, pixels, snap);
}

export { screenOffset };
