// The types of zorzajs/capture (cube-capture.ts).

import type { SceneCore } from './backend.ts';
import type { Environment, EnvironmentOptions, EnvironmentSource } from './environments.ts';

/** The part of the Engine createCubeCapture uses: give it the engine. */
export interface CaptureEngine {
  createEnvironment(source: EnvironmentSource, options?: EnvironmentOptions): Promise<Environment>;
}

/** The part of a Scene a capture reads: give it the scene createScene returned. */
export interface CapturableScene {
  readonly destroyed: boolean;
}

/** createCubeCapture's options. */
export interface CubeCaptureOptions {
  /** Edge of the captured environment's specular cube in texels, a power of two from 16 to 256. @default 128 */
  readonly size?: number;
  /** Where the scene is seen from, world space, metres. @default [0, 0, 0] */
  readonly position?: readonly [number, number, number];
  /** Near plane of the six cameras in metres. @default 0.1 */
  readonly near?: number;
  /**
   * The visibility bits the six cameras draw. Give the reflective object its own bit and leave it out here, so that it
   * is not in its own reflection. @default 0xffffffff
   */
  readonly mask?: number;
  /** The most linear radiance a captured texel holds, so one hot pixel does not sparkle in rough reflections. @default 65504 */
  readonly maxRadiance?: number;
}

/** An environment captured from a scene (createCubeCapture). */
export interface CubeCapture {
  /**
   * The captured environment: give it as SceneOptions.environment. It is black until the first update and changes in
   * place with each one. Owned by the capture.
   */
  readonly environment: Environment;
  /** Where the scene is seen from. Write it to move the capture; the next face drawn sees from there. */
  readonly position: Float32Array;
  readonly size: number;
  /** Steps of one whole update: six faces, the specular levels and the irradiance. */
  readonly steps: number;
  /** Scene draw calls of the faces the last update drew. */
  readonly draws: number;
  /**
   * Chooses the scene to capture and prepares it (load-time work). Another call moves the capture to that scene and
   * starts its cycle again.
   */
  attach(scene: CapturableScene): Promise<void>;
  /**
   * Runs the next `count` steps of the cycle, all that are left of it by default, and returns true when the call
   * finishes the cycle. Call it after engine.frame, so the frame's own motion history is not touched.
   */
  update(count?: number): boolean;
  /**
   * The captured light as one irradiance probe: 18 floats, linear RGB E/π for +X, −X, +Y, −Y, +Z, −Z, as
   * scene.updateIrradianceGrid takes them. Reads the GPU back, so call it after a finished update, not every frame.
   */
  probe(): Promise<Float32Array>;
  /** Releases the capture and its environment. Destroy the scenes that use the environment first. */
  destroy(): void;
}

/** The view target a face is drawn into, as a scene keeps its own (SceneOptions' texture targets). */
export interface CaptureTarget { readonly index: number; readonly texture: unknown; readonly width: number; readonly height: number }

/** A renderer's half of a capture (cube-capture-webgpu.ts, gl/cube-capture.ts). */
export interface CaptureHalf {
  /** The face target for `scene`'s colour format. */
  target(scene: SceneCore): CaptureTarget;
  /** The drawn face, mirrored into face `face` of the work cube. */
  face(face: number): void;
  /** Level `level` of the specular cube from the work cube; 0 mips the work cube and copies it. */
  level(level: number): void;
  /** The irradiance cube, then the scene's ambient light follows. */
  irradiance(scene: SceneCore): void;
  /** The centre of each irradiance face into `out` (18 floats). */
  probe(out: Float32Array): Promise<Float32Array>;
  /** Releases what the half made, the environment's maps excepted. */
  release(): void;
}
