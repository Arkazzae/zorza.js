import { screenOffset } from '../core/screen-offset.ts';
import { fail } from '../core/assert.ts';

export interface CameraOptions2D {
  /** Horizontal position in world units, positive to the right. @default 0 */
  x?: number;
  /** Vertical position in world units, positive downward. @default 0 */
  y?: number;
  /** Positive number of CSS pixels per world unit. @default 1 */
  zoom?: number;
  /** Snap the world origin to the physical pixel grid. Useful for pixel art. @default false */
  pixelSnap?: boolean;
}

export interface Point2D { x: number; y: number }

export interface CameraBounds2D extends Point2D { width: number; height: number }

export interface CameraFitOptions2D {
  /** Fit the entire rectangle or fill the view. @default 'contain' */
  mode?: 'contain' | 'cover';
  /** Inset from each edge of the viewport, in CSS pixels. @default 0 */
  padding?: number;
  /** Round down to a whole physical-pixel scale when at least one pixel per world unit fits. @default false */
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
    const v = viewScratch;
    v[0] = x; v[1] = y; v[2] = zoom;
    this.#place(v);
  }

  /** @internal Sets the origin while preserving its pixel phase across zoom or a viewport constraint. */
  setScreenOrigin(x: number, y: number, zoom: number, width: number, height: number, pixelsX: number, pixelsY: number): void;
  setScreenOrigin(x: number | Float64Array, y: number, zoom: number, width: number, height: number, pixelsX: number, pixelsY?: number): void {
    // The engine supplies scratch [origin x, origin y, zoom] and four viewport dimensions.
    const v = typeof x === 'number' ? viewScratch : x;
    if (typeof x === 'number') {
      v[0] = x; v[1] = y; v[2] = zoom;
    } else {
      pixelsY = height; pixelsX = width; width = y; height = zoom;
    }
    const px = v[0], py = v[1], z = v[2];
    const setView = this.setView;
    const centerX = (width * 0.5 - px) / z, centerY = (height * 0.5 - py) / z;
    if (setView === stockSetView) {
      v[0] = centerX; v[1] = centerY; v[2] = z;
      this.#place(v);
    } else setView.call(this, centerX, centerY, z);
    if (!this.pixelSnap) return;
    const physicalX = width && pixelsX ? px * (pixelsX / width) : 0;
    const physicalY = height && pixelsY ? py * (pixelsY / height) : 0;
    this.#snapPhaseX = physicalX - Math.round(physicalX);
    this.#snapPhaseY = physicalY - Math.round(physicalY);
  }

  /** The view v[0], v[1] at zoom v[2], validated. */
  #place(v: Float64Array): void {
    const x = v[0], y = v[1], zoom = v[2];
    if (!finite32(x) || !finite32(y) || !positive32(zoom) ||
      !finite32(x * zoom) || !finite32(y * zoom)) {
      fail('2D camera: expected a finite center and positive zoom');
    }
    this.#x = x;
    this.#y = y;
    this.#zoom = zoom;
    this.#snapPhaseX = this.#snapPhaseY = 0;
  }
}

// The camera code hands its numbers on in arrays, never as arguments or return values: a double passed to or returned
// from a call V8 does not inline is boxed, a fresh heap number every frame. setView's own numbers go through this one.
const viewScratch = new Float64Array(3);
const stockSetView = Camera2D.prototype.setView;
const stockSetOrigin = Camera2D.prototype.setScreenOrigin;
type SetPackedScreenOrigin = (this: Camera2D, origin: Float64Array, width: number, height: number, pixelsX: number, pixelsY: number) => void;

export function placeCameraOrigin(camera: Camera2D, origin: Float64Array, width: number, height: number, pixelsX: number, pixelsY: number): void {
  const setOrigin = camera.setScreenOrigin;
  if (setOrigin === stockSetOrigin) {
    (setOrigin as unknown as SetPackedScreenOrigin)
      .call(camera, origin, width, height, pixelsX, pixelsY);
  } else setOrigin.call(camera, origin[0], origin[1], origin[2], width, height, pixelsX, pixelsY);
}

/** A number this large or larger in magnitude rounds to an infinite float32. Comparing against it allocates nothing,
 * where code V8 has not optimized yet boxes what Math.fround returns, and much of this runs once a frame. */
export const F32_LIMIT = 2 ** 128 - 2 ** 103;

export function finite32(n: number): boolean {
  return n < F32_LIMIT && -n < F32_LIMIT;
}

/** Positive and finite after rounding to float32. At 2^-150 the tie rounds to zero. */
export function positive32(n: number): boolean {
  return n > 2 ** -150 && n < F32_LIMIT;
}

export function checkBounds({ x, y, width, height }: CameraBounds2D): void {
  if (!finite32(x) || !finite32(y) || !finite32(x + width) || !finite32(y + height) ||
    !finite32(width) || !finite32(height) || !(width > 0) || !(height > 0)) {
    fail('2D camera: expected finite bounds and positive dimensions');
  }
}

export { screenOffset };
