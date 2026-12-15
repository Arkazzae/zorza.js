// Babylon.js adapter, shared by the WebGPUEngine (babylon-webgpu.ts) and the
// WebGL2 Engine (babylon-webgl.ts) entries. Used the way Babylon's
// "Optimizing your scene" documentation recommends:
//   scene      right-handed (same coordinates as every other engine), no
//              pointer-move picking, blockMaterialDirtyMechanism after setup;
//   statics    merged per 16 m chunk × material, freezeWorldMatrix,
//              doNotSyncBoundingInfo, frozen materials, not pickable; Babylon
//              frustum-culls each mesh (default);
//   instances  thin instances per mesh (matrix buffer dynamic, colour buffer
//              static), thinInstanceBufferUpdated('matrix') each frame,
//              alwaysSelectAsActiveMesh (each spans the scene);
//   skinned    one mesh clone (shared geometry) + Skeleton per character,
//              bones driven with bone.setRotationQuaternion (local space);
//              Babylon composes the hierarchy and uploads the bone texture;
//   lights     PointLight; materials use useGLTFLightFalloff (the same falloff
//              as zorza) and Lambert diffuse; many lights go through
//              ClusteredLightContainer (Babylon's clustered path);
//   particles  one GPUParticleSystem per fountain (ComputeShaderParticleSystem
//              on WebGPU, transform feedback on WebGL2) with emitRateControl,
//              a cone emitter, size and colour gradients, additive blending;
//              its clock stepped 1/60 s per rendered frame.
// PBRMaterial, tone mapping KHR PBR Neutral in the material (image processing
// not as a post-process), MSAA 4× (antialias: true), anisotropy 8, no
// environment texture, no shadows.

import type * as Babylon from '@babylonjs/core';
import { bindMaterialSwaps } from '../shared/material-swaps.ts';
import { createMatrixLabels } from '../shared/anchor-labels.ts';
import { addBabylonHemisphere, addBabylonSky } from '../shared/adapt-lighting.ts';
import { babylonFog, describeFog } from '../quality/fog.ts';
import type { ShadowLighting } from '../shared/shadow-lighting.ts';
import type { Adapter, AdapterInfo, AdapterOptions, LoadTimings } from '../harness/adapter.ts';
import type { CameraPose, FrameArrays, MaterialData, MeshData, Scene } from '../shared/types.ts';
import { mergeStatics } from '../shared/merge.ts';
import { trsToMat4 } from '../shared/math.ts';
import { bindChurn, CHURN_COUNT, packedChurn } from '../shared/churn.ts';
import { fetchGlb, type LoadedScene } from '../shared/load-scene.ts';
import { HAZE_AMPLITUDE, HAZE_FREQUENCY, POST_APERTURE, POST_BLOOM, POST_BLOOM_SCENE_WEIGHT, POST_FOCUS, hazePhase } from '../shared/post-scene.ts';
import { bindBabylonS5 } from './babylon-s5.ts';
import { bindBabylonSway, type BabylonSway } from './babylon-sway.ts';
import { createOpticalPresentation } from '../shared/optical-present.ts';

