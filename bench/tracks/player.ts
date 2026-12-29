// Replays a track manifest on one Zorza engine. Poses, cuts and exposure come from the manifest; meshes, placements
// and the moving instances from the fixture of its scene and seed. Other engines replay the same manifest over the
// same fixture through their bench adapters.

import { createEngine, lookAt, type Engine, type Scene as EngineScene } from '../../src/engine.ts';
import type { OcclusionCulling } from '../../src/occlusion/index.ts';
import type { Upscaler } from '../../src/render/upscale.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import { material, mesh, pointLight, texture } from '../adapters/zorza.ts';
import type { SceneContent } from '../../src/scene-contract/content-types.ts';
import type { FrameArrays } from '../shared/types.ts';
import type { TrackManifest } from './manifest.ts';
import { buildTrackScene, type TrackScene } from './scenes.ts';
import { extrasOf, SHADE, type Variant } from './variants.ts';

const SUN: readonly [number, number, number][] = [[0.4, -1, -0.5], [-0.3, -1, -0.4], [0.2, -1, 0.6], [-0.5, -1, 0.2]];

export interface PlayOptions {
  readonly backend: 'webgpu' | 'webgl2';
  readonly size: number;
  /** Output size; the manifest's when absent. */
  readonly width?: number;
  readonly height?: number;
  /** createOcclusionCulling (zorzajs/occlusion) on the scene, with or without counters. */
  readonly occlusion?: boolean | { readonly counters: boolean };
  /** EngineOptions.msaa 1; the tier's own when absent. */
  readonly msaa?: 1;
  /** PostSettings.renderScale, 1 when absent. */
  readonly scale?: number;
  /** createUpscaler (zorzajs/upscale) on the scene. */
  readonly upscaler?: boolean;
  /** SceneOptions.chunkSize; the track's own when absent. */
  readonly chunkSize?: number;
  /** What is played besides the manifest (variants.ts). */
  readonly variant?: Variant;
  /**
   * Every light of the track casts, beside a sun with four cascades that turns every 30 frames: the tracks' own lights
   * cast none. For the comparison of shadow maps.
   */
  readonly shadows?: boolean;
  /** GPU timestamps: timed runs only. */
  readonly timestamps?: boolean;
  /** For the pipeline audit (bench/pipelines): PostSettings.directOutput at scene build, and the load's three stages. */
  readonly directOutput?: boolean;
  onEngine?(engine: Engine): void;
  onContent?(content: SceneContent): void;
  onScene?(): void;
}

export interface Player {
  readonly canvas: HTMLCanvasElement;
  readonly engine: Engine;
  readonly scene: EngineScene;
  readonly culling: OcclusionCulling | null;
  readonly upscaler: Upscaler | null;
  readonly camera: Camera;
  readonly track: TrackScene;
  readonly arrays: FrameArrays;
  readonly width: number;
  readonly height: number;
  /** Draws frame `index` of the manifest. Frames must be drawn in order from 0 (cuts and history depend on it). */
  draw(index: number): void;
  /** Makes the variant's changes of frame `index`, ahead of draw(index): its commit, size and cut. */
  change(index: number): Promise<string | null>;
  /** CPU milliseconds of the last draw's engine frame. */
  readonly drawMs: number;
  close(): void;
}

