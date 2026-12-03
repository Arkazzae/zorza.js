// Babylon.js as a reference of the quality suite: WebGPUEngine and the glTF
// loader, with the scene settings of bench/adapters/babylon-common.ts
// (right-handed, black, KHR PBR Neutral in the material, no environment).
//
// Beyond those the adapter changes only what the common conditions need, each
// recorded in `notes`: the loader must not start an animation on its own
// clock, lights and cameras stored in the file are taken out, loaded materials
// get the light falloff and the Lambert diffuse term the bench gives its own
// and lose the loader's specular anti-aliasing, every texture gets the
// anisotropy the other engines use, and no mesh is culled.

import type { QualityAdapter, QualityInfo } from '../adapter.ts';
import type { SceneSpec } from '../fit.ts';
import { addBabylonHemisphere, addBabylonSky } from '../../shared/adapt-lighting.ts';
import { babylonFog, describeFog } from '../fog.ts';

/** Frames per second the glTF loader converts key times with (its `targetFps` default). */
const LOADER_FPS = 60;
/** Ticks of Babylon.js's deferred callbacks load() waits for the transmission helper to sort the meshes. */
const MAX_DEFERRED_TICKS = 10;

/**
 * `registeredGLTFExtensions` is the glTF loader's registry (a Map keyed by extension name), from
 * the loaders package the entry imports: what this loader can handle, for the suite's tile rule
 * (verdict.ts judge).
 */
