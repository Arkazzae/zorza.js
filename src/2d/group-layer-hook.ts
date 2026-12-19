import type { Engine2D } from './engine.ts';
import type { DrawScene, Texture2D } from './scene.ts';

/** Offscreen draws get their own projection so a child cannot overwrite its parent's camera. */
export const layerDraws = new WeakMap<Engine2D, (scene: DrawScene, target: Texture2D, projection: Float32Array, upload: boolean) => void>();
