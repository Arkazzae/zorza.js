// Package entry `zorzajs/capture`: a scene seen from a point in six faces, filtered into an environment in place. The faces are
// camera views into a texture (views-webgpu.ts, gl/views-gl.ts), mirrored into a work cube; the filtering is the
// environment bake's own passes (environment-bake.ts and its WebGL 2 twin). A game that imports nothing from here
// fetches none of it.

import { fail } from '../core/assert.ts';
import { COUNT_NONE, record, release, type OwnedGpuObject } from '../gpu/resources.ts';
import { createCamera, lookAt } from '../scene-contract/camera.ts';
import { ALL_VISIBILITY } from '../scene-contract/views.ts';
import type { FrameTime, RenderBackend, SceneCore, ViewListCore, ViewSpec } from './backend.ts';
import type { CapturableScene, CaptureEngine, CaptureHalf, CaptureTarget, CubeCapture, CubeCaptureOptions } from './cube-capture-types.ts';
import type { GlBackend } from './gl/renderer.ts';
import type { Environment } from './environments.ts';
import type { WebGpuBackend } from './webgpu-backend.ts';

export type { CapturableScene, CaptureEngine, CubeCapture, CubeCaptureOptions } from './cube-capture-types.ts';

/** Each face's forward and up, +X, −X, +Y, −Y, +Z, −Z (environment.ts cubeDirection). */
export const CAPTURE_FACES: readonly (readonly [forward: readonly [number, number, number], up: readonly [number, number, number]])[] = [
  [[1, 0, 0], [0, 1, 0]], [[-1, 0, 0], [0, 1, 0]], [[0, 1, 0], [0, 0, -1]],
  [[0, -1, 0], [0, 0, 1]], [[0, 0, 1], [0, 1, 0]], [[0, 0, -1], [0, 1, 0]],
];

/**
 * Makes an environment that is captured from a scene: six faces seen from a point, filtered in place. Give
 * `capture.environment` to createScene, then `attach(scene)` and `update()`. Load-time work.
 *
 * @example
 * const capture = await createCubeCapture(engine, { position: [0, 1, 0], mask: ~BALL });
 * const scene = await engine.createScene(content, { environment: capture.environment });
 * await capture.attach(scene);
 */
