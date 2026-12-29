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

/** One first-person layer of a scene, from createFirstPersonLayer. */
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
  /** Takes this layer off the scene: its instances are world objects again. Destroying the scene does too. */
  remove(): void;
}

/** What the layers of a scene share on their backend (render/first-person.ts, render/gl/first-person.ts). */
interface Drawn {
  add(layer: LayerCore): void;
  remove(layer: LayerCore): void;
  release(): void;
}

/** A scene's layers: what they share, loaded once, and the bits of each made or being made. */
interface Held {
  readonly drawn: Promise<Drawn>;
  readonly bits: number[];
}

const scenes = new WeakMap<object, Held>();

function checkFov(fovY: number): void {
  if (!(fovY > 0 && fovY < Math.PI)) fail(`createFirstPersonLayer: fovY must be over 0 and under π radians, not ${String(fovY)}`);
}

/**
 * Makes the instances of the given visibility bits a first-person layer of the scene: a canvas frame or view of a
 * perspective camera whose mask holds them draws them over the world with `fovY` and `near` of their own. A scene may
 * hold several layers with no bit in common (split screen). A frame or view draws one of them, the first made of those
 * its mask holds, and leaves the others' instances out. A load step: await it before the first frame that should draw
 * them that way. Experimental.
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
  const host = internal as { firstPerson?: unknown };
  const state = new LayerCore(visibility, fovY, near);
  let held = scenes.get(internal);
  const taken = held?.bits.find((bits) => (bits & state.bits) !== 0);
  if (taken !== undefined) fail(`createFirstPersonLayer: visibility ${state.bits} shares a bit with a layer of the scene whose visibility is ${taken}`);
  if (held === undefined) {
    const load = async (): Promise<Drawn> => {
      if (backend.backend === 'webgpu') {
        const { createWebGpuLayer } = await import('../render/first-person.ts');
        return createWebGpuLayer((backend as WebGpuBackend).renderer, internal);
      }
      const { createGlLayer } = await import('../render/gl/first-person.ts');
      return createGlLayer(backend as GlBackend, internal as unknown as GlRenderScene);
    };
    scenes.set(internal, held = { drawn: load(), bits: [] });
  }
  const { bits } = held, shared = held.drawn;
  bits.push(state.bits);
  // The last to go takes what they shared with it.
  const forget = (drawn: Drawn | undefined): void => {
    bits.splice(bits.indexOf(state.bits), 1);
    if (bits.length > 0) return;
    scenes.delete(internal);
    host.firstPerson = undefined;
    drawn?.release();
  };
  let drawn: Drawn | undefined;
  try {
    drawn = await shared;
    if (scene.destroyed) fail('createFirstPersonLayer: the scene was destroyed');
    drawn.add(state);
  } catch (error) {
    forget(drawn);
    // Whatever tripped over the released scene, the caller hears what happened.
    if (scene.destroyed) fail('createFirstPersonLayer: the scene was destroyed');
    throw error;
  }
  const half = drawn;
  host.firstPerson = half;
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
      half.remove(state);
      forget(half);
    },
  };
}
