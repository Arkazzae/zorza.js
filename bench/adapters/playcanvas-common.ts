// PlayCanvas adapter, shared by the WebGPU (playcanvas-webgpu.ts) and WebGL2
// (playcanvas-webgl.ts) entries. Engine-only usage (AppBase with the render,
// camera and light component systems), the way PlayCanvas's engine examples
// set things up, and its documented performance practice:
//   statics    merged per 16 m chunk × material (the same grouping the
//              Batcher's static batch groups with maxAabbSize 16 would give),
//              per-mesh-instance frustum culling (default);
//   instances  hardware instancing (MeshInstance.setInstancing), one draw per
//              mesh (4) like three's InstancedMesh with instanceColor and
//              Babylon's thin instances with a colour buffer: a custom
//              instancing VertexFormat (the default format's matrix semantics
//              plus a colour) and per-material shader chunks that multiply the
//              albedo by it (playcanvas-instances.ts); the format is
//              non-interleaved so a frame uploads only the matrices (ranged
//              VertexBuffer.unlock) and the colour once, as the other two keep
//              colour in a static buffer; culling off (each spans the scene).
//              instances=grouped keeps the earlier path for A/B and image
//              checks: the default instancing format, one draw per mesh ×
//              palette colour (24) with the colour in each draw's material;
//   skinned    one entity + SkinInstance per character with its own bone
//              GraphNodes (shared Mesh and Skin), bones driven with
//              setLocalRotation; PlayCanvas syncs the hierarchy, builds the
//              matrix palette and uploads the bone texture in render();
//   lights     omni lights with inverse-squared falloff and range; PlayCanvas's
//              clustered lighting (enabled by default) is its many-light path.
// Light units: the benchmark uses its shared inverse-square range window,
// Lambert normalization and correlated GGX visibility via ShaderChunks.
// The earlier stock path is available as punctual=stock for image checks.
// Colours are given in sRGB (PlayCanvas linearises material and light colours).
// Camera: TONEMAP_NEUTRAL, GAMMA_SRGB; device antialias (MSAA 4×); anisotropy 8.

import type * as PC from 'playcanvas';
import { bindMaterialSwaps } from '../shared/material-swaps.ts';
import { createMatrixLabels } from '../shared/anchor-labels.ts';
import { addPlayCanvasSky } from '../shared/adapt-lighting.ts';
import { describeFog } from '../quality/fog.ts';
import { POST_BLOOM, POST_BLOOM_SCENE_WEIGHT, POST_FOCUS, postBlurPixels } from '../shared/post-scene.ts';
import { createOpticalPresentation } from '../shared/optical-present.ts';
import type { Adapter, AdapterInfo, AdapterOptions, LoadTimings } from '../harness/adapter.ts';
import type { CameraPose, FrameArrays, MaterialData, MeshData, Scene } from '../shared/types.ts';
import { mergeStatics } from '../shared/merge.ts';
import { trsToMat4 } from '../shared/math.ts';
import { bindChurn, CHURN_COUNT, packedChurn } from '../shared/churn.ts';
import { fetchGlb, type LoadedScene } from '../shared/load-scene.ts';
import { bindPlayCanvasS5 } from './playcanvas-s5.ts';
import type { ShadowLighting } from '../shared/shadow-lighting.ts';
import { playCanvasIntensity, useSchlickFresnel, useSharedHemisphere, useSharedPunctualLighting } from './playcanvas-light.ts';
import {
  instanceBlocks, instanceFormatDescription, meshRanges, playCanvasInstances, useInstanceColor, writeInstanceColors,
  writeInstanceMatrices, type MeshRange, type PlayCanvasInstances,
} from './playcanvas-instances.ts';

const toSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

