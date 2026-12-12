// Zorza.js in the quality suite: the engine's public API (src/engine.ts, the
// pack reader, src/anim) used as bench/adapters/zorza.ts uses it. The model
// arrives as the pack tools/pack.ts made of the GLB the references load.
//
// The benchmark records two differences from the other engines that this suite
// removes, because here they would count as picture differences: the
// background (Scene.clearColor set to black) and the output dither (off).

import { createEngine, lookAt, type Engine, type Scene as EngineScene, type Camera } from '../../../src/engine.ts';
import type { LightDesc, SceneContent, StaticInstanceDesc } from '../../../src/scene-contract/content-types.ts';
import { fetchPackStream, placeModel } from '../../../src/asset/pack-reader.ts';
import {
  clipMask, compileGraph, createAnimWorld, createClip, createMaterialTracks, createSkeleton, sampleMaterialTracks, type AnimClip, type AnimWorld,
  type LayerDesc, type MaterialTracks,
} from '../../../src/anim/index.ts';
import type { QualityAdapter, QualityInfo } from '../adapter.ts';
import type { SceneSpec } from '../fit.ts';
import { fetchBenchmarkSky } from '../../shared/adapt-lighting.ts';
import { describeFog } from '../fog.ts';

export function createAdapter(): QualityAdapter {
  let engine: Engine;
  let es: EngineScene;
  let camera: Camera;
  let device: GPUDevice | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let world: AnimWorld | null = null;
  // Texture transform tracks (KHR_animation_pointer; ARCHITECTURE §8, Material animation), sampled at the photographed time.
  const materialTracks: MaterialTracks[] = [];
  /** Animation time the world has been advanced to. */
  let shown = 0;
  const warnings: string[] = [];
  const notes: string[] = [];
  const extra: Record<string, unknown> = {};

  return {
    id: 'zorza', version: 'working tree',
    async init(canvas: HTMLCanvasElement, width: number, height: number) {
      // The backend the suite forces (--zorza-backend, the page's backend parameter), never 'auto': a picture must be
      // the named backend's. The suite checks engine.backend (info) before it takes a picture.
      const backend = new URLSearchParams(location.search).get('backend') ?? 'webgpu';
      if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error(`zorza: backend expects webgpu or webgl2, not ${backend}`);
      engine = await createEngine(canvas, {
        tier: 'high', fixedDt: 1 / 60, timestamps: false, backend,
        // A GPU validation error is a page error to the driver: the launch gives no picture.
        onError: (m: string) => console.error(`zorza: ${m}`),
      });
      if (engine.backend === 'webgl2') gl = canvas.getContext('webgl2');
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
      // Skinned meshes are spawned, not placed; each names its skeleton in the pack's table of contents. So are
      // meshes whose morph weights a skeleton's clips animate (TocMorph.skeleton): their weights follow the pose.
      const skinned: { mesh: number; skeleton: number; morphSkeleton: number; firstWeight: number }[] = [];
      // Copies scaled per axis (fit.ts CopiesSpec.scales) are spawned, not placed: their meshes are listed in
      // SceneOptions.stretch and each copy's are placed with setTransformAxes, so they draw through the stretch and
      // mirror twin pipelines (ARCHITECTURE §5), where placed statics would be merged and their scale baked on the CPU.
      const scales = spec.copyScales ?? null;
      const stretched: number[] = [];
      for (const [name, entry] of pc.models) {
        const toc = pack.toc.models[pack.modelIndex(name)];
        const animatedMorph = new Set<number>();
        entry.meshes.forEach((mesh, k) => {
          const tm = pack.toc.meshes[toc.meshes[k]];
          const morph = tm.morph && tm.morph.skeleton >= 0 ? tm.morph : null;
          if (morph) animatedMorph.add(mesh);
          if (pc.meshes[mesh].layout === 'skinned' || morph) {
            skinned.push({ mesh, skeleton: tm.skeleton, morphSkeleton: morph ? morph.skeleton : -1, firstWeight: morph ? morph.firstWeight : 0 });
          }
        });
        // Copies (fit.ts copyOffsets) are placed like the model, once per offset; fit.ts allows them only without animation.
        if (scales) stretched.push(...placeModel(pc, name, [0, 0, 0]).map((s) => s.mesh).filter((m) => !animatedMorph.has(m)));
        else for (const t of spec.copies ?? [[0, 0, 0]]) statics.push(...placeModel(pc, name, t).filter((s) => !animatedMorph.has(s.mesh)));
      }
      if (spec.copies) {
        if (skinned.length) throw new Error('zorza: copies of a skinned or morph-animated model are not supported');
        notes.push(scales
          ? `${spec.copies.length} copies scaled per axis: SceneOptions.stretch lists the model's ${stretched.length} static mesh(es), spawned once per copy and placed with Scene.setTransformAxes (offset, identity rotation, the copy's scale), so they draw through the stretch and mirror twin pipelines`
          : `${spec.copies.length} copies at depth (placeModel at each offset)`);
      }
      // Fog (ARCHITECTURE §17): the case's colour and density as given (both are the engine's convention: linear,
      // mixed before exposure and tone mapping, at the view depth), and the exempt glTF materials opted out by name.
      let materials = pc.materials;
      if (spec.fog) {
        const exempt = new Set(spec.fog.exempt ?? []);
        for (const name of exempt) if (!materials.some((m) => m.name === name)) throw new Error(`zorza: no material '${name}' to draw without fog`);
        materials = materials.map((m) => (m.name !== undefined && exempt.has(m.name) ? { ...m, fog: false } : m));
        notes.push(`${describeFog(spec.fog)}: SceneOptions.fog at the view depth${exempt.size ? '; MaterialDesc.fog false on the exempt' : ''}`);
      }
      const lights: LightDesc[] = spec.lights.map((l) => ({ kind: 'point', position: l.position, color: l.color, intensity: l.intensity, range: l.range }));
      const content: SceneContent = { meshes: pc.meshes, textures: pc.textures, materials, statics, lights };
      const skeletonIds = [...new Set(skinned.flatMap((s) => [s.skeleton, s.morphSkeleton]).filter((s) => s >= 0))];
      const joints = skeletonIds.reduce((n, s) => n + pack.toc.skeletons[s].jointCount, 0);
      const spawned = scales ? scales.length * stretched.length : 0;
      const environment = spec.ibl ? await engine.createEnvironment(await fetchBenchmarkSky(spec.ibl.url), { rotation: spec.ibl.rotation }) : undefined;
      es = await engine.createScene(content, {
        dynamicCapacity: Math.max(1, skinned.length + spawned), jointCapacity: Math.max(1, joints), maxLights: Math.max(1, lights.length),
        ...(spec.fog ? { fog: { color: spec.fog.color, density: spec.fog.density } } : {}),
        ...(scales ? { stretch: stretched } : {}),
        ...(environment ? { environment } : {}),
        ...(spec.ambient ? { ambient: spec.ambient } : {}),
      });
      if (scales) {
        spec.copies!.forEach((t, k) => {
          const s = scales[k];
          for (const mesh of stretched) es.setTransformAxes(es.spawn(mesh), t[0], t[1], t[2], 0, 0, 0, 1, s[0], s[1], s[2]);
        });
      }
      es.envIntensity = spec.ibl?.intensity ?? 0;
      es.exposure = 1;
      es.clearColor.fill(0);
      notes.push(spec.ibl ? `Custom RGBE environment at intensity ${es.envIntensity}, yaw ${spec.ibl.rotation} radians; clear black`
        : 'envIntensity 0: the procedural environment cube is not sampled; Scene.clearColor black');
      if (spec.ambient) notes.push('SceneOptions.ambient supplies the shared sky/ground hemisphere');
      if (gl === null) device = es.internal.dynamic.stores.device;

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
        for (const s of skinned) {
          if (s.skeleton !== id && s.morphSkeleton !== id) continue;
          // A skinned mesh follows its skeleton's joints; a morphed one takes its weights from the pose of the
          // skeleton whose clips animate them (the same one when the mesh has both).
          const handle = es.spawn(s.mesh, s.skeleton === id ? { jointOffset: instance.jointOffset } : {});
          if (s.morphSkeleton === id) world!.bindMorph(instance, handle, s.firstWeight);
        }
        if (skeleton.weightCount > 0) notes.push(`skeleton '${skeleton.name}': ${skeleton.weightCount} morph weights, sampled with its clips and written with Scene.setMorphWeights (AnimWorld.bindMorph)`);
      }
      // The material channels of the wanted clips (with a skeleton or without, −1), bound to the content's materials.
      for (const [name, entry] of pc.models) {
        for (const ci of pack.toc.models[pack.modelIndex(name)].clips) {
          const c = pack.toc.clips[ci];
          if (!c.targets || !names.some((n) => c.name === n || c.name.startsWith(`${n}/`))) continue;
          materialTracks.push(createMaterialTracks(await pack.clip(ci), entry.materials));
          if (!played.includes(c.name)) played.push(c.name);
        }
      }
      if (materialTracks.length > 0) notes.push(`${materialTracks.length} clips with texture transform tracks (KHR_animation_pointer): sampled at the photographed time and written with Scene.setTextureTransform`);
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
      for (const t of materialTracks) sampleMaterialTracks(t, time, es);
      engine.frame(es, camera, performance.now());
    },
    flush() {
      if (device !== null) return device.queue.onSubmittedWorkDone();
      gl?.finish();
      return Promise.resolve();
    },
    info(): QualityInfo {
      const st = engine.stats;
      return {
        warnings, notes, ...extra, backend: engine.backend,
        drawCalls: st.drawCalls, triangles: st.triangles, pipelines: st.pipelines, lateCompiles: st.lateCompiles, gpuErrors: st.gpuErrors,
        msaa: st.msaa, colorFormat: st.colorFormat,
      };
    },
  };
}
