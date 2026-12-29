// Package entry of `zorzajs/reflection-probes`: reflections of many rooms. Each probe is a turned box with the light
// seen from a point inside it; a surface inside takes its specular ambient light from the boxes around it, corrected to
// their walls. Nothing of it is part of `zorzajs`: a game that does not import it downloads none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import type { SceneCore } from '../render/backend.ts';
import type { Environment } from '../render/environments.ts';

type Triple = readonly [number, number, number];
type Quad = readonly [number, number, number, number];

/** What createReflectionProbes makes the set for. From 0.9.0. */
export interface ReflectionProbesOptions {
  /** Probes that can be resident at once, 1 to 64. The array texture holds this many layers from the start. */
  readonly max: number;
  /**
   * Side of one probe's square in texels, a power of two from 64 to 512.
   * @default 256
   */
  readonly size?: number;
  /**
   * Side of one cell of the lookup table in metres. Choose about the size of a small room.
   * @default 4
   */
  readonly cellSize?: number;
}

/** One probe to add: a box, usually one room, and the light seen inside it. From 0.9.0. */
export interface ReflectionProbeDesc {
  /** The centre of the box in world space. */
  readonly position: Triple;
  /**
   * The box's turn as a unit quaternion `[x, y, z, w]`.
   * @default no turn
   */
  readonly rotation?: Quad;
  /** Full width, height and depth in metres. */
  readonly size: Triple;
  /** Distance inward from the faces over which the box's weight rises from 0 to its full value, in metres. */
  readonly fade: number;
  /**
   * Strength from 0 to 1. What a box does not take goes to the next box around a point, then to the environment.
   * @default 1
   */
  readonly weight?: number;
  /**
   * The light the probe holds: an environment of `engine.createEnvironment`, or a cube capture's after an update. Its
   * directions are the world's as the box stands now. It is copied, so it may be destroyed at once.
   */
  readonly environment: Environment;
  /**
   * The world point the environment was seen from, inside the box.
   * @default the centre of the box
   */
  readonly origin?: Triple;
}

/** One resident probe. Its pose and weight can be written at any time. From 0.9.0. */
export interface ReflectionProbe {
  /** The centre of the box. Writing it moves the box with its light. */
  get position(): Triple;
  set position(value: Triple);
  /** The box's turn. Writing it turns the box with its light. */
  get rotation(): Quad;
  set rotation(value: Quad);
  weight: number;
  /** Fills the probe again, as `add` did: for a new capture, or a room whose lights changed. */
  replace(environment: Environment, origin?: Triple): void;
  /** Takes the probe out and frees its place. Safe to call twice. */
  remove(): void;
}

/** One scene's reflection probes, from createReflectionProbes. From 0.9.0. */
export interface ReflectionProbes {
  /** Adds a probe. It draws a few small passes, so call it while loading or when a room arrives, not every frame. */
  add(desc: ReflectionProbeDesc): ReflectionProbe;
  /** Strength of all probes, apart from the scene's `envIntensity`. @default 1 */
  intensity: number;
  /** Probes resident now. */
  readonly count: number;
  readonly max: number;
}

const loading = new WeakSet<SceneCore>();

/**
 * Gives `scene` reflection probes. A load step: await it before the first frame that should show one, as it compiles
 * the scene's materials once more. The probes and their memory go with the scene.
 *
 * @example
 * const probes = await createReflectionProbes(scene, { max: 16 });
 * const light = await engine.createEnvironment(hallPanorama);
 * probes.add({ position: [0, 2, 0], size: [8, 4, 12], fade: 0.5, environment: light });
 * light.destroy();
 */
export async function createReflectionProbes(scene: Scene, options: ReflectionProbesOptions): Promise<ReflectionProbes> {
  if (typeof scene !== 'object' || scene === null) fail('createReflectionProbes: expected a scene from engine.createScene');
  if (scene.destroyed) fail('createReflectionProbes: the scene was destroyed');
  const core = (scene as unknown as { readonly internal?: SceneCore }).internal;
  if (core?.host === undefined) fail('createReflectionProbes: expected a scene from engine.createScene');
  if (typeof options !== 'object' || options === null) fail('createReflectionProbes: give { max }');
  for (const key of Object.keys(options)) {
    if (key !== 'max' && key !== 'size' && key !== 'cellSize') fail(`createReflectionProbes: unknown option "${key}"`);
  }
  const { max, size = 256, cellSize = 4 } = options;
  if (!Number.isInteger(max) || max < 1 || max > 64) fail('createReflectionProbes.max: expected 1 to 64');
  if (!Number.isInteger(size) || size < 64 || size > 512 || (size & (size - 1)) !== 0) fail('createReflectionProbes.size: expected a power of two from 64 to 512');
  if (!(Number.isFinite(cellSize) && cellSize > 0)) fail('createReflectionProbes.cellSize: expected a positive number of metres');
  if (loading.has(core)) fail('createReflectionProbes: the scene already has reflection probes');
  loading.add(core);
  try {
    const { createSceneProbes } = await import('./create.ts');
    return await createSceneProbes(scene, core, max, size, cellSize);
  } catch (error) {
    loading.delete(core);
    if (scene.destroyed) fail('createReflectionProbes: the scene was destroyed');
    throw error;
  }
}
