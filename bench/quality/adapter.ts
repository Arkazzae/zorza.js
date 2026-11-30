// The contract between the quality page and one engine. Unlike the benchmark's
// adapter there is no frame loop and nothing is timed: an engine loads one
// model under the scene the driver computed (fit.ts) and draws it at one moment.

import type { SceneSpec } from './fit.ts';

export interface QualityAdapter {
  /** Engine id, e.g. 'three-webgpu'. */
  readonly id: string;
  /** Library version actually running. */
  readonly version: string;
  /**
   * Creates the renderer with the settings the bench equalises (bench/README.md): 4× MSAA, Khronos
   * PBR Neutral tone mapping, sRGB output, black background, no environment, no shadows, no post effects.
   */
  init(canvas: HTMLCanvasElement, width: number, height: number): Promise<void>;
  /**
   * Loads the model at `url` (a pack for Zorza, the GLB for the references) and sets up the scene's
   * camera, lights and animation. Lights and cameras stored in the file are left out. Resolves when
   * every texture is uploaded and every pipeline compiled.
   */
  load(url: string, scene: SceneSpec): Promise<void>;
  /** Poses the model at `time` seconds of the scene's animation (ignored without one) and draws one frame. */
  render(time: number): void;
  /** Resolves when all submitted GPU work has finished. */
  flush(): Promise<void>;
  info(): QualityInfo;
}

export interface QualityInfo {
  /** What the engine or its loader reported about the model: features it could not express or left out. */
  warnings: string[];
  /** Every setting this adapter made to meet the common conditions, and every one it could not make. */
  notes: string[];
  [key: string]: unknown;
}
