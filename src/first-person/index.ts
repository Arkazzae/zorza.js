// Package entry of `zorzajs/first-person`: hands and a weapon with an angle of view of their own that never sink into
// a wall, lit and shadowed like the world. Nothing of it is part of `zorzajs`: a game that does not import it downloads
// none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { SceneCore } from '../render/backend.ts';
import { layerToWorld, LayerCore } from '../render/first-person-core.ts';
import type { GlBackend } from '../render/gl/renderer.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { admits, checkVisibilityBits, DEFAULT_VISIBILITY } from '../scene-contract/views.ts';
import type { WebGpuBackend } from '../render/webgpu-backend.ts';

/** What createFirstPersonLayer takes. */
export interface FirstPersonOptions {
  /**
   * The visibility bits of the layer. A dynamic instance is in the layer when all its own bits are among them
   * (SpawnOptions.visibility). Bit 0, the bits of content that names none, is refused.
   */
  readonly visibility: number;
  /** The layer's vertical field of view in radians, over 0 and under π. */
  readonly fovY: number;
  /** The layer's near plane in metres. The world keeps its own. @default 0.01 */
  readonly near?: number;
}

/** One scene's first-person layer, from createFirstPersonLayer. */
export interface FirstPersonLayer {
  readonly visibility: number;
  readonly near: number;
  /** The vertical field of view in radians; write it each frame to zoom. */
  fovY: number;
  /**
   * The world point the world's projection puts where the layer shows `point` (a place on the weapon), at the same
   * distance from the eye: where a tracer or a particle of the world starts. Writes and returns `out`.
   */
  toWorld<T extends Float32Array | number[]>(out: T, point: ArrayLike<number>, camera: Camera): T;
  /** Takes the layer off the scene: its instances are world objects again. Destroying the scene does too. */
  remove(): void;
}

interface Drawn {
  release(): void;
}

const making = new WeakSet<object>();

function checkFov(fovY: number): void {
  if (!(fovY > 0 && fovY < Math.PI)) fail(`createFirstPersonLayer: fovY must be over 0 and under π radians, not ${String(fovY)}`);
}

/**
 * Makes the instances of the given visibility bits a first-person layer of the scene: a canvas frame of a perspective
 * camera draws them over the world with `fovY` and `near` of their own. A load step: await it before the first frame
 * that should draw them that way. Experimental.
 */
export async function createFirstPersonLayer(scene: Scene, options: FirstPersonOptions): Promise<FirstPersonLayer> {
  if (typeof scene !== 'object' || scene === null) fail('createFirstPersonLayer: expected a scene from engine.createScene');
  if (scene.destroyed) fail('createFirstPersonLayer: the scene was destroyed');
  if (typeof options !== 'object' || options === null || Object.keys(options).some(k => k !== 'visibility' && k !== 'fovY' && k !== 'near')) {
    fail('createFirstPersonLayer: options is { visibility, fovY, near? }');
  }
  const { visibility, fovY, near = 0.01 } = options;
  checkVisibilityBits(visibility, 'createFirstPersonLayer');
  if (admits(visibility >>> 0, DEFAULT_VISIBILITY)) fail('createFirstPersonLayer: visibility may not hold bit 0, the bits of content that names none');
  checkFov(fovY);
  if (!(near > 0 && near < Infinity)) fail(`createFirstPersonLayer: near must be positive and finite, not ${String(near)}`);
  const internal = scene.internal;
  const core = internal as unknown as SceneCore;
  if (core.host === undefined) fail('createFirstPersonLayer: expected a scene from engine.createScene');
  const [backend] = core.host;
  const held = internal as { firstPerson?: unknown };
  if (held.firstPerson || making.has(internal)) fail('createFirstPersonLayer: the scene already has a first-person layer');
  const state = new LayerCore(visibility, fovY, near);
  making.add(internal);
  let drawn: Drawn;
  try {
    if (backend.backend === 'webgpu') {
      const { createWebGpuLayer } = await import('../render/first-person.ts');
      drawn = await createWebGpuLayer((backend as WebGpuBackend).renderer, internal, state);
    } else {
      const { createGlLayer } = await import('../render/gl/first-person.ts');
      drawn = await createGlLayer(backend as GlBackend, internal as unknown as GlRenderScene, state);
    }
    if (scene.destroyed) fail('createFirstPersonLayer: the scene was destroyed');
  } catch (error) {
    // Whatever tripped over the released scene, the caller hears what happened.
    if (scene.destroyed) fail('createFirstPersonLayer: the scene was destroyed');
    throw error;
  } finally {
    making.delete(internal);
  }
  held.firstPerson = drawn;
  let removed = false;
  return {
    visibility: state.bits,
    near,
    get fovY() {
      return state.fovY;
    },
    set fovY(value: number) {
      checkFov(value);
      state.fovY = value;
    },
    toWorld(out, point, camera) {
      layerToWorld(out, point, camera, state.fovY);
      return out;
    },
    remove() {
      if (removed) return;
      removed = true;
      held.firstPerson = undefined;
      drawn.release();
    },
  };
}
