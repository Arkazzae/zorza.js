// Package entry of `zorzajs/first-person`: hands and a weapon with an angle of view of their own that never sink into
// a wall, lit and shadowed like the world. Nothing of it is part of `zorzajs`: a game that does not import it downloads
// none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { SceneCore } from '../render/backend.ts';
import { layerToWorld, LayerCore } from '../render/first-person-core.ts';
import type { RenderScene } from '../render/renderer.ts';
import type { Light } from '../scene/light-object.ts';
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
  /**
   * Shadows of the layer's own: small maps of its casters, so that parts of a weapon and hands shade each other, and
   * the world's shadow at one place over all of them. Without it the layer is shadowed like any object of the world.
   */
  readonly shadows?: FirstPersonShadowOptions;
}

/** The `shadows` of createFirstPersonLayer. Every opaque or masked instance of the layer casts into its maps. */
export interface FirstPersonShadowOptions {
  /** Texels a map's side, 64 to 4096. @default 512 */
  readonly size?: number;
  /** Metres from the eye within which the maps are fitted to instances. @default 0.75 */
  readonly reach?: number;
  /** Lamp maps beside the sun's, 0 to 4. @default 2 */
  readonly lights?: number;
  /** Seconds a lamp's map fades in or out. @default 0.25 */
  readonly fade?: number;
}

/** One first-person layer of a scene, from createFirstPersonLayer. */
export interface FirstPersonLayer {
  readonly visibility: number;
  readonly near: number;
  /** The vertical field of view in radians; write it each frame to zoom. */
  fovY: number;
  /**
   * Of a layer with `shadows`: the lamps that get a map, in the order of their claim, read every frame, so rewrite its
   * entries rather than the array. The first `lights` entries that give light get one. null (the start): the engine
   * takes the brightest at the eye of the lamps with `castShadows`.
   */
  shadowLights: readonly (Light | null)[] | null;
  /** Of a layer with `shadows`: where the world's shadow is read, x, y, z, read every frame. null (the start): the eye. */
  shadowPoint: ArrayLike<number> | null;
  /**
   * The world point the world's projection puts where the layer shows `point` (a place on the weapon), at the same
   * distance from the eye: where a tracer or a particle of the world starts. Writes and returns `out`.
   */
  toWorld<T extends Float32Array | number[]>(out: T, point: ArrayLike<number>, camera: Camera): T;
  /** Takes this layer off the scene: its instances are world objects again. Destroying the scene does too. */
  remove(): void;
}

/** What a layer with shadows is told each frame (render/first-person-shadow-core.ts LayerShadowState). */
interface ShadowChoices {
  named: readonly (Pick<Light, '_list' | 'alive' | 'index'> | null)[] | null;
  point: ArrayLike<number> | null;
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

/** `shadowLights` as given: an array of lights and nulls. */
function checkLights(value: unknown): void {
  if (!Array.isArray(value)) fail(`first-person layer: shadowLights is an array of lights and nulls, or null, not ${String(value)}`);
  // Not `every`, which passes over a hole.
  for (let i = 0; i < value.length; i++) {
    const light: unknown = value[i];
    if (light !== null && !(typeof light === 'object' && '_list' in light)) fail(`first-person layer: shadowLights[${i}] is ${String(light)}, not a light or null`);
  }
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
  const known = ['visibility', 'fovY', 'near', 'shadows'];
  if (typeof options !== 'object' || options === null || Object.keys(options).some(k => !known.includes(k))) {
    fail('createFirstPersonLayer: options is { visibility, fovY, near?, shadows? }');
  }
  const { visibility, fovY, near = 0.01, shadows } = options;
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
  let choices: ShadowChoices | null = null;
  try {
    drawn = await shared;
    // Their code, and the maps they draw into, load with the first layer that asks for them.
    if (shadows !== undefined && !scene.destroyed) {
      const { shadowSettings } = await import('../render/first-person-shadow-core.ts');
      const settings = shadowSettings(shadows);
      const own = backend.backend === 'webgpu'
        ? await (await import('../render/first-person-shadows.ts')).createLayerShadows((backend as WebGpuBackend).renderer, internal as unknown as RenderScene, settings)
        : await (await import('../render/gl/first-person-shadows.ts')).createGlLayerShadows(backend as GlBackend, internal as unknown as GlRenderScene, settings);
      state.shadows = own;
      choices = own.state;
    }
    if (scene.destroyed) fail('createFirstPersonLayer: the scene was destroyed');
    drawn.add(state);
  } catch (error) {
    state.shadows?.release();
    forget(drawn);
    // Whatever tripped over the released scene, the caller hears what happened.
    if (scene.destroyed) fail('createFirstPersonLayer: the scene was destroyed');
    throw error;
  }
  const half = drawn;
  host.firstPerson = half;
  const own = (name: string): ShadowChoices => choices ?? fail(`first-person layer: ${name} needs a layer made with shadows`);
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
    get shadowLights() {
      // Only Lights go in (the setter).
      return (choices?.named ?? null) as readonly (Light | null)[] | null;
    },
    set shadowLights(value: readonly (Light | null)[] | null) {
      const choice = own('shadowLights');
      if (value !== null) checkLights(value);
      choice.named = value;
    },
    get shadowPoint() {
      return choices?.point ?? null;
    },
    set shadowPoint(value: ArrayLike<number> | null) {
      const choice = own('shadowPoint');
      if (value !== null && !(value.length === 3 && Number.isFinite(value[0]) && Number.isFinite(value[1]) && Number.isFinite(value[2]))) {
        fail(`first-person layer: shadowPoint is three finite numbers or null, not [${Array.from(value).join(', ')}]`);
      }
      choice.point = value;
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
