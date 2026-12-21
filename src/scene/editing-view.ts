// The view a tool of zorzajs/editing works in: the whole canvas, or one rectangle of a camera view list, and the
// conversion from pointer coordinates (CSS pixels from the canvas's top left) to it. The sizes are read at every call,
// so a resize or a changed rectangle needs nothing from the game.

import { fail } from '../core/assert.ts';
import { updateCamera, type Camera } from '../scene-contract/camera.ts';
import type { ViewRect } from '../scene-contract/views.ts';

/** The canvas the pointer coordinates are relative to: an HTMLCanvasElement, or anything with its four sizes. */
export interface EditingCanvas {
  readonly width: number;
  readonly height: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
}

/**
 * Writes into `out` the view's rectangle in CSS pixels of the canvas (x, y, width, height) and brings the camera's
 * matrices up to date for it, as the frame that draws it does. `rect` is in output pixels, as CameraView.rect; without
 * one the view is the whole canvas. False when the view has no area (a hidden canvas).
 */
export function readView(out: Float64Array, camera: Camera, canvas: EditingCanvas, rect: ViewRect | null | undefined): boolean {
  const cw = canvas.clientWidth, ch = canvas.clientHeight, w = canvas.width, h = canvas.height;
  const vw = rect ? rect.width : w, vh = rect ? rect.height : h;
  if (!(cw > 0 && ch > 0 && w > 0 && h > 0 && vw >= 1 && vh >= 1)) return false;
  const sx = cw / w, sy = ch / h;
  out[0] = (rect ? rect.x : 0) * sx;
  out[1] = (rect ? rect.y : 0) * sy;
  out[2] = vw * sx;
  out[3] = vh * sy;
  updateCamera(camera, vw, vh);
  return true;
}

export function checkView(camera: Camera, canvas: EditingCanvas, where: string): void {
  if (!camera || !(camera.viewProj instanceof Float32Array)) fail(`${where}: camera must be a camera of engine.createCamera`);
  if (!canvas || typeof canvas.clientWidth !== 'number' || typeof canvas.width !== 'number') fail(`${where}: canvas must be the engine's canvas`);
}
