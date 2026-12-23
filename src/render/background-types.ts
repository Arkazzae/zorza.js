// The types of a scene's background (createBackground). Types only, so the files a start
// loads name them without loading the background's code (background.ts, gl/background.ts).

import type { EnvironmentImage, EnvironmentSource } from './environments.ts';
import type { HookParamType } from './hook-core.ts';

/** How a screen image fills a view of another shape: cropped to fill it, whole with bars of the clear colour, or distorted. */
export type BackgroundFit = 'cover' | 'contain' | 'stretch';

/**
 * A background hook: WGSL in the portable subset that declares `fn background(c: BackgroundHookIn) -> vec3f`, the
 * linear radiance seen along `c.dir` (unit, world space, +Y up). `c.uv` is the pixel's place in the view (0–1, origin
 * top left) and `c.time` the engine clock in seconds.
 */
export interface BackgroundHookDesc {
  /** Unique in the engine among background hooks: another scene may give it only with the same source and parameters. */
  readonly name: string;
  readonly wgsl: string;
  /** Parameters by name and type, 16 floats at most, read as `c.params.<name>`; they start at 0. */
  readonly params?: Readonly<Record<string, HookParamType>>;
}

/** What a background shows: a screen-filling image, a sky that turns with the camera, or a hook's function of direction. */
export type BackgroundSource =
  /** Linear Float32 RGB or sRGB RGBA bytes, rows from the top, filling the view. */
  | { readonly image: EnvironmentImage; readonly sky?: never; readonly hook?: never }
  /** An equirectangular panorama or six cube faces (the form createEnvironment takes). */
  | { readonly sky: EnvironmentSource; readonly image?: never; readonly hook?: never }
  | { readonly hook: BackgroundHookDesc; readonly image?: never; readonly sky?: never };

/** createBackground's description: what is drawn where no surface is, separate from the environment that lights the scene. */
export type BackgroundDesc = BackgroundSource & {
  /** Multiplies the background's radiance; 1 is as given, below 1 dims it. @default 1 */
  readonly intensity?: number;
  /** Yaw of a sky or hook about +Y in radians, positive moves +X towards −Z (as EnvironmentOptions.rotation). @default 0 */
  readonly rotation?: number;
  /** How an image fills the view. @default 'cover' */
  readonly fit?: BackgroundFit;
  /** Initial values of a hook's parameters, by name. */
  readonly params?: Readonly<Record<string, number | readonly number[]>>;
};

/** The part of a Scene createBackground reads: give it the scene createScene returned. */
export interface BackgroundScene {
  readonly destroyed: boolean;
}

/** A scene's background (createBackground). Every change takes effect at the next frame and compiles nothing. */
export interface Background {
  intensity: number;
  rotation: number;
  fit: BackgroundFit;
  /**
   * Replaces the image or sky (load-time work: it uploads). A background made with a hook keeps its hook and takes no
   * image, and an image or sky background takes no hook, as neither pipeline is made for the other.
   */
  set(source: { readonly image: EnvironmentImage } | { readonly sky: EnvironmentSource }): void;
  /** Sets one parameter of a hook background. */
  setParam(name: string, value: number | readonly number[]): void;
  /** Releases it; the scene then shows its clear colour again. createBackground may give it another. */
  remove(): void;
}
