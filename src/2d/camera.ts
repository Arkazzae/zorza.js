import { fail } from '../core/assert.ts';

export interface CameraOptions2D {
  x?: number;
  y?: number;
  zoom?: number;
  /** Snap the world origin to the physical pixel grid. Useful for pixel art. */
  pixelSnap?: boolean;
}

export interface Point2D { x: number; y: number }

export class Camera2D {
  #x = 0;
  #y = 0;
  #zoom = 1;
  pixelSnap: boolean;

  constructor(options: CameraOptions2D = {}) {
    this.pixelSnap = options.pixelSnap ?? false;
    this.setView(options.x ?? 0, options.y ?? 0, options.zoom ?? 1);
  }

  get x(): number { return this.#x; }
  get y(): number { return this.#y; }
  /** CSS pixels per world unit. */
  get zoom(): number { return this.#zoom; }

  setView(x: number, y: number, zoom = this.#zoom): void {
    if (!finite32(x) || !finite32(y) || !finite32(zoom) || Math.fround(zoom) <= 0 ||
      !finite32(x * zoom) || !finite32(y * zoom)) {
      fail('2D camera: expected a finite center and positive zoom');
    }
    this.#x = x;
    this.#y = y;
    this.#zoom = zoom;
  }
}

export function finite32(n: number): boolean {
  return Number.isFinite(Math.fround(n));
}

/** CSS position of the world origin on an axis. Rendering and picking share the snap. */
export function screenOffset(center: number, zoom: number, cssSize: number, pixels: number, snap: boolean): number {
  const offset = cssSize * 0.5 - center * zoom;
  if (!snap || pixels === 0 || cssSize === 0) return offset;
  const ratio = pixels / cssSize;
  return Math.round(offset * ratio) / ratio;
}