export async function openPlayer(manifest: TrackManifest, options: PlayOptions): Promise<Player> {
  const track = buildTrackScene(manifest.scene, options.size);
  if (track.seed !== manifest.seed) throw new Error(`${manifest.scene}: the fixture's seed differs from the manifest's`);
  const width = options.width ?? manifest.width, height = options.height ?? manifest.height;
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const errors: string[] = [];
  const engine = await createEngine(canvas, {
    tier: 'high', fixedDt: 1 / manifest.fps, backend: options.backend, timestamps: options.timestamps ?? false,
    ...(options.msaa === 1 ? { msaa: 1 as const } : {}),
    onError: message => { errors.push(message); console.error(message); },
  });
  try {
    if (engine.backend !== options.backend) throw new Error(`track asked for ${options.backend}, got ${engine.backend}`);
    engine.resize(width, height, 1);
    options.onEngine?.(engine);
    // The control settings (docs/development/measurement-tracks.md): temporal antialiasing at native scale, nothing
    // that adapts or varies between runs.
    Object.assign(engine.post, {
      taa: true, toneMapper: 'neutral', bloom: 0, lutStrength: 0, vignette: 0, grain: 0, dither: 0, sharpen: 0,
      autoExposure: false, depthOfField: false, dynamicResolution: false, renderScale: options.scale ?? 1, directOutput: options.directOutput ?? false,
    });
    const meshMaterial = new Int32Array(track.meshes.length);
    for (let i = track.statics.count - 1; i >= 0; i--) meshMaterial[track.statics.mesh[i]] = track.statics.material[i];
    const moving = track.instances;
    if (moving) for (let m = 0; m < track.meshes.length; m++) if (moving.materialOfMesh[m] >= 0) meshMaterial[m] = moving.materialOfMesh[m];
    const t = track.statics.trs;
    const statics = Array.from({ length: track.statics.count }, (_, i) => {
      const o = i * 8;
      return {
        mesh: track.statics.mesh[i], materials: [track.statics.material[i]], position: [t[o], t[o + 1], t[o + 2]] as [number, number, number],
        rotation: [t[o + 4], t[o + 5], t[o + 6], t[o + 7]] as [number, number, number, number], scale: t[o + 3],
      };
    });
    const lights = track.lights.map((l, i) => pointLight(track.lightPositions.subarray(i * 3, i * 3 + 3), l.color, l.intensity, l.range));
    if (options.shadows) {
      for (let i = 0; i < lights.length; i++) lights[i] = { ...lights[i], castShadows: true };
      lights.push({ name: 'sun', kind: 'directional', direction: SUN[0], color: [1, 1, 1], intensity: 1, castShadows: true, shadow: { cascades: 4, distance: 60 } });
    }
    const content: SceneContent = {
      meshes: track.meshes.map((m, i) => mesh(m, meshMaterial[i])),
      textures: await Promise.all(track.textures.map(texture)),
      materials: track.materials.map(material), statics, lights,
    };
    options.onContent?.(content);
    const extras = extrasOf(options.variant, manifest, content, track.chunkSize);
    const scene = await engine.createScene(extras.content, {
      ...(options.variant === 'hooks' ? { hooks: [SHADE] } : {}),
      ...(options.variant === 'edits' ? { editable: true } : {}),
      ...(options.variant === 'cutoff' || options.variant === 'fade' ? { cutoff: { size: { hideBelow: 4, showAbove: 8 }, fade: options.variant === 'fade' } } : {}),
      dynamicCapacity: Math.max(1, moving?.count ?? 0), maxLights: lights.length, chunkSize: options.chunkSize ?? track.chunkSize,
      ambient: track.ambient,
      // WebGL 2 keeps instanced statics in the dynamic set, whose handles must be able to number them all.
      maxInstances: track.statics.count + (moving?.count ?? 0) + (options.variant === undefined ? 0 : 1000),
    });
    options.onScene?.();
    const culling = options.occlusion
      ? await (await import('../../src/occlusion/index.ts')).createOcclusionCulling(scene, typeof options.occlusion === 'object' ? options.occlusion : {})
      : null;
    // Last: what joins a frame has to be made before the upscaler.
    const upscaler = options.upscaler ? await (await import('../../src/render/upscale.ts')).createUpscaler(scene) : null;
    scene.envIntensity = 0;
    scene.clearColor.set(track.clear);
    let slot = 0;
    const count = moving?.count ?? 0;
    for (let i = 0; i < count; i++) {
      const instance = scene.add(moving!.mesh[i]);
      if (i === 0) slot = instance.slot;
      else if (instance.slot !== slot + i) throw new Error('track instances need consecutive slots');
    }
    const arrays: FrameArrays = {
      instanceTrs: scene.transforms.subarray(slot * 8, (slot + count) * 8),
      jointRotations: new Float32Array(0), lightPositions: track.lightPositions,
    };
    // View lists are drawn without temporal antialiasing here: the comparison reads one unjittered image.
    if (extras.mirrorPose !== null) engine.post.taa = false;
    const camera = engine.createCamera(manifest.fovY, manifest.near);
    let size: [number, number] = [width, height], drawMs = 0;
    const mirror = engine.createCamera(manifest.fovY, manifest.near);
    if (extras.mirrorPose) lookAt(mirror, ...extras.mirrorPose[0], ...extras.mirrorPose[1]);
    const views = extras.mirrorPose === null ? null : await engine.prepareViews(scene, [
      { camera: mirror, destination: extras.target, mask: 1 },
      { camera, rect: { x: 0, y: 0, width, height } },
    ]);
    return {
      canvas, engine, scene, culling, upscaler, camera, track, arrays,
      get width() { return size[0]; },
      get height() { return size[1]; },
      get drawMs() { return drawMs; },
      async change(index) {
        const step = extras.steps.get(index);
        if (step === undefined) return null;
        if (step.size) { size = step.size; engine.resize(size[0], size[1], 1); }
        if (step.cut) engine.cut();
        if (step.add || step.remove) {
          const edit = scene.edit();
          for (const group of step.remove ?? []) edit.removeStatics(group);
          for (const { group, statics } of step.add ?? []) edit.addStatics(statics.map((s) => ({ ...s, group })));
          await edit.commit();
        }
        return step.name;
      },
      draw(index) {
        const f = manifest.frames[index];
        if (f.cut) { engine.cut(); views?.cut(1); }
        scene.exposure = f.exposure;
        lookAt(camera, f.eye[0], f.eye[1], f.eye[2], f.target[0], f.target[1], f.target[2]);
        track.update(index, arrays);
        if (options.shadows) scene.lights.sun.direction.set(...SUN[((index / 30) | 0) % SUN.length]);
        if (count > 0) scene.markMoved(slot, count);
        const before = performance.now();
        if (views) engine.frameViews(scene, views, f.t * 1000);
        else engine.frame(scene, camera, f.t * 1000);
        drawMs = performance.now() - before;
        if (errors.length) throw new Error(errors.join('; '));
      },
      close() { engine.destroy(); canvas.remove(); },
    };
  } catch (e) { engine.destroy(); canvas.remove(); throw e; }
}

/**
 * Draws frame 0 until the temporal resolve has loaded and holds a history, then cuts, so that the track starts from
 * the same state however long loading took.
 */
export async function settle(player: Player): Promise<void> {
  // The upscaler makes its textures over a few frames, and draws nothing until then.
  for (let i = 0; player.upscaler !== null && !player.upscaler.active; i++) {
    if (i > 600) throw new Error(`the upscaler did not start: ${player.upscaler.reason}`);
    await new Promise(requestAnimationFrame);
    player.draw(0);
  }
  // Without temporal antialiasing there is no history to wait for, only the targets' first frames.
  const held = (): boolean => (player.engine.post.taa ? player.engine.stats.taa.historyFrames >= 2 : player.engine.stats.frame >= 4);
  for (let i = 0; !held(); i++) {
    if (i > 600) throw new Error('temporal antialiasing did not start');
    await new Promise(requestAnimationFrame);
    player.draw(0);
  }
  player.engine.cut();
}
