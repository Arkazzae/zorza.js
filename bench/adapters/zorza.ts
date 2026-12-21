// Zorza.js adapter. See bench/render.md for internal access during setup,
// diagnostics and the S5/S6 controls. The engine merges statics per 16 m
// chunk and material and records them into render bundles. Dynamic instances write the
// engine's transform array directly, so the scene update fills it in place and
// sync only marks the range moved. Skinning sends the neutral scene's pose
// to the animation world during sync. The fk=1 control uses the previous
// palette writer with the same input rotations.

import type { Instance } from '../../src/scene/instance.ts';
import { bindMaterialSwaps } from '../shared/material-swaps.ts';
import { createLabels } from '../../src/ui/labels-3d.ts';
import { bindChurn, CHURN_COUNT, CHURN_PER_FRAME } from '../shared/churn.ts';
import { bindNativeS5, nativeS5Kinds } from './zorza-s5.ts';
import { bindSway, swayContent } from './zorza-sway.ts';
import { createEngine, lookAt, type Engine, type EngineOptions, type Scene as EngineScene, type Camera } from '../../src/engine.ts';
import { createAnimWorld, createSkeleton, type AnimWorld, type Skeleton } from '../../src/anim/index.ts';
import { TIERS, type QualityKnobs, type Tier } from '../../src/render/quality.ts';
import type { MaterialDesc, MeshDesc, SceneContent, StaticInstanceDesc, TextureDesc, LightDesc } from '../../src/scene-contract/content-types.ts';
import { encodeVertices } from '../../src/render/vertex-layout.ts';
import { fetchPackStream, placeModel } from '../../src/asset/pack-reader.ts';
import type { Adapter, AdapterInfo, AdapterOptions, LoadTimings } from '../harness/adapter.ts';
import type { CameraPose, FrameArrays, MaterialData, MeshData, Scene, TextureData } from '../shared/types.ts';
import type { ScreenHookDesc } from '../../src/render/screen-hooks.ts';
import { HAZE_AMPLITUDE, HAZE_FREQUENCY, POST_APERTURE, POST_BLOOM, POST_BLOOM_RADIUS, POST_FOCUS, POST_MAX_BLUR, hazePhase, postEffects } from '../shared/post-scene.ts';
import { createOpticalPresentation, type OpticalPresentation } from '../shared/optical-present.ts';
import type { RenderOutputOverride } from '../../src/render/renderer.ts';
import { fetchBenchmarkSky } from '../shared/adapt-lighting.ts';
import { describeFog } from '../quality/fog.ts';
import type { LoadedScene } from '../shared/load-scene.ts';