export function createPlayCanvasAdapter(pc: typeof PC, backend: 'webgpu' | 'webgl2'): Adapter {
  // init owns the app until destroy. The harness calls build, load and render inside this interval.
  let app: PC.AppBase | null;
  let device: PC.GraphicsDevice;
  let camera: PC.Entity;
  let loadedRoot: PC.Entity;
  let drawLabels: (() => void) | undefined;
  let swapMaterials: ((frame: number) => void) | undefined;
  let churn: ReturnType<typeof bindChurn> | undefined;
  let closedParticles: ReturnType<typeof bindPlayCanvasS5> | undefined;
  let arrays: FrameArrays;
  let groups: { vb: PC.VertexBuffer; data: Float32Array; ids: Int32Array }[] = [];
  let colorDraws: { vb: PC.VertexBuffer; data: Float32Array; range: MeshRange; matrixBytes: number }[] = [];
  let boneNodes: PC.GraphNode[] = [];
  let lights: PC.Entity[] = [];
  let lightsMove = false;
  const notes: string[] = [];
  let merge = true;
  let stockPunctual = false;
  let instanceMode: PlayCanvasInstances = 'color';
  let width = 0, height = 0;
  let prefetched: Promise<ArrayBuffer> | null = null;
  let postFrame: PC.CameraFrame | null = null;
  let sharedOptics: { render(): void; destroy(): void } | null = null;
  let drawCallsLast = 0;

  const srgbColor = (c: readonly number[]): PC.Color => new pc.Color(toSrgb(c[0]), toSrgb(c[1]), toSrgb(c[2]));

  function releasePost(): void {
    sharedOptics?.destroy();
    sharedOptics = null;
    postFrame?.destroy();
    postFrame = null;
  }

  function material(color: readonly number[], roughness: number, metallic: number, map: PC.Texture | null, alpha?: MaterialData['alpha'], emissive?: MaterialData['emissive']): PC.StandardMaterial {
    const m = new pc.StandardMaterial();
    m.diffuse = srgbColor(color);
    m.useMetalness = true;
    m.enableGGXSpecular = !stockPunctual;
    m.metalness = metallic;
    m.gloss = 1 - roughness;
    if (map) m.diffuseMap = map;
    if (alpha?.mode === 'blend') {
      m.blendType = pc.BLEND_NORMAL;
      m.opacity = alpha.opacity;
      m.depthWrite = false;
    } else if (alpha?.mode === 'mask') {
      m.alphaTest = alpha.cutoff;
      m.opacityMap = map;
      m.opacityMapChannel = 'a';
    }
    if (emissive) {
      const intensity = Math.max(1, ...emissive);
      m.emissive = srgbColor(emissive.map(c => c / intensity));
      m.emissiveIntensity = intensity;
    }
    m.update();
    return m;
  }

  function meshOf(positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint16Array | Uint32Array, extra?: (mesh: PC.Mesh) => void): PC.Mesh {
    const mesh = new pc.Mesh(device);
    mesh.setPositions(positions);
    mesh.setNormals(normals);
    mesh.setUvs(0, uvs);
    mesh.setIndices(indices);
    if (extra) extra(mesh);
    mesh.update(pc.PRIMITIVE_TRIANGLES);
    return mesh;
  }
  const fromData = (m: MeshData, extra?: (mesh: PC.Mesh) => void): PC.Mesh => meshOf(m.positions, m.normals, m.uvs, m.indices, extra);

  function addRender(meshInstances: PC.MeshInstance[], parent?: PC.Entity, castShadows = false, receiveShadows = false): PC.Entity {
    const e = new pc.Entity();
    e.addComponent('render', { meshInstances, castShadows, receiveShadows });
    (parent ?? app!.root).addChild(e);
    return e;
  }

  function addLight(position: ArrayLike<number>, color: readonly number[], intensity: number, range: number, parent = app!.root): PC.Entity {
    const e = new pc.Entity();
    e.addComponent('light', {
      type: 'omni', color: srgbColor(color), intensity: playCanvasIntensity(intensity, stockPunctual), range,
      falloffMode: pc.LIGHTFALLOFF_INVERSESQUARED, castShadows: false, affectSpecularity: true,
    });
    e.setPosition(position[0], position[1], position[2]);
    parent.addChild(e);
    return e;
  }

  function setupCamera(fovY: number, near: number, far: number): void {
    camera = new pc.Entity('camera');
    camera.addComponent('camera', {
      fov: (fovY * 180) / Math.PI, nearClip: near, farClip: far, clearColor: new pc.Color(0, 0, 0, 1),
      toneMapping: pc.TONEMAP_NEUTRAL, gammaCorrection: pc.GAMMA_SRGB,
    });
    app!.root.addChild(camera);
  }

  function addShadowLights(spec: ShadowLighting): void {
    const { sun, spots, enabled, cascades, distance, resolution, split } = spec;
    const lighting = app!.scene.lighting;
    lighting.shadowsEnabled = enabled;
    lighting.shadowAtlasResolution = resolution * 2;
    lighting.atlasSplit = [2];
    const shared = { castShadows: enabled, shadowResolution: resolution, shadowType: pc.SHADOW_PCF3_32F, shadowBias: 0.03, normalOffsetBias: 0.04 };
    const orient = (light: PC.Entity, dir: readonly [number, number, number]): void => {
      const target = new pc.Vec3(...dir).add(light.getPosition());
      light.lookAt(target);
      light.rotateLocal(90, 0, 0);
    };
    const directional = new pc.Entity('sun');
    directional.addComponent('light', {
      ...shared, type: 'directional', color: srgbColor(sun.color), intensity: sun.intensity,
      numCascades: cascades, shadowDistance: distance, cascadeDistribution: split, cascadeBlend: 0,
    });
    app!.root.addChild(directional);
    orient(directional, sun.direction);
    for (const spot of spots) {
      const light = new pc.Entity('spot');
      light.addComponent('light', {
        ...shared, type: 'spot', color: srgbColor(spot.color), intensity: playCanvasIntensity(spot.intensity, stockPunctual),
        range: spot.range, falloffMode: pc.LIGHTFALLOFF_INVERSESQUARED,
        innerConeAngle: spot.inner * 180 / Math.PI, outerConeAngle: spot.outer * 180 / Math.PI,
      });
      app!.root.addChild(light);
      light.setPosition(...spot.position);
      orient(light, spot.direction);
    }
  }

  async function loadEntity(url: string, timings: LoadTimings): Promise<PC.Entity> {
    // The prefetched bytes go in through a blob URL (PlayCanvas's documented way to load in-memory files).
    const buffer = await (prefetched ?? fetchGlb(url));
    timings.fetched ??= performance.now();
    const blobUrl = URL.createObjectURL(new Blob([buffer]));
    const asset = await new Promise<PC.Asset<'container'>>((ok, fail) => app!.assets.loadFromUrlAndFilename(blobUrl, 'load.glb', 'container', (err, a) => (err ? fail(err) : ok(a!))))
      .finally(() => URL.revokeObjectURL(blobUrl));
    timings.parsed = performance.now();
    const entity = asset.resource!.instantiateRenderEntity({ castShadows: false, receiveShadows: false });
    if (!stockPunctual) {
      const renders = entity.findComponents('render');
      const materials = new Set<PC.StandardMaterial>();
      for (const render of renders) for (const instance of render.meshInstances ?? []) materials.add(instance.material as PC.StandardMaterial);
      for (const material of materials) {
        material.enableGGXSpecular = true;
        material.update();
      }
    }
    return entity;
  }

  const adapter: Adapter & { debug: unknown } = {
    get debug() { return { app, device, pc }; },
    id: `playcanvas-${backend === 'webgpu' ? 'webgpu' : 'webgl'}`, version: pc.version, backend,
    async init(canvas: HTMLCanvasElement, o: AdapterOptions) {
      width = o.width; height = o.height;
      merge = o.params.get('merge') !== '0';
      stockPunctual = o.params.get('punctual') === 'stock';
      instanceMode = playCanvasInstances(o.params);
      if (o.params.has('ktx2')) pc.basisInitialize({
        glueUrl: '/bench/decoders/basis/basis_transcoder.js',
        wasmUrl: '/bench/decoders/basis/basis_transcoder.wasm',
        lazyInit: true,
      });
      device = await pc.createGraphicsDevice(canvas, { deviceTypes: [backend === 'webgpu' ? pc.DEVICETYPE_WEBGPU : pc.DEVICETYPE_WEBGL2], antialias: true, powerPreference: 'high-performance', alpha: false });
      if ((backend === 'webgpu') !== device.isWebGPU) throw new Error(`playcanvas: wanted ${backend}, got ${device.deviceType}`);
      device.maxPixelRatio = 1;
      const options = new pc.AppOptions();
      options.graphicsDevice = device;
      options.componentSystems = [pc.RenderComponentSystem, pc.CameraComponentSystem, pc.LightComponentSystem];
      options.resourceHandlers = [pc.TextureHandler, pc.ContainerHandler];
      app = new pc.AppBase(canvas);
      app.init(options);
      // AppBase.init installs the stock chunks. Override them before the first scene builds a material.
      if (!stockPunctual) useSharedPunctualLighting(pc, device);
      app.setCanvasFillMode(pc.FILLMODE_NONE);
      app.setCanvasResolution(pc.RESOLUTION_FIXED, width, height);
      app.scene.ambientLight = new pc.Color(0, 0, 0);
      app.scene.clusteredLightingEnabled = true;
      const lighting = app.scene.lighting;
      lighting.shadowsEnabled = false; lighting.cookiesEnabled = false; lighting.areaLightsEnabled = false;
      app.start();
      // The harness owns the frame loop: one app.update + app.render per harness frame.
      cancelAnimationFrame(app.frameRequestId);
      app.frameRequestId = null;
      app.autoRender = false;
      notes.push(`${device.deviceType} device; tone mapping and sRGB conversion inline in the forward shader (no HDR target); MSAA ${device.samples}×`);
      notes.push('clustered lighting (PlayCanvas default for omni/spot lights), shadows/cookies/area lights off');
      notes.push(stockPunctual ? 'stock PlayCanvas punctual lighting with legacy diffuse calibration' : 'shared inverse-square punctual lights, normalized Lambert and correlated GGX visibility');
    },
    async build(s: Scene, a: FrameArrays) {
      releasePost();
      // Not measured: PlayCanvas's particle system is not wired into this adapter (scene particles100k).
      if (s.particles) throw new Error('playcanvas adapter: scene particles100k is not supported (no particle system wired in)');
      arrays = a;
      if (s.post && !stockPunctual) {
        useSchlickFresnel(pc, device);
        notes.push('post: Schlick grazing reflectance of one, including the effects-off control');
      }
      if (s.ibl) {
        await addPlayCanvasSky(pc, device, app!.scene, s.ibl);
        notes.push('IBL: shared HDR panorama baked once during setup');
      }
      if (s.fog) {
        app!.scene.fog.type = pc.FOG_EXP2;
        app!.scene.fog.density = s.fog.density;
        app!.scene.fog.color = srgbColor(s.fog.color);
        notes.push(describeFog(s.fog));
      }
      if (s.ambient) {
        useSharedHemisphere(pc, device, s.ambient);
        notes.push('shared sky and ground add a diffuse term to the ambient chunk');
      }
      const textures = s.textures.map(t => new pc.Texture(device, {
        width: t.width, height: t.height, format: t.srgb ? pc.PIXELFORMAT_SRGBA8 : pc.PIXELFORMAT_RGBA8, mipmaps: true,
        minFilter: pc.FILTER_LINEAR_MIPMAP_LINEAR, magFilter: pc.FILTER_LINEAR, addressU: pc.ADDRESS_REPEAT, addressV: pc.ADDRESS_REPEAT,
        anisotropy: 8, levels: [t.pixels],
      }));
      const materials = s.materials.map(m => material(m.color, m.roughness, m.metallic, m.map !== undefined ? textures[m.map] : null, m.alpha, m.emissive));
      // Statics.
      const addStaticRender = (mesh: PC.MeshInstance, material: number): PC.Entity => {
        const receive = !!s.shadowLighting?.enabled;
        const cast = receive && material !== s.shadowLighting?.groundMaterial;
        return addRender([mesh], undefined, cast, receive);
      };
      if (merge) {
        for (const g of mergeStatics(s)) {
          addStaticRender(new pc.MeshInstance(meshOf(g.positions, g.normals, g.uvs, g.indices), materials[g.material]), g.material);
        }
        notes.push('statics merged per 16 m chunk × material (same grouping as zorza), per-mesh-instance frustum culling');
      } else {
        const meshes = new Map<number, PC.Mesh>();
        for (let i = 0; i < s.statics.count; i++) {
          const mi = s.statics.mesh[i];
          if (!meshes.has(mi)) meshes.set(mi, fromData(s.meshes[mi]));
          const material = s.statics.material[i];
          const e = addStaticRender(new pc.MeshInstance(meshes.get(mi)!, materials[material]), material);
          const t = s.statics.trs, o = i * 8;
          e.setLocalPosition(t[o], t[o + 1], t[o + 2]); e.setLocalScale(t[o + 3], t[o + 3], t[o + 3]); e.setLocalRotation(t[o + 4], t[o + 5], t[o + 6], t[o + 7]);
        }
        notes.push('merge=0: one entity per static');
      }
      // Instances: hardware instancing, one draw per mesh with a per-instance colour (instances=grouped:
      // one draw per mesh × palette colour).
      groups = [];
      colorDraws = [];
      if (s.churn) {
        const format = pc.VertexFormat.getDefaultInstancingFormat(device);
        const data = new Float32Array(CHURN_COUNT * 16);
        const vb = new pc.VertexBuffer(device, format, CHURN_COUNT, { usage: pc.BUFFER_DYNAMIC, data });
        const mi = new pc.MeshInstance(fromData(s.meshes[s.churn.mesh]), materials[s.churn.material]);
        mi.setInstancing(vb, false);
        addRender([mi]);
        const matrixBytes = 16 * Float32Array.BYTES_PER_ELEMENT;
        churn = bindChurn(s.churn, packedChurn(data, () => mi.instancingCount, count => { mi.instancingCount = count; },
          (first, count) => vb.unlock(first * matrixBytes, count * matrixBytes)));
        notes.push('churn: handle-indexed live rows, compacted hardware instance draw count and updated matrix range');
      }
      if (s.instances && instanceMode === 'color') {
        const inst = s.instances;
        const description = instanceFormatDescription(pc);
        const meshCache = new Map<number, PC.Mesh>(), instanced = new Map<number, PC.StandardMaterial>();
        let uploadBytes = 0;
        for (const range of meshRanges(inst)) {
          const blocks = instanceBlocks(range.count);
          const format = new pc.VertexFormat(device, description, range.count);
          // The per-frame upload range assumes the five blocks lie back to back in the description's order.
          format.elements.forEach((element: { offset: number }, k: number) => {
            if (element.offset !== k * blocks.columnFloats * 4) throw new Error(`playcanvas adapter: instance block ${k} at byte ${element.offset}, expected ${k * blocks.columnFloats * 4}`);
          });
          const data = new Float32Array(blocks.floats);
          writeInstanceColors(inst, range, data);
          const vb = new pc.VertexBuffer(device, format, range.count, { usage: pc.BUFFER_DYNAMIC, data });
          const baseIndex = inst.materialOfMesh[range.mesh];
          let mat = instanced.get(baseIndex);
          if (!mat) {
            const base = s.materials[baseIndex];
            mat = material(base.color, base.roughness, base.metallic, null, base.alpha, base.emissive);
            useInstanceColor(pc, device, mat);
            instanced.set(baseIndex, mat);
          }
          if (!meshCache.has(range.mesh)) meshCache.set(range.mesh, fromData(s.meshes[range.mesh]));
          const mi = new pc.MeshInstance(meshCache.get(range.mesh)!, mat);
          mi.setInstancing(vb, false);
          addRender([mi]);
          colorDraws.push({ vb, data, range, matrixBytes: blocks.matrixBytes });
          uploadBytes += blocks.matrixBytes;
        }
        notes.push(`hardware instancing, ${colorDraws.length} draws (one per mesh), per-instance colour in a custom non-interleaved instancing format read by the material's shader chunks, colour uploaded once, ${uploadBytes} bytes of matrices uploaded every frame (ranged VertexBuffer.unlock), no per-instance culling`);
      } else if (s.instances) {
        const inst = s.instances;
        const format = pc.VertexFormat.getDefaultInstancingFormat(device);
        const byKey = new Map<string, number[]>();
        for (let i = 0; i < inst.count; i++) {
          const key = `${inst.mesh[i]}|${inst.paletteIndex[i]}`;
          let list = byKey.get(key);
          if (!list) { list = []; byKey.set(key, list); }
          list.push(i);
        }
        const meshCache = new Map<number, PC.Mesh>();
        for (const [key, list] of byKey) {
          const [m, p] = key.split('|').map(Number);
          if (!meshCache.has(m)) meshCache.set(m, fromData(s.meshes[m]));
          const base = s.materials[inst.materialOfMesh[m]], col = inst.palette[p];
          const mat = material([base.color[0] * col[0], base.color[1] * col[1], base.color[2] * col[2]], base.roughness, base.metallic, null);
          const data = new Float32Array(list.length * 16);
          const vb = new pc.VertexBuffer(device, format, list.length, { usage: pc.BUFFER_DYNAMIC, data });
          const mi = new pc.MeshInstance(meshCache.get(m)!, mat);
          mi.setInstancing(vb, false);
          addRender([mi]);
          groups.push({ vb, data, ids: Int32Array.from(list) });
        }
        notes.push(`instances=grouped: hardware instancing in the default instancing format, ${groups.length} draws (mesh × palette colour, the colour in each draw's material), ${inst.count * 64} bytes of matrices uploaded every frame, no per-instance culling`);
      }
      // Skinned characters.
      boneNodes = [];
      if (s.skinned) {
        const sk = s.skinned;
        const m = s.meshes[sk.mesh];
        const mesh = fromData(m, me => {
          me.setVertexStream(pc.SEMANTIC_BLENDINDICES, m.joints!, 4, undefined, pc.TYPE_UINT8, false, !device.isWebGL2 ? false : false);
          me.setVertexStream(pc.SEMANTIC_BLENDWEIGHT, m.weights!, 4);
        });
        const ibp: PC.Mat4[] = [], names: string[] = [];
        for (let j = 0; j < sk.jointCount; j++) { ibp.push(new pc.Mat4().set(Array.from(sk.inverseBind.subarray(j * 16, j * 16 + 16)))); names.push(`b${j}`); }
        const skin = new pc.Skin(device, ibp, names);
        mesh.skin = skin;
        const mat = materials[sk.material];
        for (let c = 0; c < sk.count; c++) {
          const root = new pc.Entity(`char${c}`);
          const p = sk.placement;
          root.setLocalPosition(p[c * 4], p[c * 4 + 1], p[c * 4 + 2]);
          root.setLocalEulerAngles(0, (p[c * 4 + 3] * 180) / Math.PI, 0);
          app!.root.addChild(root);
          const list: PC.GraphNode[] = [];
          for (let j = 0; j < sk.jointCount; j++) {
            const b = new pc.GraphNode(`b${j}`);
            b.setLocalPosition(sk.restTranslation[j * 3], sk.restTranslation[j * 3 + 1], sk.restTranslation[j * 3 + 2]);
            (sk.parents[j] >= 0 ? list[sk.parents[j]] : root).addChild(b);
            list.push(b);
          }
          const si = new pc.SkinInstance(skin);
          si.bones = list;
          si.rootBone = root;
          const mi = new pc.MeshInstance(mesh, mat, root);
          mi.skinInstance = si;
          root.addComponent('render', { meshInstances: [mi], castShadows: false, receiveShadows: false, rootBone: root });
          boneNodes.push(...list);
        }
        notes.push('entity + SkinInstance per character (200 draws), bone palette texture per character, hierarchy synced by PlayCanvas');
      }
      // Lights.
      lights = [];
      lightsMove = s.lightsMove;
      for (let i = 0; i < s.lights.length; i++) lights.push(addLight(s.lightPositions.subarray(i * 3, i * 3 + 3), s.lights[i].color, s.lights[i].intensity, s.lights[i].range));
      if (s.lights.length > 64) {
        // PlayCanvas clusters at most lighting.maxLights (default 255) visible lights and silently
        // drops the rest, so it must be raised for this scene.
        app!.scene.lighting.maxLights = s.lights.length + 1;
        app!.scene.lighting.maxLightsPerCell = 255;
        app!.scene.lighting.cells = new pc.Vec3(24, 4, 24);
        notes.push(`clustered lighting: maxLights ${s.lights.length + 1} (default 255 would drop lights), grid 24×4×24 cells over the lights' bounds, up to 255 lights per cell`);
      }
      const swaps = s.materialSwaps;
      if (swaps) {
        const geometry = fromData(s.meshes[swaps.mesh]);
        swapMaterials = bindMaterialSwaps(s, (i, x, y, z) => {
          const mesh = new pc.MeshInstance(geometry, materials[i]);
          addRender([mesh]).setLocalPosition(x, y, z);
          return mesh;
        }, (mesh, index) => { mesh.material = materials[index]; });
      }
      setupCamera(s.fovY, s.near, s.far);
      if (s.shadowLighting) addShadowLights(s.shadowLighting);
      if (s.closedFormParticles) {
        closedParticles = bindPlayCanvasS5(pc, device, addRender, s.closedFormParticles);
        notes.push('particles: 20 hardware instance plume draws and one soft control, closed-form vertex motion, linear HDR composition');
      }
      const linearBlend = s.closedFormParticles || s.materials.some(m => m.alpha?.mode === 'blend');
      if (s.post?.shared) {
        if (backend !== 'webgpu') throw new Error('S6 shared optics currently requires WebGPU');
        const colorTexture = new pc.Texture(device, { width, height, format: pc.PIXELFORMAT_RGBA16F, mipmaps: false });
        const depthTexture = s.post.dof ? new pc.Texture(device, { width, height, format: pc.PIXELFORMAT_DEPTH, mipmaps: false }) : null;
        // PlayCanvas accepts null for the absent depth texture. Its declaration only lists undefined.
        const target = new pc.RenderTarget({ colorBuffer: colorTexture, depthBuffer: depthTexture!, depth: true, samples: 1 });
        const outputCamera = camera.camera!;
        const { toneMapping, gammaCorrection } = outputCamera;
        const releaseTarget = (): void => {
          outputCamera.renderTarget = null;
          outputCamera.toneMapping = toneMapping;
          outputCamera.gammaCorrection = gammaCorrection;
          target.destroy();
          target.destroyTextureBuffers();
        };
        try {
          outputCamera.renderTarget = target;
          outputCamera.toneMapping = pc.TONEMAP_NONE;
          outputCamera.gammaCorrection = pc.GAMMA_NONE;
          const color: GPUTextureView = colorTexture.impl.gpuTexture.createView();
          const depth: GPUTextureView | undefined = depthTexture?.impl.gpuTexture.createView({ aspect: 'depth-only' });
          // These backend handles are private in the pinned release. Indexed access checks the field names.
          const gpu: GPUDevice = (device as PC.WebgpuGraphicsDevice)['wgpu'],
            context = (device as PC.WebgpuGraphicsDevice).gpuContext as GPUCanvasContext;
          const present = await createOpticalPresentation(gpu, (device as PC.WebgpuGraphicsDevice)['canvasConfig'].format, width, height, s.post,
            { mode: 'forward-z', near: s.near, far: s.far });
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
        postFrame = new pc.CameraFrame(app!, camera.camera!);
        postFrame.rendering.samples = device.samples;
        postFrame.rendering.toneMapping = pc.TONEMAP_NEUTRAL;
        if (s.closedFormParticles) {
          postFrame.rendering.renderFormats = [pc.PIXELFORMAT_RGBA16F];
          postFrame.rendering.sceneDepthMap = s.closedFormParticles.soft;
        }
        if (s.post?.bloom) {
          // Keep the per-mip gain while removing the broadest mip. HDR grading
          // scales the scene and blur together before the neutral tone mapper.
          postFrame.bloom.blurLevel = Math.max(1, Math.min(5, Math.floor(Math.log2(Math.min(width, height) / 2))));
          postFrame.bloom.intensity = POST_BLOOM / (6 * POST_BLOOM_SCENE_WEIGHT);
          postFrame.grading.enabled = true;
          postFrame.grading.brightness = POST_BLOOM_SCENE_WEIGHT;
        }
        if (s.post?.dof) {
          postFrame.dof.enabled = true;
          postFrame.dof.nearBlur = true;
          // CameraFrame ramps by distance from an in-focus interval. Place its
          // near end at 11.7 m and its far end at 21 m for the 6/12/24 m probes.
          const nearFocus = 0.975 * POST_FOCUS, farFocus = 1.75 * POST_FOCUS;
          postFrame.dof.focusDistance = (nearFocus + farFocus) / 2;
          postFrame.dof.focusRange = farFocus - nearFocus;
          postFrame.dof.blurRadius = postBlurPixels(height);
          postFrame.dof.highQuality = false;
        }
        postFrame.update();
        notes.push(`HDR CameraFrame with final Neutral output, bloom ${!!s.post?.bloom}, depth of field ${!!s.post?.dof}`);
      }
      if (s.anchors) {
        const matrix = new pc.Mat4();
        drawLabels = createMatrixLabels(s.anchors, width, height, s.near, () => matrix.mul2(camera.camera!.projectionMatrix, camera.camera!.viewMatrix).data);
      }
    },
    sync(frame: number, pose: CameraPose) {
      swapMaterials?.(frame);
      churn?.sync(frame);
      closedParticles?.sync(frame);
      camera.setPosition(pose.eye[0], pose.eye[1], pose.eye[2]);
      camera.lookAt(pose.target[0], pose.target[1], pose.target[2]);
      if (colorDraws.length) {
        // Every instance moves every frame: rewrite and upload the four column blocks, not the colour block.
        const src = arrays.instanceTrs;
        for (let k = 0; k < colorDraws.length; k++) {
          const d = colorDraws[k];
          writeInstanceMatrices(src, d.range, d.data);
          d.vb.unlock(0, d.matrixBytes);
        }
      }
      if (groups.length) {
        const src = arrays.instanceTrs;
        for (let k = 0; k < groups.length; k++) {
          const g = groups[k], ids = g.ids, dst = g.data;
          for (let i = 0; i < ids.length; i++) trsToMat4(src, ids[i] * 8, dst, i * 16);
          g.vb.setData(dst);
        }
      }
      if (boneNodes.length) {
        const q = arrays.jointRotations;
        for (let b = 0; b < boneNodes.length; b++) boneNodes[b].setLocalRotation(q[b * 4], q[b * 4 + 1], q[b * 4 + 2], q[b * 4 + 3]);
      }
      if (lightsMove) {
        const p = arrays.lightPositions;
        for (let i = 0; i < lights.length; i++) lights[i].setPosition(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
      }
    },
    render() {
      app!.update(1 / 60);
      app!.render();
      sharedOptics?.render();
      drawLabels?.();
      // AppBase.tick (bypassed: the harness owns the loop) would move this counter into app.stats.
      drawCallsLast = device._drawCallsPerFrame;
      device._drawCallsPerFrame = 0;
    },
    async flush() {
      if (backend === 'webgpu') await (device as PC.WebgpuGraphicsDevice)['wgpu'].queue.onSubmittedWorkDone();
      else {
        const gl = (device as PC.WebglGraphicsDevice).gl;
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      }
    },
    info(): AdapterInfo {
      return {
        // AppStats exposes no triangle count. primitiveCount includes lines and points in profiler builds.
        drawCalls: drawCallsLast, triangles: undefined,
        msaa: sharedOptics ? 1 : device?.samples, hdrTarget: postFrame !== null || sharedOptics !== null,
        toneMapping: sharedOptics ? 'shared Neutral output' : postFrame ? 'TONEMAP_NEUTRAL (CameraFrame)' : 'TONEMAP_NEUTRAL (in shader)',
        lightPath: 'clustered (world-space cell grid)',
        gpuBufferBytes: app?.stats?.vram?.vb !== undefined ? app.stats.vram.vb + app.stats.vram.ib : undefined,
        gpuTextureBytes: app?.stats?.vram?.tex,
        ...(churn ? { churn: churn.stats() } : {}),
        ...(closedParticles ? { closedFormParticles: closedParticles.work() } : {}),
        notes,
      };
    },
    destroy() {
      releasePost();
      app?.destroy();
      app = null;
    },
    prefetch(url: string, timings: LoadTimings) {
      prefetched = fetchGlb(url).then(b => { timings.fetched = performance.now(); return b; });
    },
    async load(url: string, timings: LoadTimings, content: LoadedScene) {
      const entity = await loadEntity(url, timings);
      app!.root.addChild(entity);
      for (const l of content.lights) addLight(l.position, l.light.color, l.light.intensity, l.light.range);
      setupCamera(content.fovY, content.near, content.far);
      arrays = { instanceTrs: new Float32Array(0), jointRotations: new Float32Array(0), lightPositions: new Float32Array(0) };
      timings.uploaded = performance.now();
      notes.push('assets.loadFromUrl(container), instantiateRenderEntity; shaders compile on the first frame');
    },
    async stageLoad(url: string, timings: LoadTimings, content: LoadedScene) {
      const entity = await loadEntity(url, timings);
      entity.enabled = false;
      for (const l of content.lights) addLight(l.position, l.light.color, l.light.intensity, l.light.range, entity);
      timings.uploaded = performance.now();
      return () => {
        if (loadedRoot) {
          loadedRoot.enabled = false;
          app!.root.removeChild(loadedRoot);
        }
        app!.root.addChild(entity);
        entity.enabled = true;
        loadedRoot = entity;
        if (!camera) setupCamera(content.fovY, content.near, content.far);
      };
    },
  };
  return adapter;
}
