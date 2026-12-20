import { appControls, type AppControls } from '../core/app-controls.ts';
import type { Camera2D, CameraOptions2D } from './camera.ts';
import { createEngine2D, type Engine2D, type EngineOptions2D } from './engine.ts';
import type { Scene2D, SceneOptions2D } from './scene.ts';
import type { TextEngine2D, TextScene2D, TextSceneOptions2D } from './text-types.ts';

/** Options for the engine, its first scene and its camera. Select the backend at the top level. */
export interface AppOptions2D {
  backend?: EngineOptions2D['backend'];
  engine?: Omit<EngineOptions2D, 'backend'>;
  scene?: SceneOptions2D;
  camera?: CameraOptions2D;
}

/** A literal `engine: { text: true }` enables fonts and the scene's text capacities. */
export interface TextAppOptions2D extends AppOptions2D {
  engine: Omit<EngineOptions2D, 'backend'> & { text: true };
  scene?: TextSceneOptions2D;
}

export interface App2D extends AppControls {
  readonly engine: Engine2D;
  readonly scene: Scene2D;
  readonly camera: Camera2D;
}

export interface TextApp2D extends App2D {
  readonly engine: TextEngine2D;
  readonly scene: TextScene2D;
}

type Canvas = HTMLCanvasElement | OffscreenCanvas;

/** Prepare a scene and camera without starting the loop. Each start waits for the scene's current preparation. */
export function createApp2D(canvas: Canvas, options: TextAppOptions2D): Promise<TextApp2D>;
export function createApp2D(canvas: Canvas, options?: AppOptions2D): Promise<App2D>;
export async function createApp2D(canvas: Canvas, options: AppOptions2D = {}): Promise<App2D> {
  const { backend, engine: settings, scene: sceneOptions, camera: cameraOptions } = options;
  const engine = await createEngine2D(canvas, { ...settings, backend });
  try {
    const scene = engine.createScene(sceneOptions);
    await scene.ready;
    const camera = engine.createCamera(cameraOptions);
    return { engine, scene, camera, ...appControls(engine, scene, camera, () => scene.ready) };
  } catch (error) {
    engine.destroy();
    throw error;
  }
}
