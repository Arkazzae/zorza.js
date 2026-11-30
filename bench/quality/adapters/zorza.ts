// Zorza.js in the quality suite: the engine's public API (src/engine.ts, the
// pack reader, src/anim) used as bench/adapters/zorza.ts uses it. The model
// arrives as the pack tools/pack.ts made of the GLB the references load.
//
// The benchmark records two differences from the other engines that this suite
// removes, because here they would count as picture differences: the
// background (Scene.clearColor set to black) and the output dither (off).

import { createEngine, lookAt, type Engine, type Scene as EngineScene, type Camera } from '../../../src/engine.ts';
import type { LightDesc, SceneContent, StaticInstanceDesc } from '../../../src/render/content-types.ts';
import { fetchPackStream, placeModel } from '../../../src/asset/pack-reader.ts';
import { clipMask, compileGraph, createAnimWorld, createClip, createSkeleton, type AnimClip, type AnimWorld, type LayerDesc } from '../../../src/anim/index.ts';
import type { QualityAdapter, QualityInfo } from '../adapter.ts';
import type { SceneSpec } from '../fit.ts';

export function createAdapter(): QualityAdapter {
  let engine: Engine;
  let es: EngineScene;
  let camera: Camera;
  let device: GPUDevice;
  let world: AnimWorld | null = null;
  /** Animation time the world has been advanced to. */
  let shown = 0;
  const warnings: string[] = [];
  const notes: string[] = [];
  const extra: Record<string, unknown> = {};

  return {
    id: 'zorza', version: 'working tree',
    async init(canvas: HTMLCanvasElement, width: number, height: number) {
      engine = await createEngine(canvas, {
        tier: 'high', fixedDt: 1 / 60, timestamps: false,
        // A GPU validation error is a page error to the driver: the launch gives no picture.
        onError: (m: string) => console.error(`zorza: ${m}`),
      });
      engine.resize(width, height, 1);
      Object.assign(engine.post, {
        toneMapper: 'neutral', bloom: 0, lutStrength: 0, vignette: 0, grain: 0, autoExposure: false,
        depthOfField: false, dynamicResolution: false, renderScale: 1, dither: 0,
      });
      notes.push('tier high: MSAA 4×, anisotropy 8; HDR scene colour (' + engine.stats.colorFormat + ') resolved, then the output pass with PBR Neutral');
      notes.push('engine.post: bloom, LUT, vignette, grain, auto exposure, depth of field and dynamic resolution off; dither 0 (the default is 1 LSB)');
    },
    async load(url: string, spec: SceneSpec) {
      const pack = await fetchPackStream(url);
      const pc = await pack.content();
      warnings.push(...pc.warnings);
      const statics: StaticInstanceDesc[] = [];
      // Skinned meshes are spawned, not placed; each names its skeleton in the pack's table of contents.
      const skinned: { mesh: number; skeleton: number }[] = [];
      for (const [name, entry] of pc.models) {
        statics.push(...placeModel(pc, name, [0, 0, 0]));
        const toc = pack.toc.models[pack.modelIndex(name)];
        entry.meshes.forEach((mesh, k) => {
          if (pc.meshes[mesh].layout === 'skinned') skinned.push({ mesh, skeleton: pack.toc.meshes[toc.meshes[k]].skeleton });
        });
      }
      const lights: LightDesc[] = spec.lights.map((l) => ({ kind: 'point', position: l.position, color: l.color, intensity: l.intensity, range: l.range, layer: 0 }));
      const content: SceneContent = { meshes: pc.meshes, textures: pc.textures, materials: pc.materials, statics, lights };
      const skeletonIds = [...new Set(skinned.map((s) => s.skeleton))];
      const joints = skeletonIds.reduce((n, s) => n + pack.toc.skeletons[s].jointCount, 0);
      es = await engine.createScene(content, {
        dynamicCapacity: Math.max(1, skinned.length), jointCapacity: Math.max(1, joints), maxLights: Math.max(1, lights.length),
      });
      es.envIntensity = 0;
      es.exposure = 1;
      es.clearColor.fill(0);
      notes.push('envIntensity 0: the procedural environment cube is not sampled; Scene.clearColor black');
      device = es.internal.dynamic.device;

      // One animated instance per skeleton; every mesh skinned to it shares its joint range.
      const names = spec.animation?.names ?? [];
      const played: string[] = [];
      if (skeletonIds.length > 0) world = createAnimWorld();
      for (const id of skeletonIds) {
        const skeleton = createSkeleton(await pack.skeleton(id));
        const clips: AnimClip[] = [];
        for (let ci = 0; ci < pack.toc.clips.length; ci++) {
          const c = pack.toc.clips[ci];
          // tools/pack.ts names a clip after its glTF animation, with '/<skeleton>' added when the animation drives several.
          if (c.skeleton !== id || !names.some((n) => c.name === n || c.name.startsWith(`${n}/`))) continue;
          clips.push(createClip(skeleton, c.encoding === 'reduced-q16' ? await pack.reducedClip(ci) : await pack.clip(ci)));
          played.push(c.name);
        }
        // The clips play together, one graph layer each: the first is the base, every other an override that
        // owns the joints its clip moves (clipMask), so each glTF animation drives the nodes it targets. States
        // hold their last frame past a clip's end. Clips are keyed by position, so equal names stay apart.
        const set: Record<string, AnimClip> = {};
        const layers: LayerDesc[] = clips.map((clip, i) => {
          set[`clip${i}`] = clip;
          return { ...(i > 0 ? { mask: clipMask(skeleton, clip) } : {}), states: { play: { motion: `clip${i}`, loop: false } } };
        });
        const graph = clips.length > 0 ? compileGraph({ layers }, skeleton, set) : null;
        if (clips.length > 1) notes.push(`${clips.length} clips on skeleton '${skeleton.name}': one graph layer each, every layer after the first masked to the joints its clip moves (clipMask)`);
        const instance = world!.add(skeleton, { graph, sink: es });
        for (const s of skinned) if (s.skeleton === id) es.spawn(s.mesh, { jointOffset: instance.jointOffset });
      }
      if (spec.animation) {
        extra.animation = { wanted: names, clips: played };
        if (played.length === 0) warnings.push(`no clip in the pack for animation ${names.map((n) => `'${n}'`).join(', ')}: drawn in the rest pose`);
      }
      camera = engine.createCamera(spec.camera.fovY, spec.camera.near);
      const { eye, target } = spec.camera;
      lookAt(camera, eye[0], eye[1], eye[2], target[0], target[1], target[2]);
      notes.push('reverse-Z projection with an infinite far plane: the scene\'s far distance is not used');
    },
    render(time: number) {
      if (world) {
        // Every graph starts at time 0; advancing by the difference puts all its clips at `time`.
        world.update(time - shown);
        shown = time;
      }
      engine.frame(es, camera, performance.now());
    },
    flush() { return device.queue.onSubmittedWorkDone(); },
    info(): QualityInfo {
      const st = engine.stats;
      return {
        warnings, notes, ...extra,
        drawCalls: st.drawCalls, triangles: st.triangles, pipelines: st.pipelines, lateCompiles: st.lateCompiles, gpuErrors: st.gpuErrors,
        msaa: st.msaa, colorFormat: st.colorFormat,
      };
    },
  };
}