export function createBabylonAdapter(B: typeof Babylon, backend: 'webgpu' | 'webgl2', loadGltf: ((glb: Uint8Array, scene: Babylon.Scene) => Promise<unknown>) | null): Adapter {
  // Only init and destroy change the engine. All scene and rendering calls run between them.
  let engine: Babylon.Engine | Babylon.WebGPUEngine | null;
  let scene: Babylon.Scene;
  let camera: Babylon.TargetCamera;
  let postPipeline: Babylon.DefaultRenderingPipeline | null;
  // S6 distort=1: the distortion's PostProcess and the phase its onApply sets.
  let hazePost: Babylon.PostProcess | null = null;
  let hazePhaseValue = 0;
  let sharedOptics: { render(): void; destroy(): void } | null = null;
  let drawLabels: (() => void) | undefined;
  let swapMaterials: ((frame: number) => void) | undefined;
  let churn: ReturnType<typeof bindChurn> | undefined;
  let closedParticles: ReturnType<typeof bindBabylonS5> | undefined;
  let sway: BabylonSway | undefined;
  let target: Babylon.Vector3;
  let arrays: FrameArrays;
  let instanced: { mesh: Babylon.Mesh; first: number; count: number; matrices: Float32Array }[] = [];
  let bones: Babylon.Bone[] = [];
  let scratchQ: Babylon.Quaternion;
  let lights: Babylon.PointLight[] = [];
  let lightsMove = false;
  const notes: string[] = [];
  let merge = true;
  // 'fast' | 'standard' | '' — WebGPU snapshot rendering (Babylon's recommended fast path for
  // mostly-static WebGPU scenes): the frame's command list is recorded once and replayed.
  let snapshot = '';
  let snapshotHelper: Babylon.SnapshotRenderingHelper | null = null;
  let streamSnapshot = false;
  let stagedLoads = 0;
  let recordStreamSnapshot = false;
  let width = 0, height = 0;
  let prefetched: Promise<ArrayBuffer> | null = null;
  let materials: Babylon.PBRMaterial[] = [];
  let drawCallsLast = 0, drawCallsTotal = 0;
  let particleSystems: Babylon.GPUParticleSystem[] = [];

  function releasePost(): void {
    sharedOptics?.destroy();
    sharedOptics = null;
    hazePost?.dispose(camera);
    hazePost = null;
    if (postPipeline) {
      postPipeline.dispose();
      postPipeline = null;
      scene.imageProcessingConfiguration.exposure = 1;
    }
  }

  function pbr(desc: MaterialData, map: Babylon.RawTexture | null): Babylon.PBRMaterial {
    const { name, color, roughness, metallic, alpha } = desc;
    const m = new B.PBRMaterial(name, scene);
    m.albedoColor = new B.Color3(color[0], color[1], color[2]);
    m.metallic = metallic;
    m.roughness = roughness;
    if (map) m.albedoTexture = map;
    if (alpha?.mode === 'blend') {
      m.transparencyMode = B.PBRMaterial.PBRMATERIAL_ALPHABLEND;
      m.alpha = alpha.opacity;
    } else if (alpha?.mode === 'mask') {
      m.transparencyMode = B.PBRMaterial.PBRMATERIAL_ALPHATEST;
      m.alphaCutOff = alpha.cutoff;
      if (map) map.hasAlpha = true;
    }
    m.useGLTFLightFalloff = true;
    m.usePhysicalLightFalloff = false;
    m.brdf.baseDiffuseModel = B.Constants.MATERIAL_DIFFUSE_MODEL_LAMBERT;
    m.maxSimultaneousLights = 8;
    // Counter-clockwise front faces (the content's winding; Babylon's default is clockwise even
    // with useRightHandedSystem — its glTF loader sets the same thing on every material).
    m.sideOrientation = B.Material.CounterClockWiseSideOrientation;
    if (desc.emissive) m.emissiveColor.set(...desc.emissive);
    return m;
  }

  function meshOf(name: string, positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint16Array | Uint32Array, extra?: (vd: Babylon.VertexData) => void): Babylon.Mesh {
    const mesh = new B.Mesh(name, scene);
    const vd = new B.VertexData();
    vd.positions = positions; vd.normals = normals; vd.uvs = uvs; vd.indices = indices;
    if (extra) extra(vd);
    vd.applyToMesh(mesh, false);
    mesh.isPickable = false;
    return mesh;
  }
  const fromData = (name: string, m: MeshData, extra?: (vd: Babylon.VertexData) => void): Babylon.Mesh => meshOf(name, m.positions, m.normals, m.uvs, m.indices, extra);

  function makeScene(): Babylon.Scene {
    const next = new B.Scene(engine!);
    next.useRightHandedSystem = true;
    next.clearColor = new B.Color4(0, 0, 0, 1);
    next.ambientColor = new B.Color3(0, 0, 0);
    // Not scene.performancePriority = Intermediate: besides skipping pointer-move picking it makes
    // every mesh created afterwards alwaysSelectAsActiveMesh, which turns frustum culling off.
    next.skipPointerMovePicking = true;
    next.autoClear = true;
    const ip = next.imageProcessingConfiguration;
    ip.toneMappingEnabled = true;
    ip.toneMappingType = B.ImageProcessingConfiguration.TONEMAPPING_KHR_PBR_NEUTRAL;
    ip.exposure = 1; ip.contrast = 1;
    return next;
  }

  function makeCamera(next: Babylon.Scene, fovY: number, near: number, far: number): Babylon.TargetCamera {
    const nextCamera = new B.TargetCamera('camera', new B.Vector3(0, 1, 5), next);
    nextCamera.fov = fovY; nextCamera.minZ = near; nextCamera.maxZ = far;
    nextCamera.fovMode = B.Camera.FOVMODE_VERTICAL_FIXED;
    next.activeCamera = nextCamera;
    return nextCamera;
  }
  function setupCamera(fovY: number, near: number, far: number): void {
    camera = makeCamera(scene, fovY, near, far);
    target = new B.Vector3(0, 0, 0);
  }

  function addShadowLights(spec: ShadowLighting, casters: readonly Babylon.Mesh[]): void {
    const { sun, spots, enabled, cascades, distance, resolution, split } = spec;
    const color = (light: Babylon.Light, rgb: readonly [number, number, number], intensity: number): void => {
      light.diffuse = new B.Color3(...rgb);
      light.specular = new B.Color3(...rgb);
      light.intensity = intensity;
      light.shadowEnabled = enabled;
    };
    const configure = (generator: Babylon.ShadowGenerator): void => {
      generator.usePercentageCloserFiltering = true;
      generator.filteringQuality = B.ShadowGenerator.QUALITY_HIGH;
      generator.bias = 0.00004;
      generator.normalBias = 0.04;
      for (const mesh of casters) generator.addShadowCaster(mesh, false);
    };
    scene.shadowsEnabled = enabled;
    const directional = new B.DirectionalLight('sun', new B.Vector3(...sun.direction), scene);
    color(directional, sun.color, sun.intensity);
    if (enabled) {
      const generator = new B.CascadedShadowGenerator(resolution, directional, true, camera);
      generator.numCascades = cascades;
      generator.shadowMaxZ = distance;
      generator.lambda = split;
      generator.cascadeBlendPercentage = 0;
      generator.stabilizeCascades = true;
      configure(generator);
      // Match the directional bias in shadow texels at the current cascade.
      generator.getShadowMap()?.onBeforeRenderObservable.add((cascade: number) => {
        const min = generator.getCascadeMinExtents(cascade);
        const max = generator.getCascadeMaxExtents(cascade);
        if (min && max) {
          const worldTexel = Math.max(max.x - min.x, max.y - min.y) / resolution;
          generator.normalBias = 1.5 * worldTexel;
        }
      });
    }
    for (const spot of spots) {
      const light = new B.SpotLight('spot', new B.Vector3(...spot.position), new B.Vector3(...spot.direction), 2 * spot.outer, 1, scene);
      light.innerAngle = 2 * spot.inner;
      light.range = spot.range;
      light.falloffType = B.Light.FALLOFF_GLTF;
      light.shadowMinZ = 0.1;
      light.shadowMaxZ = spot.range;
      color(light, spot.color, spot.intensity);
      if (enabled) configure(new B.ShadowGenerator(resolution, light));
    }
  }

  function prepareSnapshot(): void {
    if (snapshot === 'fast') {
      // FAST replays the draws recorded at its first camera pose. Include geometry
      // outside that pose so the later camera poses can still reveal it.
      for (const mesh of scene.meshes) mesh.alwaysSelectAsActiveMesh = true;
      snapshotHelper = new B.SnapshotRenderingHelper(scene);
    } else {
      engine!.snapshotRenderingMode = B.Constants.SNAPSHOTRENDERING_STANDARD;
    }
  }

  function enableSnapshot(): void {
    if (snapshotHelper) snapshotHelper.enableSnapshotRendering();
    else engine!.snapshotRendering = true;
  }

  function clearStreamSnapshot(): void {
    // Cancel callbacks from the previous scene before its recorder can touch the shared engine.
    snapshotHelper?.dispose();
    snapshotHelper = null;
    engine!.snapshotRendering = false;
    recordStreamSnapshot = false;
  }

  const adapter: Adapter & { debug: unknown } = {
    get debug() { return { engine, scene, B }; },
    id: `babylon-${backend === 'webgpu' ? 'webgpu' : 'webgl'}`, version: B.Engine.Version ?? B.AbstractEngine?.Version ?? '?', backend,
    async init(canvas: HTMLCanvasElement, o: AdapterOptions) {
      width = o.width; height = o.height;
      merge = o.params.get('merge') !== '0';
      snapshot = o.params.get('snapshot') ?? '';
      streamSnapshot = backend === 'webgpu' && snapshot !== '' && o.params.get('scene') === 'stream';
      if (streamSnapshot) notes.push('WebGPU snapshot recording restarts after each streamed scene is active');
      if (o.params.has('ktx2')) {
        const decoder = (file: string): string => new URL(`/bench/decoders/babylon/${file}`, location.href).href;
        Object.assign(B.KhronosTextureContainer2.URLConfig, {
          jsDecoderModule: decoder('babylon.ktx2Decoder.js'),
          wasmUASTCToASTC: decoder('uastc_astc.wasm'),
          wasmUASTCToBC7: decoder('uastc_bc7.wasm'),
          wasmUASTCToRGBA_UNORM: decoder('uastc_rgba8_unorm_v2.wasm'),
          wasmUASTCToRGBA_SRGB: decoder('uastc_rgba8_srgb_v2.wasm'),
          wasmUASTCToR8_UNORM: decoder('uastc_r8_unorm.wasm'),
          wasmUASTCToRG8_UNORM: decoder('uastc_rg8_unorm.wasm'),
          jsMSCTranscoder: decoder('msc_basis_transcoder.js'),
          wasmMSCTranscoder: decoder('msc_basis_transcoder.wasm'),
          wasmZSTDDecoder: decoder('zstddec.wasm'),
        });
      }
      if (backend === 'webgpu') {
        engine = new B.WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: false, powerPreference: 'high-performance', stencil: false });
        await engine.initAsync();
      } else {
        engine = new B.Engine(canvas, true, { adaptToDeviceRatio: false, powerPreference: 'high-performance', stencil: false }, false);
      }
      engine.setSize(width, height);
      engine.disablePerformanceMonitorInBackground = true;
      engine.enableOfflineSupport = false;
      notes.push(backend === 'webgpu' ? 'WebGPUEngine with WGSL core shaders' : 'WebGL2 Engine');
      notes.push('PBRMaterial: Lambert diffuse (default would be EON), glTF light falloff');
    },
    async build(s: Scene, a: FrameArrays) {
      releasePost();
      arrays = a;
      scene = makeScene();
      if (s.fog) {
        const fog = babylonFog(s.fog, engine!.useExactSrgbConversions === true);
        scene.fogMode = B.Scene.FOGMODE_EXP2;
        scene.fogDensity = fog.density;
        scene.fogColor = new B.Color3(...fog.color);
        notes.push(describeFog(s.fog));
      }
      if (s.ibl) {
        await addBabylonSky(B, scene, s.ibl);
        notes.push('IBL: shared HDR panorama baked once during setup');
      }
      if (s.ambient) addBabylonHemisphere(B, scene, s.ambient);
      const textures = s.textures.map(t => {
        const tex = new B.RawTexture(t.pixels, t.width, t.height, B.Constants.TEXTUREFORMAT_RGBA, scene, true, false,
          B.Constants.TEXTURE_TRILINEAR_SAMPLINGMODE, B.Constants.TEXTURETYPE_UNSIGNED_BYTE, undefined, t.srgb);
        tex.wrapU = tex.wrapV = B.Constants.TEXTURE_WRAP_ADDRESSMODE;
        tex.anisotropicFilteringLevel = 8;
        return tex;
      });
      materials = s.materials.map(m => pbr(m, m.map !== undefined ? textures[m.map] : null));
      // Statics.
      const casters: Babylon.Mesh[] = [];
      const registerShadowMesh = (mesh: Babylon.Mesh, material: number): void => {
        if (s.shadowLighting?.enabled) {
          mesh.receiveShadows = true;
          if (material !== s.shadowLighting.groundMaterial) casters.push(mesh);
        }
      };
      if (merge) {
        let k = 0;
        for (const g of mergeStatics(s)) {
          const mesh = meshOf(`chunk${k++}`, g.positions, g.normals, g.uvs, g.indices);
          mesh.material = materials[g.material];
          registerShadowMesh(mesh, g.material);
          mesh.freezeWorldMatrix();
          mesh.doNotSyncBoundingInfo = true;
        }
        notes.push('statics merged per 16 m chunk × material (same grouping as zorza), frozen world matrices, per-mesh frustum culling');
      } else {
        const sources = new Map<number, Babylon.Mesh>();
        for (let i = 0; i < s.statics.count; i++) {
          const mi = s.statics.mesh[i];
          let mesh: Babylon.Mesh;
          if (!sources.has(mi)) { mesh = fromData(`static${i}`, s.meshes[mi]); sources.set(mi, mesh); } else mesh = sources.get(mi)!.clone(`static${i}`);
          mesh.material = materials[s.statics.material[i]];
          registerShadowMesh(mesh, s.statics.material[i]);
          const t = s.statics.trs, o = i * 8;
          mesh.position.set(t[o], t[o + 1], t[o + 2]); mesh.scaling.setAll(t[o + 3]);
          mesh.rotationQuaternion = new B.Quaternion(t[o + 4], t[o + 5], t[o + 6], t[o + 7]);
          mesh.freezeWorldMatrix();
          mesh.doNotSyncBoundingInfo = true;
        }
        notes.push('merge=0: one Mesh per static, frozen world matrices');
      }
      // Instances: thin instances per mesh.
      instanced = [];
      if (s.churn) {
        const mesh = fromData('churn', s.meshes[s.churn.mesh]);
        mesh.material = materials[s.churn.material];
        const matrices = new Float32Array(CHURN_COUNT * 16);
        mesh.thinInstanceSetBuffer('matrix', matrices, 16, false);
        mesh.thinInstanceEnablePicking = false;
        mesh.alwaysSelectAsActiveMesh = true;
        mesh.doNotSyncBoundingInfo = true;
        churn = bindChurn(s.churn, packedChurn(matrices, () => mesh.thinInstanceCount, count => { mesh.thinInstanceCount = count; },
          (first, count) => mesh.thinInstancePartialBufferUpdate('matrix', count, first)));
        notes.push('churn: handle-indexed live rows, compacted thin instance draw count and updated matrix range');
      }
      if (s.instances) {
        const inst = s.instances;
        let i = 0;
        while (i < inst.count) {
          const m = inst.mesh[i];
          let n = 0;
          while (i + n < inst.count && inst.mesh[i + n] === m) n++;
          const mesh = fromData(`inst${m}`, s.meshes[m]);
          mesh.material = materials[inst.materialOfMesh[m]];
          const matrices = new Float32Array(n * 16);
          for (let k = 0; k < n; k++) matrices[k * 16] = matrices[k * 16 + 5] = matrices[k * 16 + 10] = matrices[k * 16 + 15] = 1;
          mesh.thinInstanceSetBuffer('matrix', matrices, 16, false);
          mesh.thinInstanceSetBuffer('color', inst.tint.slice(i * 4, (i + n) * 4), 4, true);
          mesh.thinInstanceEnablePicking = false;
          mesh.alwaysSelectAsActiveMesh = true;
          mesh.doNotSyncBoundingInfo = true;
          instanced.push({ mesh, first: i, count: n, matrices });
          i += n;
        }
        notes.push('thin instances per mesh (4 draws), whole matrix buffer re-uploaded every frame, no per-instance culling (alwaysSelectAsActiveMesh: each spans the scene)');
      }
      // Skinned characters.
      bones = [];
      if (s.skinned) {
        const sk = s.skinned;
        const m = s.meshes[sk.mesh];
        const base = fromData('body', m, vd => {
          vd.matricesIndices = Float32Array.from(m.joints!);
          vd.matricesWeights = m.weights!;
        });
        base.material = materials[sk.material];
        base.numBoneInfluencers = 4;
        scratchQ = new B.Quaternion();
        for (let c = 0; c < sk.count; c++) {
          const mesh = c === 0 ? base : base.clone(`body${c}`);
          const skeleton = new B.Skeleton(`skel${c}`, `skel${c}`, scene);
          const list: Babylon.Bone[] = [];
          for (let j = 0; j < sk.jointCount; j++) {
            const r = sk.restTranslation;
            const bone = new B.Bone(`b${j}`, skeleton, sk.parents[j] >= 0 ? list[sk.parents[j]] : null, B.Matrix.Translation(r[j * 3], r[j * 3 + 1], r[j * 3 + 2]));
            list.push(bone);
          }
          mesh.skeleton = skeleton;
          const p = sk.placement;
          mesh.position.set(p[c * 4], p[c * 4 + 1], p[c * 4 + 2]);
          mesh.rotationQuaternion = B.Quaternion.RotationAxis(B.Vector3.Up(), p[c * 4 + 3]);
          bones.push(...list);
        }
        notes.push('one mesh clone + Skeleton per character (200 draws), bone matrices in a texture (Babylon default), hierarchy composed by Babylon');
      }
      // Lights.
      lights = [];
      lightsMove = s.lightsMove;
      for (let i = 0; i < s.lights.length; i++) {
        const l = s.lights[i];
        const pl = new B.PointLight(`light${i}`, new B.Vector3(s.lightPositions[i * 3], s.lightPositions[i * 3 + 1], s.lightPositions[i * 3 + 2]), scene);
        pl.diffuse = new B.Color3(l.color[0], l.color[1], l.color[2]);
        pl.specular = new B.Color3(l.color[0], l.color[1], l.color[2]);
        pl.intensity = l.intensity;
        pl.range = l.range;
        pl.radius = 0;
        lights.push(pl);
      }
      if (s.lights.length > 8) {
        const container = new B.ClusteredLightContainer('clustered', lights, scene);
        if (!container.isSupported) throw new Error('babylon: ClusteredLightContainer not supported on this engine');
        notes.push(`ClusteredLightContainer (Babylon's clustered lighting: ${container.horizontalTiles}×${container.verticalTiles} tiles × ${container.depthSlices} depth slices, light batches of 32 on WebGPU)`);
      }
      // Particles: one GPUParticleSystem per fountain, created and started before whenReadyAsync so its
      // effects compile with the scene; every system starts empty, like the other engines'.
      particleSystems = [];
      if (s.particles) {
        const ps = s.particles;
        if (!B.GPUParticleSystem.IsSupported) throw new Error('babylon: GPUParticleSystem is not supported on this engine');
        // Babylon steps particles by updateSpeed × the scene's animation ratio, which follows real frame time. With
        // useConstantAnimationDeltaTime the ratio is 16 ms × 60 / 1000 = 0.96 every frame, so this updateSpeed makes
        // one rendered frame exactly 1/60 s of particle time (the harness's 60 frames per simulated second, capped or not).
        scene.useConstantAnimationDeltaTime = true;
        const updateSpeed = (1 / 60) / (16 * 60 / 1000);
        const t = ps.sprite;
        const dot = new B.RawTexture(t.pixels, t.width, t.height, B.Constants.TEXTUREFORMAT_RGBA, scene, true, false,
          B.Constants.TEXTURE_TRILINEAR_SAMPLINGMODE, B.Constants.TEXTURETYPE_UNSIGNED_BYTE, undefined, t.srgb);
        dot.wrapU = dot.wrapV = B.Constants.TEXTURE_CLAMP_ADDRESSMODE;
        // Babylon's particle shader treats colour × texture as gamma-encoded (toLinearSpace, pow 2.2, before its
        // image processing), so the linear colours go in as pow(c, 1/2.2); the gradient's stops are dense enough
        // that its interpolation between them (in gamma space) stays linear in linear space. Alpha is not converted.
        const stops = 16;
        for (let i = 0; i < ps.count; i++) {
          const sys = new B.GPUParticleSystem(`fountain${i}`, { capacity: ps.capacity, emitRateControl: true }, scene);
          sys.emitter = new B.Vector3(ps.positions[i * 3], ps.positions[i * 3 + 1], ps.positions[i * 3 + 2]);
          // Cone of directions around +Y with the description's half-angle (angle is the full apex angle). The
          // direction is normalize(start point on the cone), so the radius must be > 0; spawn point only keeps
          // the start at the apex (1e-4 of the cone's height), radiusRange 1 fills the cone.
          const cone = sys.createConeEmitter(1, 2 * ps.spread);
          cone.emitFromSpawnPointOnly = true;
          cone.radiusRange = 1;
          cone.directionRandomizer = 0;
          sys.emitRate = ps.rate;
          sys.minLifeTime = ps.life[0]; sys.maxLifeTime = ps.life[1];
          sys.minEmitPower = ps.speed[0]; sys.maxEmitPower = ps.speed[1];
          sys.gravity = new B.Vector3(ps.gravity[0], ps.gravity[1], ps.gravity[2]);
          sys.updateSpeed = updateSpeed;
          sys.addSizeGradient(0, ps.size[0]);
          sys.addSizeGradient(1, ps.size[1]);
          const c0 = ps.colorStart, c1 = ps.colorEnd;
          for (let k = 0; k <= stops; k++) {
            const u = k / stops, g = (c: number): number => Math.pow(c, 1 / 2.2);
            sys.addColorGradient(u, new B.Color4(g(c0[0] + (c1[0] - c0[0]) * u), g(c0[1] + (c1[1] - c0[1]) * u), g(c0[2] + (c1[2] - c0[2]) * u), c0[3] + (c1[3] - c0[3]) * u));
          }
          sys.particleTexture = dot;
          sys.blendMode = B.ParticleSystem.BLENDMODE_ADD;
          sys.isBillboardBased = true;
          sys.billboardMode = B.ParticleSystem.BILLBOARDMODE_ALL;
          sys.preWarmCycles = 0;
          sys.start();
          particleSystems.push(sys);
        }
        // Indexed access keeps the private field names visible to the compiler on a version change.
        const platform = particleSystems[0]['_platform'];
        const platformName = B.ComputeShaderParticleSystem && platform instanceof B.ComputeShaderParticleSystem ? 'ComputeShaderParticleSystem (compute shader update)'
          : B.WebGL2ParticleSystem && platform instanceof B.WebGL2ParticleSystem ? 'WebGL2ParticleSystem (transform feedback update)' : 'unknown platform';
        notes.push(`particles: ${ps.count} GPUParticleSystem (${platformName}), capacity ${ps.capacity}, emitRateControl (slots = emitRate × maxLifeTime, each particle lives its own life, dead slots culled in the vertex shader); ConeParticleEmitter angle 2 × spread, radius 1, spawn point only, radiusRange 1 (directions uniform in tan θ, not in solid angle); emitPower = speed range; gravity; size and colour gradients over life (colour in gamma, ${stops + 1} stops); BLENDMODE_ADD; billboard ALL; useConstantAnimationDeltaTime + updateSpeed ${updateSpeed.toFixed(6)} = 1/60 s per frame; explicit Euler step per frame`);
      }
      const swaps = s.materialSwaps;
      if (swaps) {
        const source = fromData('swatch0', s.meshes[swaps.mesh]);
        swapMaterials = bindMaterialSwaps(s, (i, x, y, z) => {
          const mesh = i === 0 ? source : source.clone(`swatch${i}`);
          mesh.position.set(x, y, z);
          mesh.material = materials[i];
          return mesh;
        }, (mesh, index) => { mesh.material = materials[index]; });
      }
      setupCamera(s.fovY, s.near, s.far);
      if (s.sway) {
        sway = bindBabylonSway(B, scene, s, materials[s.sway.material], fromData, backend === 'webgpu', casters, snapshot);
        notes.push(sway.note);
      }
      if (s.shadowLighting) addShadowLights(s.shadowLighting, casters);
      if (s.closedFormParticles) {
        closedParticles = bindBabylonS5(B, scene, s.closedFormParticles, backend === 'webgpu');
        notes.push('particles: 20 thin-instance plume draws and one soft control, closed-form vertex motion, linear HDR composition');
      }
      // Alpha compositing must finish in linear light before the display transform.
      const linearBlend = s.closedFormParticles || s.materials.some(m => m.alpha?.mode === 'blend');
      if (s.post?.shared) {
        if (backend !== 'webgpu') throw new Error('S6 shared optics currently requires WebGPU');
        const target = new B.RenderTargetTexture('S6 linear HDR', { width, height }, scene,
          { type: B.Constants.TEXTURETYPE_HALF_FLOAT, generateDepthBuffer: true, samples: 1 });
        const outputCamera = camera, imageProcessing = scene.imageProcessingConfiguration;
        const releaseTarget = (): void => {
          outputCamera.outputRenderTarget = null;
          imageProcessing.applyByPostProcess = false;
          target.dispose();
        };
        try {
          if (s.post.dof) target.createDepthStencilTexture(0, false, false, 1, B.Constants.TEXTUREFORMAT_DEPTH32_FLOAT);
          outputCamera.outputRenderTarget = target;
          imageProcessing.applyByPostProcess = true;
          const gpu: GPUDevice = (engine as Babylon.WebGPUEngine)._device, context: GPUCanvasContext = (engine as Babylon.WebGPUEngine)['_context'];
          const color: GPUTextureView = target.getInternalTexture()!._hardwareTexture!.underlyingResource.createView();
          const depth: GPUTextureView | undefined = target.depthStencilTexture?._hardwareTexture!.underlyingResource.createView({ aspect: 'depth-only' });
          // Babylon WebGPU stores camera render targets with the opposite Y orientation.
          const present = await createOpticalPresentation(gpu, (engine as Babylon.WebGPUEngine)._options.swapChainFormat!, width, height, s.post,
            { mode: 'forward-z', near: s.near, far: s.far }, true);
          sharedOptics = {
            render() {
              const encoder = gpu.createCommandEncoder();
              present.encode(encoder, context.getCurrentTexture().createView(), color, depth);
              gpu.queue.submit([encoder.finish()]);
            },
            destroy() { present.destroy(); releaseTarget(); },
          };
        } catch (error) {
          releaseTarget();
          throw error;
        }
        notes.push('shared optics, single-sample HDR');
      } else if (s.post?.bloom || s.post?.dof || linearBlend) {
        postPipeline = new B.DefaultRenderingPipeline('post', true, scene, [camera], false);
        postPipeline.samples = 4;
        if (s.post?.bloom) {
          postPipeline.bloomThreshold = 0;
          // Widen the Gaussian to reach the outer rings and recover the gain
          // after matching Zorza's HDR scene weight.
          postPipeline.bloomKernel = Math.max(24, Math.round(height * 0.105));
          postPipeline.bloomWeight = POST_BLOOM * 1.1 / POST_BLOOM_SCENE_WEIGHT;
          postPipeline.bloomEnabled = true;
          scene.imageProcessingConfiguration.exposure = POST_BLOOM_SCENE_WEIGHT;
        }
        if (s.post?.dof) {
          postPipeline.depthOfFieldBlurLevel = B.DepthOfFieldEffectBlurLevel.Medium;
          postPipeline.depthOfFieldEnabled = true;
          const dof = postPipeline.depthOfField;
          dof.focusDistance = POST_FOCUS * 1000;
          dof.focalLength = 50;
          // Scale the aperture from the measured 8.7/4.9 px steps toward
          // the 15/8 px target while preserving the focus plane.
          dof.lensSize = POST_APERTURE * 1800;
          dof.fStop = 1;
        }
        postPipeline.prepare();
        notes.push(`HDR DefaultRenderingPipeline with final Neutral output, bloom ${!!s.post?.bloom}, depth of field ${!!s.post?.dof}`);
      } else if (s.post?.distort) {
        // One PostProcess on the camera reads the scene, tone mapped in its materials as in the control, at the shifted
        // uv. vUV has its origin at the bottom left, so the shared definition's y (origin top left) is 1 − vUV.y.
        const wgsl = backend === 'webgpu';
        if (wgsl) {
          B.ShaderStore.ShadersStoreWGSL.hazeFragmentShader = `varying vUV: vec2f;
var textureSamplerSampler: sampler;
var textureSampler: texture_2d<f32>;
uniform phase: f32;
@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
  let y = 1.0 - input.vUV.y;
  let x = input.vUV.x + ${HAZE_AMPLITUDE} * y * sin(${HAZE_FREQUENCY}.0 * y + uniforms.phase);
  fragmentOutputs.color = textureSample(textureSampler, textureSamplerSampler, vec2f(x, input.vUV.y));
}`;
        } else {
          B.ShaderStore.ShadersStore.hazeFragmentShader = `varying vec2 vUV;
uniform sampler2D textureSampler;
uniform float phase;
void main(void) {
  float y = 1.0 - vUV.y;
  float x = vUV.x + ${HAZE_AMPLITUDE} * y * sin(${HAZE_FREQUENCY}.0 * y + phase);
  gl_FragColor = texture2D(textureSampler, vec2(x, vUV.y));
}`;
        }
        hazePhaseValue = hazePhase(0);
        hazePost = new B.PostProcess('haze', 'haze', {
          uniforms: ['phase'], size: 1, camera, samplingMode: B.Texture.BILINEAR_SAMPLINGMODE, engine: engine!,
          shaderLanguage: wgsl ? B.ShaderLanguage.WGSL : B.ShaderLanguage.GLSL,
        });
        hazePost.samples = 4;
        hazePost.onApply = (effect: Babylon.Effect) => { effect.setFloat('phase', hazePhaseValue); };
        notes.push('distort: one PostProcess on the camera (4× MSAA input) reading the scene at the shifted uv, its phase a uniform set each frame');
      }
      if (s.anchors) {
        drawLabels = createMatrixLabels(s.anchors, width, height, s.near, () => scene.getTransformMatrix().m);
      }
      await scene.whenReadyAsync();
      for (const m of materials) m.freeze();
      scene.blockMaterialDirtyMechanism = true;
      if (snapshot && backend === 'webgpu') {
        prepareSnapshot();
        notes.push(snapshot === 'fast'
          ? 'snapshot rendering FAST (SnapshotRenderingHelper): command list recorded once and replayed, transforms pushed by the helper; no per-frame culling'
          : 'snapshot rendering STANDARD: command list recorded once and replayed; no per-frame culling');
      }
    },
    sync(frame: number, pose: CameraPose) {
      swapMaterials?.(frame);
      churn?.sync(frame);
      closedParticles?.sync(frame);
      sway?.sync(frame);
      hazePhaseValue = hazePhase(frame);
      if (swapMaterials && snapshot && engine!.snapshotRendering) engine!.snapshotRenderingReset();
      camera.position.set(pose.eye[0], pose.eye[1], pose.eye[2]);
      target.set(pose.target[0], pose.target[1], pose.target[2]);
      camera.setTarget(target);
      if (instanced.length) {
        const src = arrays.instanceTrs;
        for (let k = 0; k < instanced.length; k++) {
          const g = instanced[k], dst = g.matrices;
          for (let i = 0; i < g.count; i++) trsToMat4(src, (g.first + i) * 8, dst, i * 16);
          g.mesh.thinInstanceBufferUpdated('matrix');
        }
      }
      if (bones.length) {
        const q = arrays.jointRotations;
        for (let b = 0; b < bones.length; b++) bones[b].setRotationQuaternion(scratchQ.set(q[b * 4], q[b * 4 + 1], q[b * 4 + 2], q[b * 4 + 3]));
      }
      if (lightsMove) {
        const p = arrays.lightPositions;
        for (let i = 0; i < lights.length; i++) lights[i].position.set(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
      }
    },
    render(frame: number) {
      if (snapshot && frame === 2 && backend === 'webgpu' && !streamSnapshot) enableSnapshot();
      engine!.beginFrame();
      scene.render();
      engine!.endFrame();
      sharedOptics?.render();
      if (recordStreamSnapshot && stagedLoads === 0) {
        recordStreamSnapshot = false;
        prepareSnapshot();
        enableSnapshot();
      }
      drawLabels?.();
      // The counter accumulates until fetched; read per frame for info().
      drawCallsLast = engine!._drawCalls ? engine!._drawCalls.current - drawCallsTotal : 0;
      drawCallsTotal += drawCallsLast;
    },
    async flush() {
      if (backend === 'webgpu') await (engine as Babylon.WebGPUEngine)._device.queue.onSubmittedWorkDone();
      else {
        const gl = (engine as Babylon.Engine)._gl;
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      }
    },
    info(): AdapterInfo {
      return {
        drawCalls: drawCallsLast, triangles: scene ? scene.getActiveIndices() / 3 : undefined,
        activeMeshes: scene?.getActiveMeshes?.().length,
        ...(streamSnapshot ? { streamSnapshotActive: engine!.snapshotRendering === true } : {}),
        ...(churn ? { churn: churn.stats() } : {}),
        ...(closedParticles ? { closedFormParticles: closedParticles.work() } : {}),
        msaa: sharedOptics ? 1 : (postPipeline?.samples ?? 4), hdrTarget: !!postPipeline || sharedOptics !== null,
        toneMapping: sharedOptics ? 'shared Neutral output' : postPipeline ? 'KHR PBR Neutral (image processing)' : 'KHR PBR Neutral (in material)',
        lightPath: lights.length > 8 ? 'ClusteredLightContainer' : 'forward, lights per material (maxSimultaneousLights 8)',
        ...(particleSystems.length ? {
          particles: {
            // Slots drawn (live and dead), and the particle clock (s) of the first system.
            slots: particleSystems.reduce((n: number, p: Babylon.GPUParticleSystem) => n + p.getActiveCount(), 0),
            time: particleSystems[0]['_actualFrame'],
          },
        } : {}),
        notes,
      };
    },
    destroy() {
      releasePost();
      engine?.dispose();
      engine = null;
    },
    prefetch(url: string, timings: LoadTimings) {
      prefetched = fetchGlb(url).then(b => { timings.fetched = performance.now(); return b; });
    },
    async load(url: string, timings: LoadTimings, content: LoadedScene) {
      const show = await adapter.stageLoad!(url, timings, content);
      show();
      arrays = { instanceTrs: new Float32Array(0), jointRotations: new Float32Array(0), lightPositions: new Float32Array(0) };
      notes.push('AppendSceneAsync (glTF loader), scene.whenReadyAsync before the first frame');
    },
    async stageLoad(url: string, timings: LoadTimings, content: LoadedScene) {
      // The loader's default DOM loading screen would cover the canvas.
      B.SceneLoader.ShowLoadingScreen = false;
      if (streamSnapshot) {
        stagedLoads++;
        clearStreamSnapshot();
      }
      const next = makeScene();
      try {
        const buffer = await (prefetched ?? fetchGlb(url));
        timings.fetched ??= performance.now();
        await loadGltf!(new Uint8Array(buffer), next);
        timings.parsed = performance.now();
        for (const l of content.lights) {
          const pl = new B.PointLight('l', new B.Vector3(l.position[0], l.position[1], l.position[2]), next);
          pl.diffuse = new B.Color3(...l.light.color); pl.specular = new B.Color3(...l.light.color);
          pl.intensity = l.light.intensity; pl.range = l.light.range; pl.radius = 0;
        }
        type LoadedMaterial = Babylon.Material & Partial<Pick<Babylon.PBRMaterial, 'useGLTFLightFalloff' | 'usePhysicalLightFalloff'>>;
        for (const m of next.materials as LoadedMaterial[]) {
          if (m.useGLTFLightFalloff !== undefined) { m.useGLTFLightFalloff = true; m.usePhysicalLightFalloff = false; }
        }
        for (const mesh of next.meshes) { mesh.freezeWorldMatrix?.(); mesh.isPickable = false; }
        const nextCamera = makeCamera(next, content.fovY, content.near, content.far);
        // Compile every effect and upload every texture before the first frame (Babylon's load-screen practice).
        await next.whenReadyAsync();
        timings.uploaded = performance.now();
        return () => {
          scene = next;
          camera = nextCamera;
          target ??= new B.Vector3(0, 0, 0);
          if (streamSnapshot) {
            clearStreamSnapshot();
            recordStreamSnapshot = true;
          }
        };
      } catch (error) {
        next.dispose();
        throw error;
      } finally {
        if (streamSnapshot) stagedLoads--;
      }
    },
  };
  return adapter;
}
