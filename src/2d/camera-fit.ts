import { fail } from '../core/assert.ts';
import { checkBounds, placeCameraOrigin, type Camera2D, type CameraBounds2D, type CameraFitOptions2D } from './camera.ts';
import { engineViews, type Engine2D } from './engine.ts';

// Origin x, origin y and zoom, handed to the camera in an array so that no double is boxed across the call.
const place = new Float64Array(3);

/**
 * Centres a world rectangle in the engine's current viewport and zooms so that it fits: `contain` shows all of it,
 * `cover` fills the view. An import rather than an engine method, so a game that does not fit a level does not
 * download it. The sizes come from the engine (its last resize), so the game keeps none in step by hand.
 */
export function fitCamera(engine: Engine2D, camera: Camera2D, bounds: CameraBounds2D, options?: CameraFitOptions2D): void {
  const view = engineViews.get(engine);
  if (!view) fail('2D camera: fitCamera needs an engine from createEngine2D');
  view.check();
  checkBounds(bounds);
  const padding = options?.padding ?? 0, mode = options?.mode ?? 'contain';
  const cssWidth = view.width, cssHeight = view.height, pixelsX = view.canvas.width, pixelsY = view.canvas.height;
  if (!(padding >= 0) || 2 * padding >= cssWidth || 2 * padding >= cssHeight || (mode !== 'contain' && mode !== 'cover')) {
    fail('2D camera: fit needs a positive viewport after padding and a valid fit mode');
  }
  const scaleX = (cssWidth - 2 * padding) / bounds.width;
  const scaleY = (cssHeight - 2 * padding) / bounds.height;
  let zoom = mode === 'cover' ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
  if (options?.integerZoom && pixelsX > 0 && pixelsY > 0) {
    const ratio = Math.min(pixelsX / cssWidth, pixelsY / cssHeight);
    const integer = Math.floor(zoom * ratio);
    if (integer >= 1) zoom = integer / ratio;
  }
  const bx = bounds.x, by = bounds.y, right = bx + bounds.width, bottom = by + bounds.height, snap = camera.pixelSnap;
  const v = place;
  for (let axis = 0; axis < 2; axis++) {
    const css = axis ? cssHeight : cssWidth, pixels = axis ? pixelsY : pixelsX;
    const near = padding - (axis ? by : bx) * zoom;
    const far = css - padding - (axis ? bottom : right) * zoom;
    const low = Math.min(near, far), high = Math.max(near, far), offset = (near + far) * 0.5;
    if (snap && css > 0 && pixels > 0) {
      const ratio = pixels / css;
      const min = Math.ceil(low * ratio), max = Math.floor(high * ratio);
      if (min <= max) {
        v[axis] = Math.max(min, Math.min(max, Math.round(offset * ratio))) / ratio;
        continue;
      }
    }
    v[axis] = Math.max(low, Math.min(high, offset));
  }
  v[2] = zoom;
  placeCameraOrigin(camera, v, cssWidth, cssHeight, pixelsX, pixelsY);
}
