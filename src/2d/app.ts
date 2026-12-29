import { appControls, type AppControls } from '../core/app-controls.ts';
import { fail } from '../core/assert.ts';
import type { Camera2D, CameraOptions2D } from './camera.ts';
import { createEngine2D, type Engine2D, type EngineOptions2D } from './engine.ts';
import type { Scene2D, SceneOptions2D } from './scene.ts';
import type { TextEngine2D, TextScene2D, TextSceneOptions2D } from './text-types.ts';

/** Options for the engine, its first scene and its camera. */
export interface AppOptions2D {
  /** Choose a backend here or in engine.backend, once. */
  readonly backend?: EngineOptions2D['backend'];
  readonly engine?: EngineOptions2D;
  readonly scene?: SceneOptions2D;
  readonly camera?: CameraOptions2D;
}

/** A literal `engine: { text: true }` enables fonts and the scene's text capacities. */
export interface TextAppOptions2D extends AppOptions2D {
  readonly engine: EngineOptions2D & { text: true };
  readonly scene?: TextSceneOptions2D;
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

function record(value: unknown, path: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`createApp2D: ${path} must be an object`);
}

/** Prepare a scene and camera without starting the loop. Each start waits for the scene's current preparation. */
export function createApp2D(canvas: Canvas, options: TextAppOptions2D): Promise<TextApp2D>;
export function createApp2D(canvas: Canvas, options?: AppOptions2D): Promise<App2D>;
export async function createApp2D(canvas: Canvas, options: AppOptions2D = {}): Promise<App2D> {
  record(options, 'options');
  const { backend, engine: settings = {}, scene: setup = {}, camera: view = {} } = options;
  record(settings, 'engine');
  record(setup, 'scene');
  record(view, 'camera');

  // Read only declared options, including inherited getters, before requesting a device.
  const { backend: nested, powerPreference, onError, timestamps, text, transparent, renderTargets, spriteHooks, bloom } = settings;
  if (backend !== undefined && nested !== undefined) fail('createApp2D: set backend only once, either at the top level or in engine');
  const { spriteCapacity, lineCapacity, blendModes, emission, shapes, colorMaps, clearColor,
    batchTextures, picking, textCapacity, glyphCapacity }: TextSceneOptions2D = setup;
  // `satisfies` in the three objects below: an option that is added to a type cannot be left behind here.
  const sceneOptions: TextSceneOptions2D = {
    spriteCapacity, lineCapacity, blendModes, emission, shapes, colorMaps, clearColor, batchTextures, picking, textCapacity, glyphCapacity,
  } satisfies Record<keyof TextSceneOptions2D, unknown>;
  const { x, y, zoom, pixelSnap } = view;
  const engine = await createEngine2D(canvas, {
    backend: backend === undefined ? nested : backend, powerPreference, onError, timestamps, text, transparent, renderTargets, spriteHooks, bloom,
  } satisfies Record<keyof EngineOptions2D, unknown>);
  try {
    const scene = engine.createScene(sceneOptions);
    await scene.ready;
    const camera = engine.createCamera({ x, y, zoom, pixelSnap } satisfies Record<keyof CameraOptions2D, unknown>);
    return { engine, scene, camera, ...appControls(engine, scene, camera, () => scene.ready) };
  } catch (error) {
    engine.destroy();
    throw error;
  }
}
