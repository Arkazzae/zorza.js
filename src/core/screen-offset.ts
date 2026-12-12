/** What placing a 2D world origin reads from a camera (Camera2D and AnchorCamera2D have this shape). */
export interface OriginCamera {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly pixelSnap: boolean;
  readonly snapPhaseX?: number;
  readonly snapPhaseY?: number;
}

// The result goes out in an array, not as a return value: a double returned from a call V8 does not inline is boxed,
// a fresh heap number every frame.
const origin = new Float64Array(2);

/**
 * CSS position of a 2D world origin, [x, y], optionally quantized in physical pixels: an array of this module's that
 * the next call overwrites.
 */
export function screenOffset(
  camera: OriginCamera, cssWidth: number, cssHeight: number, pixelsX: number, pixelsY: number,
): Float64Array {
  const zoom = camera.zoom, snap = camera.pixelSnap;
  const x = camera.x, y = camera.y;
  // Read user-controlled getters before touching scratch, so nested projection cannot overwrite a result.
  const phaseX = snap ? camera.snapPhaseX ?? 0 : 0, phaseY = snap ? camera.snapPhaseY ?? 0 : 0;
  for (let axis = 0; axis < 2; axis++) {
    const css = axis ? cssHeight : cssWidth, pixels = axis ? pixelsY : pixelsX;
    let offset = css * 0.5 - (axis ? y : x) * zoom;
    if (snap && css !== 0 && pixels !== 0) {
      const ratio = pixels / css, phase = axis ? phaseY : phaseX;
      offset = (Math.round(offset * ratio - phase) + phase) / ratio;
    }
    origin[axis] = offset;
  }
  return origin;
}
