// The contract between the harness and one engine. The harness owns the
// requestAnimationFrame loop and calls, per frame:
//   scene.update(frame, arrays)      — identical arithmetic for every engine (timed as "update")
//   adapter.sync(frame, camera)      — engine-imposed conversion of the neutral arrays (timed as "sync")
//   adapter.render(frame, nowMs)     — the engine's own per-frame update and render submission ("render")
// Engine CPU per frame = sync + render.

import type { CameraPose, FrameArrays, Scene } from '../shared/types.ts';
import type { LoadedScene } from '../shared/load-scene.ts';
import type { ChurnStats } from '../shared/churn.ts';
import type { S5Work } from '../shared/closed-form-particles.ts';

export interface AdapterOptions {
  width: number;
  height: number;
  /** Variant flags from the URL (e.g. merge=0). */
  params: URLSearchParams;
}

export interface LoadTimings {
  /** ms since navigation start, filled by the adapter as phases finish. */
  fetched?: number;
  parsed?: number;
  uploaded?: number;
  firstSubmit?: number;
}

export interface Adapter {
  /** Engine id, e.g. 'three-webgpu'. */
  readonly id: string;
  /** Library version actually running. */
  readonly version: string;
  /** 'webgpu' or 'webgl2'. */
  readonly backend: string;
  init(canvas: HTMLCanvasElement, options: AdapterOptions): Promise<void>;
  /** Builds the scene. May replace arrays.instanceTrs with engine-owned storage of the same layout. */
  build(scene: Scene, arrays: FrameArrays): Promise<void>;
  sync(frame: number, camera: CameraPose): void;
  render(frame: number, nowMs: number): void;
  /** Resolves when all submitted GPU work has finished. */
  flush(): Promise<void>;
  /** Engine-reported numbers (draw calls, triangles, memory) and every deviation from the common settings. */
  info(): AdapterInfo;
  /** Releases frame resources and the renderer when the benchmark page closes. */
  destroy?(): void;
  /**
   * Load scene: called before init() so downloading overlaps device creation and pipeline
   * compilation, as an application would do it. `url` may be a comma-separated list.
   */
  prefetch?(url: string, timings: LoadTimings): void;
  /** Builds file-backed content before the harness renders and flushes the first frame. */
  load?(url: string, timings: LoadTimings, scene: LoadedScene): Promise<void>;
  /** Prepares file-backed content while a different scene keeps rendering. */
  stageLoad?(url: string, timings: LoadTimings, scene: LoadedScene): Promise<() => void>;
}

export interface AdapterInfo {
  churn?: ChurnStats;
  closedFormParticles?: S5Work;
  drawCalls?: number;
  triangles?: number;
  gpuBufferBytes?: number;
  gpuTextureBytes?: number;
  msaa?: number;
  hdrTarget?: boolean;
  toneMapping?: string;
  lightPath?: string;
  notes: string[];
  [key: string]: unknown;
}
