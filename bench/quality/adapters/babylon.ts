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

/** Frames per second the glTF loader converts key times with (its `targetFps` default). */
const LOADER_FPS = 60;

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

  /**
   * Read only, for the report: how the loader's transmission helper sorted the meshes (its opaque
   * list is drawn into the texture the transmissive materials refract), the meshes in neither list,
   * and each refracting material's transmission weight. Logged to test a suspected cause of
   * CompareIor's changing picture, which it ruled out (bench/README.md, Pictures that change
   * between runs): the lists were the same under both pictures.
   */
  const transmission = (): Record<string, unknown> => {
    const helper = scene?._transmissionHelper;
    if (!helper) return {};
    const name = (m: any): string => `${m.name}#${m.uniqueId}`;
    const opaque: any[] = helper._opaqueMeshesCache ?? [], transparent: any[] = helper._transparentMeshesCache ?? [];
    const sorted = new Set([...opaque, ...transparent]);
    return {
      transmissionHelper: {
        opaque: opaque.map(name), transparent: transparent.map(name),
        neither: scene.meshes.filter((m: any) => !sorted.has(m) && m.material).map(name),
        weights: Object.fromEntries(scene.materials.filter((m: any) => m.subSurface?.isRefractionEnabled).map((m: any) => [m.name, m.subSurface.refractionIntensity])),
      },
    };
  };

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
      const dropped = scene.lights.length + scene.cameras.length;
      for (const l of [...scene.lights]) l.dispose();
      for (const c of [...scene.cameras]) c.dispose();
      if (dropped) notes.push(`${dropped} light(s) or camera(s) stored in the file left out`);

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
        // helper can turn it on again later, from a deferred callback; info() names the materials it did that to.
        m.enableSpecularAntiAliasing = false;
        pbr++;
      }
      for (const t of scene.textures) t.anisotropicFilteringLevel = 8;
      for (const mesh of scene.meshes) { mesh.alwaysSelectAsActiveMesh = true; mesh.isPickable = false; }
      notes.push(`${pbr} PBR material(s): glTF light falloff, Lambert diffuse (the default is EON), specular anti-aliasing off (the loader turns it on); anisotropy 8 on ${scene.textures.length} texture(s) (the default is 4); no mesh culled`);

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
    },
    flush() { return engine._device.queue.onSubmittedWorkDone(); },
    info(): QualityInfo {
      // Read when the picture has been taken: load() switches specular anti-aliasing off on every material, and
      // a material named here had it on again when it was drawn (bench/README.md, Pictures that change between runs).
      const antiAliased = (scene?.materials ?? []).filter((m: any) => m.enableSpecularAntiAliasing === true).map((m: any) => m.name);
      return { warnings, notes, ...extra, ...transmission(), specularAntiAliasingOn: antiAliased, triangles: scene ? scene.getActiveIndices() / 3 : undefined, activeMeshes: scene?.getActiveMeshes?.().length, msaa: 4 };
    },
  };
}