export async function texture(t: TextureData): Promise<TextureDesc> {
  const image = await createImageBitmap(new ImageData(new Uint8ClampedArray(t.pixels.buffer as ArrayBuffer, t.pixels.byteOffset, t.pixels.byteLength), t.width, t.height),
    { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  return { name: t.name, usage: 'color', colorSpace: t.srgb ? 'srgb' : 'linear', image };
}

export function mesh(m: MeshData, material: number): MeshDesc {
  const skinned = m.joints !== undefined;
  const count = m.positions.length / 3;
  const enc = encodeVertices(skinned ? 'skinned' : 'static', {
    count, positions: m.positions, normals: m.normals, tangents: m.tangents, uv0: m.uvs,
    joints: m.joints, weights: m.weights,
  });
  const wide = count > 65535;
  const idx = wide ? (m.indices instanceof Uint32Array ? m.indices : Uint32Array.from(m.indices)) : (m.indices instanceof Uint16Array ? m.indices : Uint16Array.from(m.indices));
  return {
    name: m.name, layout: skinned ? 'skinned' : 'static', vertexCount: count, vertices: enc.bytes,
    indices: new Uint8Array(idx.buffer, idx.byteOffset, idx.byteLength), indexFormat: wide ? 'uint32' : 'uint16',
    aabbMin: enc.aabbMin, aabbMax: enc.aabbMax, uvMin: enc.uvMin, uvMax: enc.uvMax,
    submeshes: [{ firstIndex: 0, indexCount: m.indices.length, material }],
  };
}

export function material(m: MaterialData): MaterialDesc {
  return {
    name: m.name, color: m.color, alpha: m.alpha?.mode === 'blend' ? m.alpha.opacity : 1,
    roughness: m.roughness, metallic: m.metallic, colorTexture: m.map,
    alphaMode: m.alpha?.mode, alphaCutoff: m.alpha?.mode === 'mask' ? m.alpha.cutoff : undefined,
    emissive: m.emissive,
  };
}

export const pointLight = (p: ArrayLike<number>, color: readonly number[], intensity: number, range: number): LightDesc =>
  ({ kind: 'point', position: [p[0], p[1], p[2]], color: [color[0], color[1], color[2]], intensity, range, layer: 0 });

// An older checkout (--zorza-tree, e.g. the v0.5.2 baseline) predates the WebGL 2 backend: its engine has no
// `backend` or `skippedBackends`, it always runs WebGPU, and its dynamic set holds the device itself, not in `stores`.
function startedBackend(engine: Engine): 'webgpu' | 'webgl2' {
  return (engine as { backend?: 'webgpu' | 'webgl2' }).backend ?? 'webgpu';
}

function dynamicDevice(es: EngineScene): GPUDevice {
  const dynamic = (es as unknown as { internal: { dynamic: { stores?: { device: GPUDevice }; device?: GPUDevice } } }).internal.dynamic;
  return (dynamic.stores?.device ?? dynamic.device)!;
}

async function createBenchmarkEngine(
  canvas: HTMLCanvasElement, options: EngineOptions & { tier: Tier },
  opaqueColor: QualityKnobs['opaqueColor'] | null, shared?: RenderOutputOverride,
): Promise<Engine> {
  if (opaqueColor === null && !shared) return createEngine(canvas, options);
  if (shared) {
    const { attachRenderOutput } = await import('../../src/render/renderer.ts');
    if (typeof attachRenderOutput !== 'function') {
      throw new Error('This Zorza engine predates shared S6 optics. Select post:optics=native or a newer engine tree.');
    }
    attachRenderOutput(options, shared);
  }
  const tiers = TIERS as Record<Tier, QualityKnobs>;
  const original = tiers[options.tier];
  // createEngine captures the tier record synchronously, before requesting a device.
  tiers[options.tier] = {
    ...original, ...(opaqueColor !== null ? { opaqueColor } : {}),
    ...(shared ? { msaa: 1, depthOfField: shared.depth } : {}),
  };
  try {
    return createEngine(canvas, options);
  } finally {
    tiers[options.tier] = original;
  }
}

/** S6 `distort=1`: the shared distortion (post-scene.ts) as a screen hook's distort stage, its phase a parameter. */
const HAZE_HOOK: ScreenHookDesc = {
  name: 'haze', params: { phase: 'f32' },
  wgsl: `fn distort(c: ScreenHookIn) -> vec2f {
  return vec2f(c.uv.x + ${HAZE_AMPLITUDE} * c.uv.y * sin(${HAZE_FREQUENCY}.0 * c.uv.y + c.params.phase), c.uv.y);
}`,
};

export function createAdapter(): Adapter {
  let engine: Engine;
  let es: EngineScene;
  let camera: Camera;
  let swapMaterials: ((frame: number) => void) | undefined;
  let churn: ReturnType<typeof bindChurn> | undefined;
  let closedParticles: ReturnType<typeof bindNativeS5> | undefined;
  let swayFrame: ((frame: number) => void) | undefined;
  let hazeFrame: ((frame: number) => void) | undefined;
  // A viewer demo scene (Scene.viewer): its camera path and update, run in sync in place of the harness pose.
  let viewerFrame: ((frame: number) => void) | undefined;
  // The backend the row forces (the `backend` page parameter: tools/bench/engines.ts), and what flushes it.
  let backend: 'webgpu' | 'webgl2' = 'webgpu';
  let glContext: WebGL2RenderingContext | null = null;
  let glRenderer: string | null = null;
  // What the engine reported while it ran (its onError: a setting the backend leaves out, a refused feature).
  const engineReports: string[] = [];
  let device: GPUDevice;
  let scene: Scene;
  let arrays: FrameArrays;
  let instanceCount = 0, instanceSlot = 0;
  // Skinning
  let chars = 0, J = 0, jointFirst = 0;
  let legacyFk = false, skinWorld: AnimWorld | null = null;
  const jointInputs: Float32Array[] = [];
  let parents: Int16Array, rest: Float32Array, invBind: Float32Array;
  let model: Float64Array; // 12 floats (3×4 rows) per joint, per character
  let lightCount = 0, lightsMove = false;
  const notes: string[] = [];
  let mergeStatics = true;
  let parity = false, streaming = false;
  /** PostSettings.dither for every scene: 0 unless the row asks for Zorza's default (dither=1). */
  let ditherAmount = 0;
  let presentOptics: OpticalPresentation | undefined, presentedOptics = false;
  let sharedDepth: boolean | undefined;
  let sharedWidth = 0, sharedHeight = 0;
  let prefetched: Promise<Awaited<ReturnType<Awaited<ReturnType<typeof fetchPackStream>>['content']>>[]> | null = null;

  const adapter: Adapter & { readonly debug: unknown } = {
    id: 'zorza', version: 'working tree',
    get backend() { return backend; },
    async init(canvas: HTMLCanvasElement, o: AdapterOptions) {
      const requested = o.params.get('backend') ?? 'webgpu';
      if (requested !== 'webgpu' && requested !== 'webgl2') throw new Error(`Zorza backend expects webgpu or webgl2, not ${requested}`);
      backend = requested;
      mergeStatics = o.params.get('merge') !== '0';
      legacyFk = o.params.get('fk') === '1';
      parity = o.params.get('parity') === '1';
      streaming = o.params.get('scene') === 'stream';
      const direct = o.params.get('direct') ?? '0';
      // The comparison engines do not dither: every row draws without Zorza's 8-bit dither unless dither=1 asks for it.
      const dither = o.params.get('dither') ?? '0';
      if (dither !== '0' && dither !== '1') throw new Error('dither expects 0 or 1');
      ditherAmount = dither === '1' ? 1 : 0;
      if (direct !== '0' && direct !== '1') throw new Error('direct expects 0 or 1');
      const tier = o.params.get('tier') ?? 'high';
      if (!Object.hasOwn(TIERS, tier)) throw new Error(`unknown Zorza quality tier ${tier}`);
      const opaqueColor = o.params.get('opaqueColor');
      if (opaqueColor !== null && opaqueColor !== 'exact' && opaqueColor !== 'previous') {
        throw new Error('opaqueColor expects exact or previous');
      }
      const optics = o.params.get('scene') === 'post' ? postEffects(o.params) : null;
      const output: RenderOutputOverride | undefined = optics?.shared ? {
        depth: optics.dof,
        encode(encoder, surface, color, depth) {
          if (!presentOptics) throw new Error('Zorza shared optics is not ready');
          presentOptics.encode(encoder, surface, color, depth);
          presentedOptics = true;
        },
      } : undefined;
      if (output) { sharedWidth = o.width; sharedHeight = o.height; sharedDepth = output.depth; }
      if (output && backend !== 'webgpu') throw new Error('S6 shared optics runs on WebGPU only (a single-sample HDR handoff of its renderer)');
      engine = await createBenchmarkEngine(canvas, {
        tier: tier as Tier, fixedDt: 1 / 60, timestamps: o.params.get('timestamps') === '1', backend,
        onError: (m: string) => { if (engineReports.length < 32) engineReports.push(m); console.error(`zorza: ${m}`); },
      }, opaqueColor, output);
      if (startedBackend(engine) !== backend) throw new Error(`Zorza started ${startedBackend(engine)}, not the forced ${backend}`);
      glContext = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
      if (glContext) {
        // The GL renderer the row measured (the harness stops a run on a software one: tools/bench/engines.ts).
        const debug = glContext.getExtension('WEBGL_debug_renderer_info');
        glRenderer = String(glContext.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : glContext.RENDERER));
      }
      notes.push(`backend ${startedBackend(engine)} (forced)${glRenderer ? `, GL renderer ${glRenderer}` : ''}`);
      engine.resize(o.width, o.height, 1);
      // Everything the competitors do not do is off: no bloom, depth of field, grading, vignette,
      // grain, auto exposure or resolution scaling (most are already off by default).
      const post = engine.post;
      if (post) {
        Object.assign(post, {
          toneMapper: 'neutral', bloom: 0, lutStrength: 0, vignette: 0, grain: 0, autoExposure: false,
          depthOfField: false, dynamicResolution: false, renderScale: 1, directOutput: direct === '1', dither: ditherAmount,
        });
        notes.push('engine.post: neutral tone mapper; bloom, LUT, vignette, grain, auto exposure, depth of field and dynamic resolution off');
        notes.push(dither === '1'
          ? 'dither=1: Zorza\'s default 8-bit dither kept (±1 LSB triangular, PostSettings.dither 1)'
          : 'dither off (PostSettings.dither 0), as three.js, Babylon.js and PlayCanvas draw by default; zorza:dither=1 keeps Zorza\'s default');
        if (output) notes.push(`S6 shared optics uses single-sample HDR and shared Neutral output. Depth input is ${output.depth ? 'on' : 'off'}.`);
        else notes.push(direct === '1'
          ? 'direct=1: a frame that needs nothing from the HDR scene colour tone-maps in its solids and draws straight into the canvas (PostSettings.directOutput); info().direct says whether the last frame did'
          : 'direct=0 (default, as the engine): every frame draws the HDR scene colour and the output pass (PostSettings.directOutput off)');
      }
      // The tier table has been restored. The backend can also reduce the requested sample count.
      const quality = engine.knobs ?? TIERS[tier as Tier];
      notes.push(`tier ${tier} uses MSAA ${engine.stats.msaa ?? quality.msaa}×, anisotropy ${quality.anisotropy}, opaqueColor ${opaqueColor ?? quality.opaqueColor} and scene colour format ${engine.stats.colorFormat}`);

      notes.push(mergeStatics ? 'statics merged per 16 m chunk × material into chunk render bundles, chunks culled on the CPU (engine default)' : 'merge=0: every static drawn on its own (mergeStatics: false)');
      notes.push('dynamic instances culled per instance by bounding sphere on the CPU');
    },
    async build(s: Scene, a: FrameArrays) {
      if ((s.post?.shared ? s.post.dof : undefined) !== sharedDepth) {
        throw new Error('Zorza must initialize an adapter for the requested S6 shared depth mode');
      }
      presentOptics?.destroy();
      presentOptics = undefined;
      presentedOptics = false;
      es?.destroy?.();
      if (engine.post) {
        engine.post.bloom = 0;
        engine.post.depthOfField = false;
      }
      scene = s; arrays = a;
      viewerFrame = undefined;
      if (s.viewer) {
        // A viewer demo scene (plan-0.6.0's playability check): Zorza draws it as examples/viewer's shot mode does,
        // its content, options, post settings and setup, its update and deterministic camera each frame.
        const { buildMaterialsScene } = await import('../../examples/shared/scene-materials.ts');
        const demo = await buildMaterialsScene();
        swapMaterials = undefined; churn = undefined; closedParticles = undefined; swayFrame = undefined; hazeFrame = undefined;
        instanceCount = 0; chars = 0; skinWorld = null; lightCount = 0; lightsMove = false;
        const viewerScene = await engine.createScene(demo.content, { ...demo.options, mergeStatics });
        es = viewerScene;
        demo.setup(viewerScene);
        Object.assign(engine.post, demo.post ?? {});
        camera = engine.createCamera();
        viewerFrame = (frame) => { demo.shotCamera(camera, frame); demo.update(viewerScene, frame / 60, 1 / 60); };
        if (startedBackend(engine) === 'webgpu') device = dynamicDevice(es);
        notes.push(`viewer-${s.viewer}: examples/viewer's ${s.viewer} scene with its own post settings, setup, update and shot camera`);
        return;
      }
      const textures = await Promise.all(s.textures.map(texture));
      const materials = s.materials.map(material);
      const firstMaterial = new Int32Array(s.meshes.length).fill(0);
      for (let i = s.statics.count - 1; i >= 0; i--) firstMaterial[s.statics.mesh[i]] = s.statics.material[i];
      if (s.instances) for (let m = 0; m < s.meshes.length; m++) if (s.instances.materialOfMesh[m] >= 0) firstMaterial[m] = s.instances.materialOfMesh[m];
      if (s.churn) firstMaterial[s.churn.mesh] = s.churn.material;
      if (s.skinned) firstMaterial[s.skinned.mesh] = s.skinned.material;
      const meshes = s.meshes.map((m, i) => mesh(m, firstMaterial[i]));
      const statics: StaticInstanceDesc[] = [];
      for (let i = 0; i < s.statics.count; i++) {
        const t = s.statics.trs, o = i * 8;
        const material = s.statics.material[i];
        statics.push({
          mesh: s.statics.mesh[i], position: [t[o], t[o + 1], t[o + 2]], rotation: [t[o + 4], t[o + 5], t[o + 6], t[o + 7]],
          scale: t[o + 3], materials: [material],
          ...(s.shadowLighting ? { castShadows: material !== s.shadowLighting.groundMaterial } : {}),
        });
      }
      lightCount = s.lights.length; lightsMove = s.lightsMove;
      const lights = s.lights.map((l, i) => pointLight(s.lightPositions.subarray(i * 3, i * 3 + 3), l.color, l.intensity, l.range));
      if (s.shadowLighting) {
        const { sun, spots, enabled, cascades, distance, split } = s.shadowLighting;
        lights.push({ ...sun, kind: 'directional', castShadows: enabled, shadow: { cascades, distance, split, blend: 0 } });
        for (const { inner, outer, ...spot } of spots) {
          lights.push({ ...spot, kind: 'spot', innerAngle: inner, outerAngle: outer, castShadows: enabled, shadow: { near: 0.1 } });
        }
      }
      // S16 sway: the foliage material's portable vertex hook and each card's (phase, amp) user values (zorza-sway.ts).
      const hooks = swayContent(s, materials, statics);
      if (s.sway) notes.push(s.sway.deform ? 'sway: a portable vertex hook (RFC 20 rung 1) on the foliage material, phase and amplitude per static as user values, the time a hook parameter; shadows follow' : 'hook=0: the same foliage, not deformed');
      const content: SceneContent = { meshes, textures, materials, statics, lights };
      instanceCount = s.instances?.count ?? 0;
      chars = s.skinned?.count ?? 0;
      J = s.skinned?.jointCount ?? 0;
      // Particles (scene particles100k): one kind for the fountains, its pipeline compiled with the scene; the
      // engine spawns them and the vertex shader moves them (ARCHITECTURE §18). The dot is the shader's own (no texture).
      const ps = s.particles;
      const s5 = s.closedFormParticles;
      const environment = s.ibl ? await engine.createEnvironment(await fetchBenchmarkSky(s.ibl.url), { rotation: s.ibl.rotation }) : undefined;
      if (s.fog) notes.push(describeFog(s.fog));
      notes.push(s.ibl ? 'IBL: shared HDR panorama baked once during setup' : 'envIntensity 0: the environment cube is skipped');
      es = await engine.createScene(content, {
        dynamicCapacity: Math.max(1, instanceCount + chars + (s.materialSwaps?.positions.length ?? 0) / 3), jointCapacity: Math.max(1, chars * J),
        // Dead slots become reusable at the frame flush. A rewind can replace the whole population at once.
        ...(s.churn ? { dynamicCapacity: CHURN_COUNT + CHURN_PER_FRAME, maxInstances: CHURN_COUNT * 2 } : {}),
        maxLights: Math.max(1, lights.length), mergeStatics, chunkSize: s.chunkSize,
        ...(hooks.length > 0 ? { hooks } : {}),
        ...(s.post?.distort ? { screen: HAZE_HOOK, screenParams: { phase: hazePhase(0) } } : {}),
        ...(environment ? { environment } : {}),
        ...(s.fog ? { fog: s.fog } : {}),
        ...(s.ambient ? { ambient: s.ambient } : {}),
        ...(s5 ? { particles: nativeS5Kinds(s5.soft) } : {}),
        ...(ps ? {
          particles: [{
            name: 'fountain', capacity: ps.capacity, maxEmitters: ps.count, rate: ps.rate, life: ps.life, speed: ps.speed, spread: ps.spread,
            gravity: ps.gravity, size: [ps.size[0], ps.size[0]], sizeOverLife: [[0, 1], [1, ps.size[1] / ps.size[0]]],
            color: [[0, ps.colorStart[0], ps.colorStart[1], ps.colorStart[2], ps.colorStart[3]], [1, ps.colorEnd[0], ps.colorEnd[1], ps.colorEnd[2], ps.colorEnd[3]]],
            blend: 'additive',
          }],
        } : {}),
      });
      if (ps) {
        for (let i = 0; i < ps.count; i++) es.addEmitter('fountain', { position: ps.positions.subarray(i * 3, i * 3 + 3) });
        notes.push('particles: one kind, its spawn records written by the CPU into a ring per fountain, the motion in closed form in the vertex shader; additive, the procedural dot');
      }
      swayFrame = bindSway(es, s);
      hazeFrame = undefined;
      if (s.post?.distort) {
        // The distortion is a screen hook fused into the output pass; its phase is a parameter set each frame.
        if (!es.screen) throw new Error('post distort=1 needs a Zorza checkout with screen hooks');
        hazeFrame = (frame) => { es.screen!.params.phase = hazePhase(frame); };
        notes.push('distort: a screen hook (SceneOptions.screen) in the output pass, its phase set each frame by scene.screen.params');
      }
      if (s5) {
        closedParticles = bindNativeS5(es, s5);
        notes.push('particles: 20 native bursts of 5,000, closed-form vertex motion at the shared absolute time, one depth-faded alpha control');
      }
      es.envIntensity = s.ibl?.intensity ?? 0;
      if (s.ambient) notes.push('SceneOptions.ambient supplies the shared sky and ground');
      if (parity) es.clearColor.fill(0);
      es.exposure = 1;
      if (startedBackend(engine) === 'webgpu') device = dynamicDevice(es);
      if (s.post?.shared) {
        presentOptics = await createOpticalPresentation(device, navigator.gpu.getPreferredCanvasFormat(), sharedWidth, sharedHeight, s.post,
          { mode: 'infinite-reverse-z', near: s.near, far: s.far });
      }
      const churnSpec = s.churn;
      if (churnSpec) {
        const cells = new Array<Instance>(CHURN_COUNT);
        churn = bindChurn(churnSpec, {
          spawn(id, pose) {
            const cell = id % CHURN_COUNT;
            cells[cell] = es.add(churnSpec.mesh, {
              position: [pose[0], pose[1], pose[2]], scale: pose[3], quaternion: [pose[4], pose[5], pose[6], pose[7]],
            });
            return cell;
          },
          despawn: cell => cells[cell].remove(),
          isAlive: cell => cells[cell].alive,
          liveCount: () => es.instancesAlive,
        });
        notes.push('churn: Scene.add with pose, Instance.remove and Instance.alive');
      }
      if (s.instances) {
        const inst = s.instances;
        for (let i = 0; i < inst.count; i++) {
          const h = es.add(inst.mesh[i], { tint: inst.tint.subarray(i * 4, i * 4 + 4) });
          if (i === 0) instanceSlot = h.slot;
          else if (h.slot !== instanceSlot + i) throw new Error('zorza adapter: instance slots must be consecutive');
        }
        // The scene update writes the engine's own transform array: same layout, no copy.
        a.instanceTrs = es.transforms.subarray(instanceSlot * 8, (instanceSlot + inst.count) * 8);
      }
      skinWorld = null;
      jointInputs.length = 0;
      if (s.skinned) {
        const sk = s.skinned;
        let skeleton: Skeleton | null = null;
        if (legacyFk) {
          parents = sk.parents; rest = sk.restTranslation; invBind = sk.inverseBind;
          model = new Float64Array(J * 12);
        } else {
          const restRotation = new Float32Array(J * 4);
          const names = Array.from({ length: J }, (_, j) => `joint-${j}`);
          for (let j = 0; j < J; j++) restRotation[j * 4 + 3] = 1;
          skeleton = createSkeleton({
            names, parents: sk.parents, inverseBind: sk.inverseBind, restTranslation: sk.restTranslation,
            restRotation, restScale: new Float32Array(J * 3).fill(1),
          });
          skinWorld = createAnimWorld({ timings: false });
        }
        for (let c = 0; c < chars; c++) {
          let first: number;
          if (skeleton && skinWorld) {
            const inst = skinWorld.add(skeleton, { sink: es });
            first = inst.jointOffset;
            jointInputs.push(a.jointRotations.subarray(c * J * 4, (c + 1) * J * 4));
          } else {
            first = es.allocateJoints(J);
            if (c === 0) jointFirst = first;
            else if (first !== jointFirst + c * J) throw new Error('zorza adapter: joint ranges must be contiguous');
          }
          const h = es.add(sk.mesh, { jointOffset: first });
          const p = sk.placement, yaw = p[c * 4 + 3];
          h.position.set(p[c * 4], p[c * 4 + 1], p[c * 4 + 2]);
          h.quaternion.set(0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2));
        }
      }
      camera = engine.createCamera(s.fovY, s.near);
      const swaps = s.materialSwaps;
      if (swaps) {
        swapMaterials = bindMaterialSwaps(s, (i, x, y, z) => {
          const handle = es.add(swaps.mesh, { materials: [i] });
          handle.position.set(x, y, z);
          return handle;
        }, (handle, index) => handle.material = index);
      }
      if (s.post && !s.post.shared) {
        if (s.post.dof && !TIERS[engine.stats.tier as Tier].depthOfField) throw new Error('Zorza post depth of field needs the high or ultra tier');
        Object.assign(engine.post, {
          bloom: s.post.bloom ? POST_BLOOM : 0, bloomRadius: POST_BLOOM_RADIUS, dither: ditherAmount,
          depthOfField: s.post.dof, focusDistance: POST_FOCUS, aperture: POST_APERTURE, maxBlur: POST_MAX_BLUR,
        });
        notes.push(`post: bloom ${s.post.bloom}, depth of field ${s.post.dof}, dither ${ditherAmount ? 'on (dither=1)' : 'off'}`);
      }
      if (s.anchors) {
        const points = s.anchors;
        const layer = document.createElement('div');
        layer.className = 'anchor-labels';
        layer.setAttribute('aria-hidden', 'true');
        document.body.append(layer);
        const labels = createLabels(es, { container: layer });
        for (let i = 0; i < points.length; i += 3) {
          const el = document.createElement('span');
          el.textContent = String(i / 3 + 1);
          labels.add(el, { position: [points[i], points[i + 1], points[i + 2]], anchor: [0, 0] });
        }
      }
    },
    sync(frame: number, pose: CameraPose) {
      swapMaterials?.(frame);
      churn?.sync(frame);
      closedParticles?.sync(frame);
      swayFrame?.(frame);
      hazeFrame?.(frame);
      if (viewerFrame) { viewerFrame(frame); return; }
      lookAt(camera, pose.eye[0], pose.eye[1], pose.eye[2], pose.target[0], pose.target[1], pose.target[2]);
      if (instanceCount > 0) es.markMoved(instanceSlot, instanceCount);
      if (lightsMove) {
        const p = arrays.lightPositions;
        for (let i = 0; i < lightCount; i++) es.lights[i].position.set(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
      }
      if (skinWorld) {
        const instances = skinWorld.instances;
        for (let c = 0; c < instances.length; c++) {
          const inst = instances[c];
          inst.input.r.set(jointInputs[c]);
          inst.dirty = true;
        }
        skinWorld.update(1 / 60);
      } else if (chars > 0) {
        skinLegacy();
      }
    },
    render(_frame: number, now: number) {
      engine.frame(es, camera, now);
      if (presentOptics && !presentedOptics) throw new Error('Zorza engine build does not support S6 shared optics');
    },
    // For `zorzajs profile` (tools/bench/profile.ts), which records the engine's own frames.
    get debug() { return { engine }; },
    destroy() {
      presentOptics?.destroy();
      presentOptics = undefined;
      engine?.destroy?.();
    },
    async flush() {
      if (startedBackend(engine) === 'webgpu') { await device.queue.onSubmittedWorkDone(); return; }
      // WebGL 2: a one-pixel read waits for the frame's commands, as the other WebGL adapters wait.
      glContext!.readPixels(0, 0, 1, 1, glContext!.RGBA, glContext!.UNSIGNED_BYTE, new Uint8Array(4));
    },
    info(): AdapterInfo {
      const st = engine.stats;
      return {
        drawCalls: st.drawCalls, triangles: st.triangles, staticDraws: st.staticDraws, staticDrawsTotal: st.staticDrawsTotal,
        chunks: st.chunks, chunksVisible: st.chunksVisible, dynamicDraws: st.dynamicDraws, dynamicVisible: st.dynamicVisible,
        dynamicInstances: st.dynamicInstances, uploadBytes: st.uploadBytes, particles: { ...st.particles },
        gpuBufferBytes: st.bufferBytes, gpuTextureBytes: st.textureBytes, gpuTargetBytes: st.targetBytes,
        msaa: st.msaa, hdrTarget: !st.direct && !st.colorFormat.startsWith('rgba8'), colorFormat: st.colorFormat,
        toneMapping: sharedDepth !== undefined ? 'shared Neutral output' : st.direct ? 'PBR Neutral (in the material, straight into the canvas)' : 'PBR Neutral (output pass)', direct: st.direct,
        // The selected backend and its effective settings (plan-0.6.0 milestone 11: every result names them).
        backend: startedBackend(engine), skippedBackends: (engine.skippedBackends ?? []).map(f => ({ ...f })), ...(glRenderer ? { glRenderer } : {}),
        settings: {
          knobs: { ...engine.knobs }, renderWidth: st.renderWidth, renderHeight: st.renderHeight, renderScale: st.renderScale,
          post: { ...engine.post },
        },
        engineReports: engineReports.slice(),
        tier: st.tier, opaqueColor: st.opaqueColor, opaqueColorBytes: st.opaqueColorBytes,
        lightPath: es && (es as unknown as { lightCulling?: string }).lightCulling !== undefined
          ? `lightCulling ${(es as unknown as { lightCulling: string }).lightCulling} (${(es.internal as unknown as { clusters?: { mode: string } }).clusters?.mode ?? '?'})`
          : 'flat loop over every light per fragment',
        sceneBuildMs: st.sceneBuildMs, pipelines: st.pipelines, lateCompiles: st.lateCompiles, gpuErrors: st.gpuErrors,
        ...(churn ? { churn: churn.stats() } : {}),
        ...(closedParticles ? { closedFormParticles: closedParticles.work() } : {}),
        ...(chars > 0 ? { skinning: { path: skinWorld ? 'animation-world' : 'legacy-fk', jointsWritten: skinWorld?.stats.jointsWritten ?? chars * J } } : {}),
        cpuMean: { ...st.cpuMean },
        clusters: (() => {
          const c = (es?.internal as unknown as { clusters?: { used: boolean; ms: number; entries: number; overflow: number; uploadBytes: number } })?.clusters;
          return c ? { used: c.used, ms: c.ms, entries: c.entries, overflow: c.overflow, uploadBytes: c.uploadBytes } : null;
        })(),
        notes,
      };
    },
    prefetch(url: string, timings: LoadTimings) {
      // Packs are kept ≤ 16 MiB (ARCHITECTURE §8), so the content arrives as several packs,
      // streamed and decoded in parallel (no device needed) while createEngine compiles pipelines.
      prefetched = Promise.all(url.split(',').map(async u => (await fetchPackStream(u)).content()))
        .then(c => { timings.fetched = performance.now(); return c; });
    },
    async load(url: string, timings: LoadTimings, loaded: LoadedScene) {
      const show = await adapter.stageLoad!(url, timings, loaded);
      show();
      notes.push('envIntensity 0: the environment cube is skipped');
    },
    async stageLoad(url: string, timings: LoadTimings, loaded: LoadedScene) {
      const contents = await (prefetched ?? Promise.all(url.split(',').map(async u => (await fetchPackStream(u)).content())));
      timings.fetched ??= performance.now();
      const meshes: MeshDesc[] = [], textures: TextureDesc[] = [], materials: MaterialDesc[] = [];
      const statics: StaticInstanceDesc[] = [];
      for (const pc of contents) {
        const meshBase = meshes.length, texBase = textures.length, matBase = materials.length;
        textures.push(...pc.textures);
        for (const m of pc.materials) {
          const shift = (t: number | undefined): number | undefined => (t === undefined ? undefined : t + texBase);
          materials.push({ ...m, colorTexture: shift(m.colorTexture), normalTexture: shift(m.normalTexture), ormTexture: shift(m.ormTexture), emissiveTexture: shift(m.emissiveTexture),
            glass: m.glass && { ...m.glass, transmissionTexture: shift(m.glass.transmissionTexture), thicknessTexture: shift(m.glass.thicknessTexture) } });
        }
        for (const m of pc.meshes) meshes.push({ ...m, submeshes: m.submeshes.map(sm => ({ ...sm, material: sm.material + matBase })) });
        for (const name of pc.models.keys()) for (const st of placeModel(pc, name, [0, 0, 0])) statics.push({ ...st, mesh: st.mesh + meshBase });
      }
      const lights = loaded.lights.map(l => pointLight(l.position, l.light.color, l.light.intensity, l.light.range));
      const content: SceneContent = { meshes, textures, materials, statics, lights };
      timings.parsed = performance.now();
      const next = await engine.createScene(content, { dynamicCapacity: 1, maxLights: lights.length, mergeStatics });
      next.envIntensity = 0;
      if (parity || streaming) next.clearColor.fill(0);
      const nextCamera = engine.createCamera(loaded.fovY, loaded.near);
      timings.uploaded = performance.now();
      return () => {
        es = next;
        if (startedBackend(engine) === 'webgpu') device = dynamicDevice(es);
        camera = nextCamera;
        lightCount = 0;
      };
    },
  };

  // Forward kinematics into the engine's joint array: model[j] = model[parent] · T(rest) · R(q),
  // skin[j] = model[j] · inverseBind[j], written as three rows of a 3×4.
  function skinLegacy(): void {
    const q = arrays.jointRotations, out = es.joints;
    for (let c = 0; c < chars; c++) {
      for (let j = 0; j < J; j++) {
        const qo = (c * J + j) * 4;
        const x = q[qo], y = q[qo + 1], z = q[qo + 2], w = q[qo + 3];
        const x2 = x + x, y2 = y + y, z2 = z + z;
        const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
        // local 3×4 rows
        const l00 = 1 - (yy + zz), l01 = xy - wz, l02 = xz + wy, l03 = rest[j * 3];
        const l10 = xy + wz, l11 = 1 - (xx + zz), l12 = yz - wx, l13 = rest[j * 3 + 1];
        const l20 = xz - wy, l21 = yz + wx, l22 = 1 - (xx + yy), l23 = rest[j * 3 + 2];
        const m = j * 12, p = parents[j];
        if (p < 0) {
          model[m] = l00; model[m + 1] = l01; model[m + 2] = l02; model[m + 3] = l03;
          model[m + 4] = l10; model[m + 5] = l11; model[m + 6] = l12; model[m + 7] = l13;
          model[m + 8] = l20; model[m + 9] = l21; model[m + 10] = l22; model[m + 11] = l23;
        } else {
          const a = p * 12;
          for (let r = 0; r < 3; r++) {
            const a0 = model[a + r * 4], a1 = model[a + r * 4 + 1], a2 = model[a + r * 4 + 2], a3 = model[a + r * 4 + 3];
            model[m + r * 4] = a0 * l00 + a1 * l10 + a2 * l20;
            model[m + r * 4 + 1] = a0 * l01 + a1 * l11 + a2 * l21;
            model[m + r * 4 + 2] = a0 * l02 + a1 * l12 + a2 * l22;
            model[m + r * 4 + 3] = a0 * l03 + a1 * l13 + a2 * l23 + a3;
          }
        }
        // skin = model · invBind (invBind column-major mat4)
        const ib = j * 16, o = (jointFirst + c * J + j) * 12;
        for (let r = 0; r < 3; r++) {
          const a0 = model[m + r * 4], a1 = model[m + r * 4 + 1], a2 = model[m + r * 4 + 2], a3 = model[m + r * 4 + 3];
          out[o + r * 4] = a0 * invBind[ib] + a1 * invBind[ib + 1] + a2 * invBind[ib + 2];
          out[o + r * 4 + 1] = a0 * invBind[ib + 4] + a1 * invBind[ib + 5] + a2 * invBind[ib + 6];
          out[o + r * 4 + 2] = a0 * invBind[ib + 8] + a1 * invBind[ib + 9] + a2 * invBind[ib + 10];
          out[o + r * 4 + 3] = a0 * invBind[ib + 12] + a1 * invBind[ib + 13] + a2 * invBind[ib + 14] + a3;
        }
      }
    }
    es.markJoints(jointFirst, chars * J);
  }

  return adapter;
}