export async function createCubeCapture(engine: CaptureEngine, options: CubeCaptureOptions = {}): Promise<CubeCapture> {
  if (engine === null || typeof engine?.createEnvironment !== 'function') fail('createCubeCapture: give the engine first');
  const { size = 128, position = [0, 0, 0], near = 0.1, mask = ALL_VISIBILITY, maxRadiance = 65504 } = options;
  if (!Number.isInteger(size) || size < 16 || size > 256 || (size & (size - 1)) !== 0) {
    fail('createCubeCapture: size must be a power of two from 16 to 256');
  }
  if (!Array.isArray(position) || position.length !== 3 || !position.every(Number.isFinite)) {
    fail('createCubeCapture: position must be three finite numbers');
  }
  if (!Number.isFinite(near) || near <= 0) fail('createCubeCapture: near must be greater than 0');
  if (!Number.isFinite(mask)) fail('createCubeCapture: mask must be a 32-bit integer');
  if (!Number.isFinite(maxRadiance) || maxRadiance <= 0 || maxRadiance > 65504) {
    fail('createCubeCapture: maxRadiance must be greater than 0 and at most 65504');
  }
  const black = { width: 4, height: 4, data: new Uint8Array(64) };
  const environment: Environment = await engine.createEnvironment({ faces: [black, black, black, black, black, black] }, { size });

  // The renderer's half is made by the first attach, which brings the renderer with the scene.
  let half: CaptureHalf | null = null, backend: RenderBackend, views: NonNullable<RenderBackend['views']>, time: FrameTime;
  const makeHalf = async (): Promise<CaptureHalf> => backend.backend === 'webgpu'
    ? (await import('./cube-capture-webgpu.ts')).createWebGpuCapture((backend as WebGpuBackend).renderer, environment, size, maxRadiance)
    : (await import('./gl/cube-capture.ts')).createGlCapture(backend as GlBackend, environment, size, maxRadiance);

  const camera = createCamera({ fovY: Math.PI / 2, near });
  const at = Float32Array.from(position);
  const maxMip = Math.log2(size / 8), steps = 6 + maxMip + 2;
  const frame: FrameTime = { time: 0, dt: 0, frame: 0 };
  let source: CapturableScene | null = null, core: SceneCore | null = null, list: ViewListCore | null = null, target: CaptureTarget | null = null;
  let next = 0, draws = 0, attaching = false, destroyed = false;

  // The view list is also the scene's to release, so destroying the scene frees its targets.
  let owned: OwnedGpuObject | null = null;
  const detach = (): void => {
    if (owned !== null) release(core!.mem, owned);
    owned = null; list = null; source = null; core = null; target = null;
  };
  // The face's view target is in the scene's list only while its view list is prepared or drawn.
  const targets = (scene: SceneCore): CaptureTarget[] => (scene as unknown as { viewTargets: CaptureTarget[] }).viewTargets;
  const lend = (scene: SceneCore, lent: CaptureTarget): void => { targets(scene).push(lent); };
  const unlend = (scene: SceneCore, lent: CaptureTarget): void => {
    const i = targets(scene).indexOf(lent);
    if (i >= 0) targets(scene).splice(i, 1);
  };

  const drawFace = (face: number): void => {
    const scene = core!, [forward, up] = CAPTURE_FACES[face];
    camera.up.set(up);
    lookAt(camera, at[0], at[1], at[2], at[0] + forward[0], at[1] + forward[1], at[2] + forward[2]);
    frame.time = time.time; frame.frame = time.frame;
    // Particles step with each view drawn, so a capture leaves them out.
    const holder = scene as unknown as { effects: unknown };
    const effects = holder.effects;
    holder.effects = null;
    lend(scene, target!);
    try {
      views.render(list!, frame);
    } finally {
      unlend(scene, target!);
      holder.effects = effects;
    }
    draws += backend.stats.drawCalls;
    half!.face(face);
  };

  return {
    environment, position: at, size, steps,
    get draws() { return draws; },
    async attach(scene: CapturableScene): Promise<void> {
      if (destroyed) fail('cube capture: it was destroyed');
      if (attaching) fail('cube capture: attach is still preparing the previous scene');
      if (scene.destroyed) fail('cube capture: the scene was destroyed');
      attaching = true;
      detach();
      next = 0;
      const to = (scene as unknown as { readonly internal?: SceneCore }).internal;
      let lent: CaptureTarget, effects: unknown, holder: { effects: unknown };
      try {
        if (to?.host === undefined) fail('cube capture: attach takes a scene of createScene');
        if (half !== null && to.host[0] !== backend) fail('cube capture: the scene belongs to another engine');
        if (to.fog?.space === 'srgb') {
          fail('cube capture: a scene with display-space fog keeps no linear colour to capture; use fog space \'linear\'');
        }
        [backend, time] = to.host;
        views = backend.views ?? fail('cube capture: this renderer draws no camera views');
        half ??= await makeHalf();
        lent = half.target(to);
        holder = to as unknown as { effects: unknown };
        effects = holder.effects;
      } catch (error) {
        attaching = false;
        throw error;
      }
      lend(to, lent);
      try {
        const spec: ViewSpec = { camera, destination: lent.index, mask };
        holder.effects = null;
        const preparing = views.prepare(to, [spec]);
        const prepared = await preparing;
        if (destroyed || scene.destroyed) { views.release(prepared); fail('cube capture: it or the scene was destroyed while it was prepared'); }
        source = scene; core = to; list = prepared; target = lent;
        owned = { label: 'cube capture views', destroy: () => { if (!prepared.released) views.release(prepared); } } as unknown as OwnedGpuObject;
        record(to.mem, owned, COUNT_NONE, 0);
      } finally {
        holder.effects = effects;
        unlend(to, lent);
        attaching = false;
      }
    },
    update(count = steps): boolean {
      if (destroyed) fail('cube capture: it was destroyed');
      if (core === null || list === null || list.released || source!.destroyed) fail('cube capture: attach a live scene before update');
      if (!(count >= 1)) fail('cube capture: update takes a count of 1 or more steps');
      draws = 0;
      for (let done = 0; done < count; done++) {
        if (next < 6) drawFace(next);
        else if (next <= 6 + maxMip) half!.level(next - 6);
        else half!.irradiance(core);
        next = (next + 1) % steps;
        if (next === 0) return true;
      }
      return false;
    },
    probe(): Promise<Float32Array> {
      if (destroyed) fail('cube capture: it was destroyed');
      if (half === null) fail('cube capture: attach a scene before probe');
      return half.probe(new Float32Array(18));
    },
    destroy(): void {
      if (destroyed) return;
      // Throws while a live scene uses the environment, leaving the capture as it was.
      environment.destroy();
      destroyed = true;
      detach();
      half?.release();
    },
  };
}
