import { watchViewport, type ResizeListener } from '../core/viewport.ts';
import { fail } from '../core/assert.ts';
import { fitCamera } from './camera-fit.ts';
import type { Camera2D, CameraBounds2D, CameraFitOptions2D } from './camera.ts';
import { engineViews, type Engine2D, type EngineView2D } from './engine.ts';
import type { Texture2D, TextureOptions2D } from './scene.ts';

function viewport(engine: Engine2D): EngineView2D {
  const view = engineViews.get(engine);
  if (!view) fail('2D canvas: expected an engine from createEngine2D');
  view.check();
  return view;
}

/** Reports the current positive CSS and backing size and each change after the engine has applied it. */
export function onResize(engine: Engine2D, callback: ResizeListener): () => void {
  return watchViewport(viewport(engine), callback);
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
  const context = canvas.getContext('2d');
  if (!context) fail('2D texture: a readable 2D canvas context is required');
  const { data } = context.getImageData(0, 0, width, height);
  return engine.createTexture({ width, height, data, filter: options?.filter });
}
