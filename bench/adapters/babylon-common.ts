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
//              ClusteredLightContainer (Babylon's clustered path).
// PBRMaterial, tone mapping KHR PBR Neutral in the material (image processing
// not as a post-process), MSAA 4× (antialias: true), anisotropy 8, no
// environment texture, no shadows.

import type { Adapter, AdapterInfo, AdapterOptions, LoadTimings } from '../harness/adapter.ts';
import type { CameraPose, FrameArrays, MeshData, Scene } from '../shared/types.ts';
import { mergeStatics } from '../shared/merge.ts';
import { trsToMat4 } from '../shared/math.ts';
import { LOAD_FOV, LOAD_LIGHTS } from '../shared/load-scene.ts';

export function createBabylonAdapter(B: any, backend: 'webgpu' | 'webgl2', loadGltf: ((glb: Uint8Array, scene: any) => Promise<unknown>) | null): Adapter {
  let engine: any;
  let scene: any;
  let camera: any;
  let target: any;
  let arrays: FrameArrays;
  let instanced: { mesh: any; first: number; count: number; matrices: Float32Array }[] = [];
  let bones: any[] = [];
  let scratchQ: any;
  let lights: any[] = [];
  let lightsMove = false;
  const notes: string[] = [];
  let merge = true;
  // 'fast' | 'standard' | '' — WebGPU snapshot rendering (Babylon's recommended fast path for
  // mostly-static WebGPU scenes): the frame's command list is recorded once and replayed.
  let snapshot = '';
  let snapshotHelper: any = null;
  let width = 0, height = 0;
  let prefetched: Promise<ArrayBuffer> | null = null;
  let materials: any[] = [];
  let drawCallsLast = 0, drawCallsTotal = 0;

  function pbr(name: string, color: readonly number[], roughness: number, metallic: number, map: any): any {
    const m = new B.PBRMaterial(name, scene);
    m.albedoColor = new B.Color3(color[0], color[1], color[2]);
    m.metallic = metallic;
    m.roughness = roughness;
    if (map) m.albedoTexture = map;
    m.useGLTFLightFalloff = true;
    m.usePhysicalLightFalloff = false;
    m.brdf.baseDiffuseModel = B.Constants.MATERIAL_DIFFUSE_MODEL_LAMBERT;
    m.maxSimultaneousLights = 8;
    // Counter-clockwise front faces (the content's winding; Babylon's default is clockwise even
    // with useRightHandedSystem — its glTF loader sets the same thing on every material).
    m.sideOrientation = B.Material.CounterClockWiseSideOrientation;
    return m;
  }

  function meshOf(name: string, positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint16Array | Uint32Array, extra?: (vd: any) => void): any {
    const mesh = new B.Mesh(name, scene);
    const vd = new B.VertexData();
    vd.positions = positions; vd.normals = normals; vd.uvs = uvs; vd.indices = indices;
    if (extra) extra(vd);
    vd.applyToMesh(mesh, false);
    mesh.isPickable = false;
    return mesh;
  }
  const fromData = (name: string, m: MeshData, extra?: (vd: any) => void): any => meshOf(name, m.positions, m.normals, m.uvs, m.indices, extra);

  function setupScene(): void {
    scene = new B.Scene(engine);
    scene.useRightHandedSystem = true;
    scene.clearColor = new B.Color4(0, 0, 0, 1);
    scene.ambientColor = new B.Color3(0, 0, 0);
    // Not scene.performancePriority = Intermediate: besides skipping pointer-move picking it makes
    // every mesh created afterwards alwaysSelectAsActiveMesh, which turns frustum culling off.
    scene.skipPointerMovePicking = true;
    scene.autoClear = true;
    const ip = scene.imageProcessingConfiguration;
    ip.toneMappingEnabled = true;
    ip.toneMappingType = B.ImageProcessingConfiguration.TONEMAPPING_KHR_PBR_NEUTRAL;
    ip.exposure = 1; ip.contrast = 1;
  }

  function setupCamera(fovY: number, near: number, far: number): void {
    camera = new B.TargetCamera('camera', new B.Vector3(0, 1, 5), scene);
    camera.fov = fovY; camera.minZ = near; camera.maxZ = far;
    camera.fovMode = B.Camera.FOVMODE_VERTICAL_FIXED;
    scene.activeCamera = camera;
    target = new B.Vector3(0, 0, 0);
  }

  const adapter: Adapter & { debug: unknown } = {
    get debug() { return { engine, scene, B }; },
    id: `babylon-${backend === 'webgpu' ? 'webgpu' : 'webgl'}`, version: B.Engine.Version ?? B.AbstractEngine?.Version ?? '?', backend,
    async init(canvas: HTMLCanvasElement, o: AdapterOptions) {
      width = o.width; height = o.height;
      merge = o.params.get('merge') !== '0';
      snapshot = o.params.get('snapshot') ?? '';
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
      notes.push('tone mapping (KHR PBR Neutral) and sRGB conversion inline in the material shader; no HDR target; MSAA 4× on the canvas');
      notes.push('PBRMaterial: Lambert diffuse (default would be EON), glTF light falloff');
    },
    async build(s: Scene, a: FrameArrays) {
      arrays = a;
      setupScene();
      const textures = s.textures.map(t => {
        const tex = new B.RawTexture(t.pixels, t.width, t.height, B.Constants.TEXTUREFORMAT_RGBA, scene, true, false,
          B.Constants.TEXTURE_TRILINEAR_SAMPLINGMODE, B.Constants.TEXTURETYPE_UNSIGNED_BYTE, undefined, t.srgb);
        tex.wrapU = tex.wrapV = B.Constants.TEXTURE_WRAP_ADDRESSMODE;
        tex.anisotropicFilteringLevel = 8;
        return tex;
      });
      materials = s.materials.map(m => pbr(m.name, m.color, m.roughness, m.metallic, m.map !== undefined ? textures[m.map] : null));
      // Statics.
      if (merge) {
        let k = 0;
        for (const g of mergeStatics(s)) {
          const mesh = meshOf(`chunk${k++}`, g.positions, g.normals, g.uvs, g.indices);
          mesh.material = materials[g.material];
          mesh.freezeWorldMatrix();
          mesh.doNotSyncBoundingInfo = true;
        }
        notes.push('statics merged per 16 m chunk × material (same grouping as zorza), frozen world matrices, per-mesh frustum culling');
      } else {
        const sources = new Map<number, any>();
        for (let i = 0; i < s.statics.count; i++) {
          const mi = s.statics.mesh[i];
          let mesh: any;
          if (!sources.has(mi)) { mesh = fromData(`static${i}`, s.meshes[mi]); sources.set(mi, mesh); } else mesh = sources.get(mi).clone(`static${i}`);
          mesh.material = materials[s.statics.material[i]];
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
          vd.matricesWeights = m.weights;
        });
        base.material = materials[sk.material];
        base.numBoneInfluencers = 4;
        scratchQ = new B.Quaternion();
        for (let c = 0; c < sk.count; c++) {
          const mesh = c === 0 ? base : base.clone(`body${c}`);
          const skeleton = new B.Skeleton(`skel${c}`, `skel${c}`, scene);
          const list: any[] = [];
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
      setupCamera(s.fovY, s.near, s.far);
      await scene.whenReadyAsync();
      for (const m of materials) m.freeze();
      scene.blockMaterialDirtyMechanism = true;
      if (snapshot && backend === 'webgpu') {
        if (snapshot === 'fast') {
          snapshotHelper = new B.SnapshotRenderingHelper(scene);
          notes.push('snapshot rendering FAST (SnapshotRenderingHelper): command list recorded once and replayed, transforms pushed by the helper; no per-frame culling');
        } else {
          engine.snapshotRenderingMode = B.Constants.SNAPSHOTRENDERING_STANDARD;
          notes.push('snapshot rendering STANDARD: command list recorded once and replayed; no per-frame culling');
        }
      }
    },
    sync(_frame: number, pose: CameraPose) {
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
      if (snapshot && frame === 2 && backend === 'webgpu') {
        if (snapshotHelper) snapshotHelper.enableSnapshotRendering(); else engine.snapshotRendering = true;
      }
      engine.beginFrame();
      scene.render();
      engine.endFrame();
      // The counter accumulates until fetched; read per frame for info().
      drawCallsLast = engine._drawCalls ? engine._drawCalls.current - drawCallsTotal : 0;
      drawCallsTotal += drawCallsLast;
    },
    async flush() {
      if (backend === 'webgpu') await engine._device.queue.onSubmittedWorkDone();
      else {
        const gl = engine._gl;
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      }
    },
    info(): AdapterInfo {
      return {
        drawCalls: drawCallsLast, triangles: scene ? scene.getActiveIndices() / 3 : undefined,
        activeMeshes: scene?.getActiveMeshes?.().length,
        msaa: 4, hdrTarget: false, toneMapping: 'KHR PBR Neutral (in material)',
        lightPath: lights.length > 8 ? 'ClusteredLightContainer' : 'forward, lights per material (maxSimultaneousLights 8)',
        notes,
      };
    },
    prefetch(url: string, timings: LoadTimings) {
      prefetched = fetch(url).then(r => r.arrayBuffer()).then(b => { timings.fetched = performance.now(); return b; });
    },
    async load(url: string, timings: LoadTimings) {
      // The loader's default DOM loading screen would cover the canvas in the first-frame screenshot.
      B.SceneLoader.ShowLoadingScreen = false;
      setupScene();
      const buffer = await (prefetched ?? fetch(url).then(r => r.arrayBuffer()));
      await loadGltf!(new Uint8Array(buffer), scene);
      timings.parsed = performance.now();
      for (const l of LOAD_LIGHTS) {
        const pl = new B.PointLight('l', new B.Vector3(l.position[0], l.position[1], l.position[2]), scene);
        pl.diffuse = new B.Color3(...l.light.color); pl.specular = new B.Color3(...l.light.color);
        pl.intensity = l.light.intensity; pl.range = l.light.range; pl.radius = 0;
      }
      for (const m of scene.materials) { if (m.useGLTFLightFalloff !== undefined) { m.useGLTFLightFalloff = true; m.usePhysicalLightFalloff = false; } }
      for (const mesh of scene.meshes) { mesh.freezeWorldMatrix?.(); mesh.isPickable = false; }
      setupCamera(LOAD_FOV, 0.1, 1500);
      arrays = { instanceTrs: new Float32Array(0), jointRotations: new Float32Array(0), lightPositions: new Float32Array(0) };
      // Compile every effect and upload every texture before the first frame (Babylon's load-screen practice).
      await scene.whenReadyAsync();
      timings.uploaded = performance.now();
      notes.push('ImportMeshAsync (glTF loader), scene.whenReadyAsync before the first frame');
    },
  };
  return adapter;
}
