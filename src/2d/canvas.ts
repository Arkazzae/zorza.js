import { onResize } from '../core/viewport.ts';
import { fail } from '../core/assert.ts';
import { fitCamera } from './camera-fit.ts';
import type { Camera2D, CameraBounds2D, CameraFitOptions2D } from './camera.ts';
import { engineView, type Engine2D, type EngineView2D } from './engine.ts';
import type { Texture2D, TextureOptions2D } from './scene.ts';

function viewport(engine: Engine2D): EngineView2D {
  const view = engineView(engine);
  if (!view) fail('2D canvas: expected an engine from createEngine2D');
  view.check();
  return view;
}

/** Fits the camera now and again when the viewport changes. Call the returned function to stop. */
export function fitCameraOnResize(engine: Engine2D, camera: Camera2D, bounds: CameraBounds2D, options?: CameraFitOptions2D): () => void {
  return onResize(engine, () => fitCamera(engine, camera, bounds, options));
}

/** Takes a one-time RGBA snapshot of a readable 2D canvas, including an offscreen canvas. */
export function textureFromCanvas(
  engine: Engine2D, canvas: HTMLCanvasElement | OffscreenCanvas, options?: Pick<TextureOptions2D, 'filter'>,
): Texture2D {
  const { limit } = viewport(engine);
  const { width, height } = canvas;
  if (!width || !height || width > limit || height > limit) fail('2D texture: dimensions lie outside the GPU limits');
  // The union's two getContext overload sets resolve to the string one in some compile orders: the type is named.
  const context = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!context) fail('2D texture: a readable 2D canvas context is required');
  const { data } = context.getImageData(0, 0, width, height);
  // The engine records ownership and upload bytes through its usual texture path.
  const allocate = engine.createTexture;
  return allocate({ width, height, data, filter: options?.filter });
}