export function createBabylonAdapter(B: any, registeredGLTFExtensions?: ReadonlyMap<string, unknown>): QualityAdapter {
  let engine: any;
  let scene: any;
  let groups: any[] = [];
  let width = 0, height = 0;
  const warnings: string[] = [];
  const notes: string[] = [];
  const extra: Record<string, unknown> = {};

  const meshName = (m: any): string => `${m.name}#${m.uniqueId}`;
  /**
   * The meshes with a material that the loader's transmission helper has not sorted yet. It sorts
   * each mesh into an opaque list (drawn into the texture the transmissive materials refract) or a
   * transparent one in a callback it defers with Tools.SetImmediate (`_addMesh`), and its first look
   * at a material there makes a material loading adapter, whose constructor turns specular
   * anti-aliasing on. Empty when the file has no helper (no transmission).
   */
  const unsorted = (): any[] => {
    const helper = scene?._transmissionHelper;
    if (!helper) return [];
    const sorted = new Set([...(helper._opaqueMeshesCache ?? []), ...(helper._transparentMeshesCache ?? [])]);
    return scene.meshes.filter((m: any) => m.material && !sorted.has(m));
  };
  /** The materials of these meshes the helper has made no loading adapter for yet: those its sorting would turn specular anti-aliasing on for. */
  const withoutAdapter = (meshes: any[]): string[] => {
    const cache = scene._transmissionHelper?._adapterCache;
    const materials = new Set(meshes.flatMap((m: any) => (m.material.subMaterials ?? [m.material]).filter(Boolean)));
    return [...materials].filter((m: any) => !cache?.has(m)).map((m: any) => m.name);
  };
  /**
   * Resolves after every callback Babylon.js deferred with Tools.SetImmediate before this call has
   * run: they wait in one queue and run in order, so a callback queued now runs after them.
   */
  const deferredTick = (): Promise<void> => new Promise((ok) => B.Tools.SetImmediate(ok));

  /**
   * Read only, for the report: how the loader's transmission helper sorted the meshes, the meshes in
   * neither list, and each refracting material's transmission weight. Logged to test a suspected
   * cause of CompareIor's changing picture, which it ruled out (bench/README.md, Pictures that
   * change between runs): the lists were the same under both pictures.
   */
  const transmission = (): Record<string, unknown> => {
    const helper = scene?._transmissionHelper;
    if (!helper) return {};
    const opaque: any[] = helper._opaqueMeshesCache ?? [], transparent: any[] = helper._transparentMeshesCache ?? [];
    return {
      transmissionHelper: {
        opaque: opaque.map(meshName), transparent: transparent.map(meshName), neither: unsorted().map(meshName),
        weights: Object.fromEntries(scene.materials.filter((m: any) => m.subSurface?.isRefractionEnabled).map((m: any) => [m.name, m.subSurface.refractionIntensity])),
      },
    };
  };
  /** The materials with specular anti-aliasing on, which load() switches off on every one. */
  const antiAliased = (): string[] => (scene?.materials ?? []).filter((m: any) => m.enableSpecularAntiAliasing === true).map((m: any) => m.name);

  return {
    id: 'babylon-webgpu', version: B.Engine.Version ?? B.AbstractEngine?.Version ?? '?',
    async init(canvas: HTMLCanvasElement, w: number, h: number) {
      width = w; height = h;
      engine = new B.WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: false, powerPreference: 'high-performance', stencil: false });
      await engine.initAsync();
      engine.setSize(width, height);
      engine.disablePerformanceMonitorInBackground = true;
      engine.enableOfflineSupport = false;
      notes.push('WebGPUEngine: tone mapping (KHR PBR Neutral) and sRGB conversion inline in the material shader, no HDR target; MSAA 4× on the canvas');
    },
    async load(url: string, spec: SceneSpec) {
      // The loader's DOM loading screen would cover the canvas in the screenshot.
      B.SceneLoader.ShowLoadingScreen = false;
      scene = new B.Scene(engine);
      scene.useRightHandedSystem = true;
      scene.clearColor = new B.Color4(0, 0, 0, 1);
      scene.ambientColor = new B.Color3(0, 0, 0);
      scene.skipPointerMovePicking = true;
      scene.autoClear = true;
      const ip = scene.imageProcessingConfiguration;
      ip.toneMappingEnabled = true;
      ip.toneMappingType = B.ImageProcessingConfiguration.TONEMAPPING_KHR_PBR_NEUTRAL;
      ip.exposure = 1; ip.contrast = 1;

      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      if (registeredGLTFExtensions) extra.extensions = [...registeredGLTFExtensions.keys()].sort();
      // animationStartMode 0 (NONE): by default the loader plays the first animation in real time.
      await B.AppendSceneAsync(bytes, scene, { pluginExtension: '.glb', pluginOptions: { gltf: { animationStartMode: 0 } } });
      // The material settings below must come after the transmission helper's deferred sorting
      // (unsorted, above), or a callback that runs later turns specular anti-aliasing on again for
      // the materials it looks at then (bench/README.md, Pictures that change between runs). Its
      // callbacks were queued while the file loaded, so one tick runs them all; should one not,
      // more are waited for, a few at most, and a helper that never sorts its meshes stops the load.
      // Recorded: what was still to sort when the loader resolved, and the materials whose
      // anti-aliasing that sorting turned on (without this wait, on in the picture).
      if (scene._transmissionHelper) {
        const left = unsorted();
        const record = { unsortedWhenLoaded: left.map(meshName), turnedAntiAliasingOn: withoutAdapter(left), ticks: 0 };
        do {
          if (record.ticks === MAX_DEFERRED_TICKS) throw new Error(`Babylon.js's transmission helper has not sorted mesh(es) ${unsorted().map(meshName).join(', ')} after ${record.ticks} deferred ticks`);
          await deferredTick();
          record.ticks++;
        } while (unsorted().length);
        extra.deferredSorting = record;
      }
      const dropped = scene.lights.length + scene.cameras.length;
      for (const l of [...scene.lights]) l.dispose();
      for (const c of [...scene.cameras]) c.dispose();
      if (dropped) notes.push(`${dropped} light(s) or camera(s) stored in the file left out`);

      // Copies (fit.ts copyOffsets): the loader's root cloned with its hierarchy (meshes cloned, not instanced, sharing
      // geometry and materials) and moved by its offset; the root carries no transform in a right-handed scene. When the
      // case scales them (SceneSpec.copyScales), the root's scaling is multiplied by the copy's per axis: the node scale,
      // so a mirror's winding follows each mesh's world determinant and its children take the non-uniform scaling state
      // (TransformNode.computeWorldMatrix), whose normals go through the inverse transpose. Every clone is made before
      // any moves.
      if (spec.copies) {
        const root = scene.meshes.find((m: any) => m.name === '__root__' && !m.parent);
        if (!root) throw new Error('babylon: no __root__ node to copy');
        const p0 = root.position.clone(), s0 = root.scaling.clone();
        const roots = spec.copies.map((_, k) => (k === 0 ? root : root.instantiateHierarchy(null, { doNotInstantiate: true })));
        spec.copies.forEach((t, k) => {
          const copy = roots[k], s = spec.copyScales?.[k] ?? [1, 1, 1];
          copy.setEnabled(true);
          copy.position = p0.add(new B.Vector3(t[0], t[1], t[2]));
          copy.scaling = s0.multiply(new B.Vector3(s[0], s[1], s[2]));
        });
        notes.push(spec.copyScales
          ? `${spec.copies.length} copies scaled per axis (instantiateHierarchy with doNotInstantiate: clones sharing geometry and materials; the root's scaling, mirrors by negative components)`
          : `${spec.copies.length} copies at depth (instantiateHierarchy with doNotInstantiate: clones sharing geometry and materials)`);
      }
      if (spec.fog) {
        // Babylon's PBR shader raises the fog visibility to the power 2.2 and decodes the colour with it (fog.ts
        // babylonFog); the density and colour given here undo both. Its distance, the length of the view-space
        // position, stays: it is not the view depth three.js uses (bench/README.md, Fog).
        const f = babylonFog(spec.fog, engine.useExactSrgbConversions === true);
        scene.fogEnabled = true;
        scene.fogMode = B.Scene.FOGMODE_EXP2;
        scene.fogDensity = f.density;
        scene.fogColor = new B.Color3(f.color[0], f.color[1], f.color[2]);
        const exempt = new Set(spec.fog.exempt ?? []), off = new Set<string>();
        for (const m of scene.materials) if (exempt.has(m.name)) { m.fogEnabled = false; off.add(m.name); }
        for (const name of exempt) if (!off.has(name)) throw new Error(`babylon: no material '${name}' to draw without fog`);
        notes.push(`${describeFog(spec.fog)}: Scene.fogMode FOGMODE_EXP2, fogDensity ${f.density.toPrecision(6)} (ρ / √2.2) and fogColor (${f.color.map((c) => c.toFixed(4)).join(', ')}) (c^(1/2.2)), which undo the PBR shader's power 2.2 on the visibility and the colour; distance = length of the view-space position${exempt.size ? '; material.fogEnabled = false on the exempt' : ''}`);
      }

      if (spec.ambient) {
        addBabylonHemisphere(B, scene, spec.ambient);
        notes.push('Babylon.js uses the shared sky/ground hemisphere');
      }
      if (spec.ibl) {
        await addBabylonSky(B, scene, spec.ibl);
        notes.push(`Babylon.js filters the shared RGBE panorama at intensity ${spec.ibl.intensity}, yaw ${spec.ibl.rotation} radians`);
      }
      for (const l of spec.lights) {
        const light = new B.PointLight('light', new B.Vector3(l.position[0], l.position[1], l.position[2]), scene);
        light.diffuse = new B.Color3(l.color[0], l.color[1], l.color[2]);
        light.specular = new B.Color3(l.color[0], l.color[1], l.color[2]);
        light.intensity = l.intensity;
        light.range = l.range;
        light.radius = 0;
      }
      let pbr = 0;
      for (const m of scene.materials) {
        if (m.useGLTFLightFalloff === undefined) continue;
        m.useGLTFLightFalloff = true;
        m.usePhysicalLightFalloff = false;
        if (m.brdf) m.brdf.baseDiffuseModel = B.Constants.MATERIAL_DIFFUSE_MODEL_LAMBERT;
        m.maxSimultaneousLights = Math.max(4, spec.lights.length);
        // The loader turns this on for every material. It widens highlights where the normal-mapped
        // normal varies within a pixel; three.js and Zorza widen by the geometry normal only. With
        // it on the two references differed on the calibration models by up to mean 6.84, local
        // 32.61; with it off by up to 6.17 and 18.46 (bench/README.md). On a file with transmission the loader's
        // helper turns it on from a deferred callback, which has run by now (above); render() stops if it is on again.
        m.enableSpecularAntiAliasing = false;
        pbr++;
      }
      for (const t of scene.textures) t.anisotropicFilteringLevel = 8;
      for (const mesh of scene.meshes) { mesh.alwaysSelectAsActiveMesh = true; mesh.isPickable = false; }
      notes.push(`${pbr} PBR material(s): glTF light falloff, Lambert diffuse (the default is EON), specular anti-aliasing off (the loader turns it on${extra.deferredSorting ? ', and so does its transmission helper, whose deferred sorting is waited for' : ''}); anisotropy 8 on ${scene.textures.length} texture(s) (the default is 4); no mesh culled`);

      const c = spec.camera;
      const camera = new B.TargetCamera('camera', new B.Vector3(c.eye[0], c.eye[1], c.eye[2]), scene);
      camera.fov = c.fovY; camera.minZ = c.near; camera.maxZ = c.far;
      camera.fovMode = B.Camera.FOVMODE_VERTICAL_FIXED;
      camera.setTarget(new B.Vector3(c.target[0], c.target[1], c.target[2]));
      scene.activeCamera = camera;

      if (spec.animation) {
        groups = [];
        for (const i of spec.animation.indices) {
          const g = scene.animationGroups[i];
          if (!g) { warnings.push(`the loader gave no animation group for animation ${i}`); continue; }
          // Started and paused: a paused group holds whatever frame goToFrame gives it.
          g.start(true);
          g.pause();
          groups.push(g);
        }
        extra.animation = { groups: groups.map((g) => g.name) };
      }
      // Every effect compiled and every texture uploaded before the first frame.
      await scene.whenReadyAsync();
    },
    render(time: number) {
      for (const g of groups) g.goToFrame(time * LOADER_FPS);
      engine.beginFrame();
      scene.render();
      engine.endFrame();
      // A frame drawn with Babylon's specular anti-aliasing on is not drawn under the suite's conditions: the launch
      // fails rather than give a picture, so a Babylon.js version that turns it on again some other way is seen.
      const on = antiAliased();
      if (on.length) throw new Error(`specular anti-aliasing is on again for material(s) ${on.join(', ')} after load() switched it off (bench/README.md, Pictures that change between runs)`);
    },
    flush() { return engine._device.queue.onSubmittedWorkDone(); },
    info(): QualityInfo {
      // specularAntiAliasingOn: read when the picture has been taken; render() fails while it names a material.
      return { warnings, notes, ...extra, ...transmission(), specularAntiAliasingOn: antiAliased(), triangles: scene ? scene.getActiveIndices() / 3 : undefined, activeMeshes: scene?.getActiveMeshes?.().length, msaa: 4 };
    },
  };
}
