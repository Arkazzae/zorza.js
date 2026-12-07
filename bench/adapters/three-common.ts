// three.js adapter, shared by the WebGPURenderer (three-webgpu.ts) and the
// classic WebGLRenderer (three-webgl.ts) entries; each entry passes its own
// THREE namespace. Used the way three's documentation and examples recommend
// for performance:
//   statics    merged per 16 m chunk × material (BufferGeometry merge, the
//              documented practice for static content), matrixAutoUpdate off,
//              three's per-object frustum culling on (default);
//   instances  InstancedMesh per mesh, DynamicDrawUsage, instanceColor, the
//              neutral TRS converted into instanceMatrix with a tight inline
//              compose (no Object3D / setMatrixAt per instance); frustumCulled
//              off because each InstancedMesh spans the whole scene;
//   skinned    one SkinnedMesh + Skeleton per character, shared geometry and
//              material, bones driven through bone.quaternion (what
//              AnimationMixer writes too); three does the hierarchy and bone
//              matrices in render();
//   lights     PointLight with decay 2 and distance = range (the same falloff
//              as zorza); WebGPU: ClusteredLighting addon for many lights;
//   particles  (WebGPU only) simulated on the CPU every frame, the usual three
//              way (three has no particle system): a ring of spawn records per
//              fountain, every live particle's position, size and colour
//              written into two instanced attributes, drawn as one instanced
//              Sprite (Sprite.count) with a SpriteNodeMaterial reading them.
// Colour: NeutralToneMapping (Khronos PBR Neutral), sRGB output, MSAA 4×
// (antialias: true), anisotropy 8, no environment, no shadows.

import { bindThreeGlLights } from './three-gl-lights.ts';
import { bindMaterialSwaps } from '../shared/material-swaps.ts';
import { createMatrixLabels } from '../shared/anchor-labels.ts';
import { addThreeHemisphere, addThreeSky } from '../shared/adapt-lighting.ts';
import { describeFog } from '../quality/fog.ts';
import type { Adapter, AdapterInfo, AdapterOptions, LoadTimings } from '../harness/adapter.ts';
import type { CameraPose, FrameArrays, MeshData, ParticleSet, Scene } from '../shared/types.ts';
import { mergeStatics } from '../shared/merge.ts';
import { trsToMat4 } from '../shared/math.ts';
import { bindChurn, CHURN_COUNT, packedChurn } from '../shared/churn.ts';
import { bindThreeS5 } from './three-s5.ts';
import { bindThreeSway, type ThreeSway } from './three-sway.ts';
import { createRng } from '../shared/rng.ts';
import { fetchGlb, type LoadedScene } from '../shared/load-scene.ts';
import type { ShadowLighting } from '../shared/shadow-lighting.ts';
import type { PostEffects } from '../shared/post-scene.ts';

export interface ThreePost {
  render(): void;
  destroy(): void;
  /** Sets what follows the frame index (the S6 distortion's phase). */
  sync?(frame: number): void;
}

export interface ThreeExtras {
  ClusteredLighting?: any;
  CSM?: any;
  CSMShadowNode?: any;
  GLTFLoader: any;
  makePost(renderer: any, scene: any, camera: any, width: number, height: number, effects: PostEffects): ThreePost | Promise<ThreePost>;
}

/** Seconds of particle time per rendered frame (the harness's 60 frames per simulated second). */
const PARTICLE_DT = 1 / 60;

/**
 * CPU particles for scene particles100k: per fountain a ring of spawn records (birth time, life, start velocity), in
 * spawn order; every frame spawns at the rate (an exact time schedule, so a frame's particles are spread over its
 * interval), drops the records older than the longest life, and writes each live particle (closed-form ballistic
 * position, size and colour linear over its life) compacted into the instanced attributes. Allocation-free per frame.
 */
interface CpuParticles {
  readonly set: ParticleSet;
  readonly capacity: number;
  readonly birth: Float64Array[];
  readonly life: Float32Array[];
  readonly vel: Float32Array[];
  readonly head: Int32Array;
  readonly tail: Int32Array;
  readonly next: Float64Array;
  readonly rng: (() => number)[];
  readonly spreadSpan: number;
  /** Instanced attributes: xyz + size, and linear RGBA (straight alpha). */
  readonly posSize: any;
  readonly color: any;
  readonly sprite: any;
  time: number;
  alive: number;
}

function stepParticles(p: CpuParticles): void {
  const s = p.set, C = p.capacity;
  const t = (p.time += PARTICLE_DT);
  const interval = 1 / s.rate;
  const lifeMin = s.life[0], lifeSpan = s.life[1] - s.life[0], lifeMax = s.life[1];
  const speedMin = s.speed[0], speedSpan = s.speed[1] - s.speed[0];
  const gx = 0.5 * s.gravity[0], gy = 0.5 * s.gravity[1], gz = 0.5 * s.gravity[2];
  const size0 = s.size[0], sizeD = s.size[1] - s.size[0];
  const c0 = s.colorStart, c1 = s.colorEnd;
  const r0 = c0[0], g0 = c0[1], b0 = c0[2], a0 = c0[3];
  const rD = c1[0] - r0, gD = c1[1] - g0, bD = c1[2] - b0, aD = c1[3] - a0;
  const out = p.posSize.array as Float32Array, col = p.color.array as Float32Array;
  let n = 0;
  for (let f = 0; f < s.count; f++) {
    const birth = p.birth[f], life = p.life[f], vel = p.vel[f], rng = p.rng[f];
    let head = p.head[f], tail = p.tail[f], next = p.next[f];
    // Spawn: the particles due since the last frame, each at its own time on the schedule.
    while (next <= t) {
      if (head - tail >= C) tail++; // full ring: the oldest record goes (the capacity's margin keeps this from happening)
      const i = head % C;
      head++;
      birth[i] = next;
      life[i] = lifeMin + lifeSpan * rng();
      const ct = 1 - rng() * p.spreadSpan, st = Math.sqrt(Math.max(0, 1 - ct * ct)), phi = 6.283185307179586 * rng();
      const speed = speedMin + speedSpan * rng();
      vel[i * 3] = st * Math.cos(phi) * speed; vel[i * 3 + 1] = ct * speed; vel[i * 3 + 2] = st * Math.sin(phi) * speed;
      next += interval;
    }
    // Records older than the longest life are dead whatever their own life was.
    while (tail < head && t - birth[tail % C] >= lifeMax) tail++;
    p.head[f] = head; p.tail[f] = tail; p.next[f] = next;
    const px = s.positions[f * 3], py = s.positions[f * 3 + 1], pz = s.positions[f * 3 + 2];
    let i = tail % C;
    for (let k = tail; k < head; k++) {
      const age = t - birth[i], L = life[i];
      if (age < L) {
        const u = age / L, h = age * age, v = i * 3, o = n * 4;
        out[o] = px + vel[v] * age + gx * h;
        out[o + 1] = py + vel[v + 1] * age + gy * h;
        out[o + 2] = pz + vel[v + 2] * age + gz * h;
        out[o + 3] = size0 + sizeD * u;
        col[o] = r0 + rD * u; col[o + 1] = g0 + gD * u; col[o + 2] = b0 + bD * u; col[o + 3] = a0 + aD * u;
        n++;
      }
      if (++i === C) i = 0;
    }
  }
  p.alive = n;
  p.sprite.count = n;
  p.posSize.clearUpdateRanges(); p.posSize.addUpdateRange(0, n * 4); p.posSize.needsUpdate = true;
  p.color.clearUpdateRanges(); p.color.addUpdateRange(0, n * 4); p.color.needsUpdate = true;
}

export function createThreeAdapter(THREE: any, backend: 'webgpu' | 'webgl2', extras: ThreeExtras): Adapter {
  let renderer: any;
  let scene3: any;
  let camera: any;
  let renderPost: ThreePost | null = null;
  let sharedOptics = false;
  let drawLabels: (() => void) | undefined;
  let swapMaterials: ((frame: number) => void) | undefined;
  let churn: ReturnType<typeof bindChurn> | undefined;
  let closedParticles: ReturnType<typeof bindThreeS5> | undefined;
  let sway: ThreeSway | undefined;
  let arrays: FrameArrays;
  let instanced: { mesh: any; first: number; count: number; array: Float32Array }[] = [];
  let bones: any[] = [];
  let chars = 0, J = 0;
  let lights: any[] = [];
  let lightsMove = false;
  let updateLightTiles: ((positions: Float32Array) => void) | undefined;
  let particles: CpuParticles | null = null;
  const notes: string[] = [];
  let merge = true;
  let batchStatics = false;
  let ktx2 = false;
  let width = 0, height = 0;
  let prefetched: Promise<ArrayBuffer> | null = null;
  let updateShadowCamera: (() => void) | null = null;

  const geometryOf = (positions: Float32Array, normals: Float32Array, uvs: Float32Array, indices: Uint16Array | Uint32Array): any => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    g.setIndex(new THREE.BufferAttribute(indices, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  };
  const meshGeometry = (m: MeshData): any => geometryOf(m.positions, m.normals, m.uvs, m.indices);

  function addStaticMesh(mesh: any, s: Scene, material: number): void {
    if (s.shadowLighting?.enabled) {
      mesh.castShadow = material !== s.shadowLighting.groundMaterial;
      mesh.receiveShadow = true;
    }
    scene3.add(mesh);
  }

  function addShadowLights(spec: ShadowLighting, materials: readonly any[]): void {
    const { sun, spots, enabled, cascades, distance, resolution, split } = spec;
    const color = (rgb: readonly [number, number, number]): any => new THREE.Color().setRGB(...rgb);
    const configure = (light: any): void => {
      light.castShadow = enabled;
      if (!enabled) return;
      light.shadow.mapSize.set(resolution, resolution);
      light.shadow.bias = -0.00004;
      light.shadow.normalBias = 0.04;
    };
    const splitCascade = (count: number, near: number, far: number, breaks: number[]): void => {
      for (let i = 1; i < count; i++) {
        const fraction = i / count;
        const uniform = near + (far - near) * fraction;
        const logarithmic = near * (far / near) ** fraction;
        breaks.push(((1 - split) * uniform + split * logarithmic) / far);
      }
      breaks.push(1);
    };
    const direction = new THREE.Vector3(...sun.direction);
    if (enabled && backend === 'webgl2') {
      const csm = new extras.CSM({
        camera, parent: scene3, cascades, maxFar: distance, mode: 'custom', customSplitsCallback: splitCascade,
        lightDirection: direction, lightIntensity: sun.intensity, shadowMapSize: resolution, shadowBias: -0.00004,
      });
      for (const light of csm.lights) { light.color.copy(color(sun.color)); configure(light); }
      for (const material of materials) csm.setupMaterial(material);
      updateShadowCamera = () => { camera.updateMatrixWorld(); csm.update(); };
    } else {
      const light = new THREE.DirectionalLight(color(sun.color), sun.intensity);
      light.position.copy(direction).multiplyScalar(-1);
      configure(light);
      if (enabled) light.shadow.shadowNode = new extras.CSMShadowNode(light, { cascades, maxFar: distance, mode: 'custom', customSplitsCallback: splitCascade });
      scene3.add(light, light.target);
    }
    for (const spot of spots) {
      const light = new THREE.SpotLight(color(spot.color), spot.intensity, spot.range, spot.outer, 1 - spot.inner / spot.outer, 2);
      light.position.set(...spot.position);
      light.target.position.set(...spot.direction).add(light.position);
      configure(light);
      light.shadow.camera.near = 0.1;
      scene3.add(light, light.target);
    }
    renderer.shadowMap.enabled = enabled;
    renderer.shadowMap.type = THREE.PCFShadowMap;
  }

  function addBatchedStatics(s: Scene, materials: readonly any[]): void {
    type Geometry = Pick<MeshData, 'positions' | 'normals' | 'uvs' | 'indices'>;
    const groups = new Map<number, { geometry: Geometry; trsOffset?: number }[]>();
    const add = (material: number, geometry: Geometry, trsOffset?: number): void => {
      const entries = groups.get(material);
      if (entries) entries.push({ geometry, trsOffset });
      else groups.set(material, [{ geometry, trsOffset }]);
    };
    if (merge) {
      for (const chunk of mergeStatics(s)) add(chunk.material, chunk);
    } else {
      for (let i = 0; i < s.statics.count; i++) add(s.statics.material[i], s.meshes[s.statics.mesh[i]], i * 8);
    }

    const matrix = new THREE.Matrix4(), position = new THREE.Vector3(), scale = new THREE.Vector3(), rotation = new THREE.Quaternion();
    const trs = s.statics.trs;
    for (const [material, entries] of groups) {
      const shapes = [...new Set(entries.map(entry => entry.geometry))];
      const vertices = shapes.reduce((count, shape) => count + shape.positions.length / 3, 0);
      const indices = shapes.reduce((count, shape) => count + shape.indices.length, 0);
      const mesh = new THREE.BatchedMesh(entries.length, vertices, indices, materials[material]);
      mesh.matrixAutoUpdate = false;
      const geometryIds = new Map<Geometry, number>();
      for (const shape of shapes) {
        const geometry = geometryOf(shape.positions, shape.normals, shape.uvs, shape.indices);
        geometryIds.set(shape, mesh.addGeometry(geometry));
        geometry.dispose();
      }
      for (const { geometry, trsOffset: o } of entries) {
        const id = mesh.addInstance(geometryIds.get(geometry)!);
        if (o !== undefined) {
          position.set(trs[o], trs[o + 1], trs[o + 2]);
          scale.setScalar(trs[o + 3]);
          rotation.set(trs[o + 4], trs[o + 5], trs[o + 6], trs[o + 7]);
          mesh.setMatrixAt(id, matrix.compose(position, rotation, scale));
        }
      }
      mesh.computeBoundingSphere();
      addStaticMesh(mesh, s, material);
    }
    notes.push(merge
      ? 'one BatchedMesh per material, with the original merged chunks and per-chunk culling'
      : 'one BatchedMesh per material, sharing the unmerged geometry with per-instance culling');
  }

  function makeCamera(fovY: number, near: number, far: number): any {
    return new THREE.PerspectiveCamera((fovY * 180) / Math.PI, width / height, near, far);
  }
  function setupCamera(fovY: number, near: number, far: number): void {
    camera = makeCamera(fovY, near, far);
  }

  const adapter: Adapter & { debug: unknown } = {
    get debug() { return { renderer, scene: scene3, camera, THREE }; },
    id: `three-${backend === 'webgpu' ? 'webgpu' : 'webgl'}`, version: THREE.REVISION, backend,
    async init(canvas: HTMLCanvasElement, o: AdapterOptions) {
      width = o.width; height = o.height;
      merge = o.params.get('merge') !== '0';
      batchStatics = backend === 'webgpu' && o.params.get('batch') === '1';
      ktx2 = o.params.has('ktx2');
      if (backend === 'webgpu') {
        renderer = new THREE.WebGPURenderer({ canvas, antialias: true, powerPreference: 'high-performance', trackTimestamp: false });
        await renderer.init();
        if (!renderer.backend.isWebGPUBackend) throw new Error('three: WebGPURenderer fell back to its WebGL2 backend');
        notes.push('WebGPURenderer: renders into a half-float MSAA framebuffer target, then an output pass (tone mapping + sRGB) — the same structure as zorza');
      } else {
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
        renderer.debug.checkShaderErrors = false;
        notes.push('WebGLRenderer with antialiasing enabled');
      }
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      renderer.toneMapping = THREE.NeutralToneMapping;
      renderer.toneMappingExposure = 1;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setClearColor(0x000000, 1);
    },
    async build(s: Scene, a: FrameArrays) {
      renderPost?.destroy();
      renderPost = null;
      sharedOptics = false;
      arrays = a;
      scene3 = new THREE.Scene();
      updateShadowCamera = null;
      if (s.fog) {
        scene3.fog = new THREE.FogExp2(new THREE.Color().setRGB(...s.fog.color, THREE.LinearSRGBColorSpace), s.fog.density);
        notes.push(describeFog(s.fog));
      }
      if (s.ibl) {
        await addThreeSky(THREE, scene3, s.ibl);
        notes.push('IBL: shared HDR panorama baked once during setup');
      }
      if (s.ambient) addThreeHemisphere(THREE, scene3, s.ambient);
      const textures = s.textures.map(t => {
        const tex = new THREE.DataTexture(t.pixels, t.width, t.height, THREE.RGBAFormat, THREE.UnsignedByteType);
        tex.colorSpace = t.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.generateMipmaps = true;
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.anisotropy = 8; tex.flipY = false;
        tex.needsUpdate = true;
        return tex;
      });
      const materials = s.materials.map(m => new THREE.MeshStandardMaterial({
        color: new THREE.Color().setRGB(m.color[0], m.color[1], m.color[2], THREE.LinearSRGBColorSpace),
        roughness: m.roughness, metalness: m.metallic, map: m.map !== undefined ? textures[m.map] : null,
        transparent: m.alpha?.mode === 'blend', depthWrite: m.alpha?.mode !== 'blend',
        opacity: m.alpha?.mode === 'blend' ? m.alpha.opacity : 1, alphaTest: m.alpha?.mode === 'mask' ? m.alpha.cutoff : 0,
        ...(m.emissive ? { emissive: new THREE.Color().setRGB(...m.emissive, THREE.LinearSRGBColorSpace) } : {}),
      }));
      if (s.fog && backend === 'webgl2') {
        // WebGLRenderer normally blends fog in display space. Use its own exp² factor in
        // linear lighting space, then run its normal Neutral tone map and sRGB conversion.
        const linearFog = { value: scene3.fog.color };
        const fogChunk = THREE.ShaderChunk.fog_fragment.replace(/\bfogColor\b/g, 'benchLinearFog');
        for (const mat of materials) mat.onBeforeCompile = (shader: { uniforms: Record<string, unknown>; fragmentShader: string }) => {
          shader.uniforms.benchLinearFog = linearFog;
          shader.fragmentShader = 'uniform vec3 benchLinearFog;\n' + shader.fragmentShader
            .replace('#include <fog_fragment>', '')
            .replace('#include <tonemapping_fragment>', fogChunk + '\n#include <tonemapping_fragment>');
        };
        notes.push('WebGL exp² fog mixes in linear RGB before tone mapping, matching the WebGPU scene');
      }
      // Statics.
      if (batchStatics) {
        addBatchedStatics(s, materials);
      } else if (merge) {
        for (const g of mergeStatics(s)) {
          const mesh = new THREE.Mesh(geometryOf(g.positions, g.normals, g.uvs, g.indices), materials[g.material]);
          mesh.matrixAutoUpdate = false; mesh.updateMatrix();
          addStaticMesh(mesh, s, g.material);
        }
        notes.push('statics merged per 16 m chunk × material (same grouping as zorza), per-mesh frustum culling');
      } else {
        const geos = new Map<number, any>();
        for (let i = 0; i < s.statics.count; i++) {
          const mi = s.statics.mesh[i];
          if (!geos.has(mi)) geos.set(mi, meshGeometry(s.meshes[mi]));
          const mesh = new THREE.Mesh(geos.get(mi), materials[s.statics.material[i]]);
          const t = s.statics.trs, o = i * 8;
          mesh.position.set(t[o], t[o + 1], t[o + 2]); mesh.scale.setScalar(t[o + 3]); mesh.quaternion.set(t[o + 4], t[o + 5], t[o + 6], t[o + 7]);
          mesh.matrixAutoUpdate = false; mesh.updateMatrix();
          addStaticMesh(mesh, s, s.statics.material[i]);
        }
        notes.push('merge=0: one Mesh per static, matrixAutoUpdate off');
      }
      // Instances: one InstancedMesh per mesh, contiguous ranges of the neutral arrays.
      instanced = [];
      if (s.churn) {
        const mesh = new THREE.InstancedMesh(meshGeometry(s.meshes[s.churn.mesh]), materials[s.churn.material], CHURN_COUNT);
        mesh.frustumCulled = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        scene3.add(mesh);
        churn = bindChurn(s.churn, packedChurn(mesh.instanceMatrix.array, () => mesh.count, count => { mesh.count = count; }, (first, count) => {
          mesh.instanceMatrix.addUpdateRange(first * 16, count * 16);
          mesh.instanceMatrix.needsUpdate = true;
        }));
        notes.push('churn: handle-indexed live rows, compacted InstancedMesh draw count and updated matrix range');
      }
      if (s.instances) {
        const inst = s.instances;
        let i = 0;
        while (i < inst.count) {
          const m = inst.mesh[i];
          let n = 0;
          while (i + n < inst.count && inst.mesh[i + n] === m) n++;
          const im = new THREE.InstancedMesh(meshGeometry(s.meshes[m]), materials[inst.materialOfMesh[m]], n);
          im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
          const colors = new Float32Array(n * 3);
          for (let k = 0; k < n; k++) { colors[k * 3] = inst.tint[(i + k) * 4]; colors[k * 3 + 1] = inst.tint[(i + k) * 4 + 1]; colors[k * 3 + 2] = inst.tint[(i + k) * 4 + 2]; }
          im.instanceColor = new THREE.InstancedBufferAttribute(colors, 3);
          im.frustumCulled = false;
          scene3.add(im);
          instanced.push({ mesh: im, first: i, count: n, array: im.instanceMatrix.array });
          i += n;
        }
        notes.push('InstancedMesh per mesh (4 draws), whole instance buffer re-uploaded every frame, no per-instance culling (frustumCulled off: each spans the scene)');
      }
      // Skinned characters.
      bones = [];
      if (s.skinned) {
        const sk = s.skinned;
        chars = sk.count; J = sk.jointCount;
        const m = s.meshes[sk.mesh];
        const geo = meshGeometry(m);
        geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(Uint16Array.from(m.joints!), 4));
        geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(m.weights!, 4));
        const mat = materials[sk.material];
        for (let c = 0; c < chars; c++) {
          const list: any[] = [];
          for (let j = 0; j < J; j++) {
            const bone = new THREE.Bone();
            bone.position.set(sk.restTranslation[j * 3], sk.restTranslation[j * 3 + 1], sk.restTranslation[j * 3 + 2]);
            if (sk.parents[j] >= 0) list[sk.parents[j]].add(bone);
            list.push(bone);
          }
          const mesh = new THREE.SkinnedMesh(geo, mat);
          const p = sk.placement;
          mesh.position.set(p[c * 4], p[c * 4 + 1], p[c * 4 + 2]);
          mesh.rotation.y = p[c * 4 + 3];
          mesh.add(list[0]);
          mesh.updateMatrixWorld(true);
          mesh.bind(new THREE.Skeleton(list));
          scene3.add(mesh);
          bones.push(...list);
        }
        notes.push('SkinnedMesh + Skeleton per character (200 draws); hierarchy and bone matrices computed by three in render()');
      }
      // Lights.
      lights = [];
      lightsMove = s.lightsMove;
      setupCamera(s.fovY, s.near, s.far);
      if (backend === 'webgl2' && s.name === 'lights500') {
        updateLightTiles = bindThreeGlLights(THREE, scene3, camera, materials, s.lights);
        updateLightTiles(s.lightPositions);
        notes.push('500 point lights in float textures, binned by XZ tile; standard WebGLRenderer physical lighting');
      } else {
        for (let i = 0; i < s.lights.length; i++) {
          const l = s.lights[i];
          const pl = new THREE.PointLight(new THREE.Color().setRGB(l.color[0], l.color[1], l.color[2], THREE.LinearSRGBColorSpace), l.intensity, l.range, 2);
          pl.position.set(s.lightPositions[i * 3], s.lightPositions[i * 3 + 1], s.lightPositions[i * 3 + 2]);
          scene3.add(pl);
          lights.push(pl);
        }
      }
      if (s.lights.length > 16 && backend === 'webgpu' && extras.ClusteredLighting) {
        renderer.lighting = new extras.ClusteredLighting(1024, 32, 24, 128);
        notes.push('ClusteredLighting addon (Forward+ clustered, 32 px tiles × 24 depth slices, up to 128 lights per cluster)');
      } else if (s.lights.length > 16 && !updateLightTiles) {
        notes.push('no many-light path in WebGLRenderer: every light is a uniform in every shader (forward, unrolled)');
      }
      // Particles: CPU simulation into two instanced attributes, one instanced Sprite (WebGPURenderer only).
      particles = null;
      if (s.particles) {
        if (backend !== 'webgpu') {
          throw new Error('three-webgl adapter: scene particles100k is not supported (instanced Sprite.count and SpriteNodeMaterial are WebGPURenderer-only; the WebGLRenderer would need a custom ShaderMaterial)');
        }
        const ps = s.particles, TSL = THREE.TSL;
        const cap = ps.capacity, total = ps.count * cap;
        const t = ps.sprite;
        const dot = new THREE.DataTexture(t.pixels, t.width, t.height, THREE.RGBAFormat, THREE.UnsignedByteType);
        dot.colorSpace = t.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        dot.magFilter = THREE.LinearFilter; dot.minFilter = THREE.LinearMipmapLinearFilter; dot.generateMipmaps = true;
        dot.wrapS = dot.wrapT = THREE.ClampToEdgeWrapping; dot.flipY = false;
        dot.needsUpdate = true;
        const posSize = new THREE.InstancedBufferAttribute(new Float32Array(total * 4), 4);
        posSize.setUsage(THREE.DynamicDrawUsage);
        const color = new THREE.InstancedBufferAttribute(new Float32Array(total * 4), 4);
        color.setUsage(THREE.DynamicDrawUsage);
        const material = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending });
        const at = TSL.instancedDynamicBufferAttribute(posSize);
        material.positionNode = at.xyz;
        material.scaleNode = at.w;
        material.colorNode = TSL.texture(dot).mul(TSL.instancedDynamicBufferAttribute(color));
        const sprite = new THREE.Sprite(material);
        sprite.frustumCulled = false; // the instances are spread over the scene; the sprite's own position means nothing
        sprite.count = 0;
        scene3.add(sprite);
        particles = {
          set: ps, capacity: cap,
          birth: Array.from({ length: ps.count }, () => new Float64Array(cap)),
          life: Array.from({ length: ps.count }, () => new Float32Array(cap)),
          vel: Array.from({ length: ps.count }, () => new Float32Array(cap * 3)),
          head: new Int32Array(ps.count), tail: new Int32Array(ps.count), next: new Float64Array(ps.count),
          rng: Array.from({ length: ps.count }, (_, f) => createRng(0x5eed + f)),
          spreadSpan: 1 - Math.cos(ps.spread),
          posSize, color, sprite, time: 0, alive: 0,
        };
        notes.push('particles: CPU-simulated every frame in sync (spawn on the rate schedule into a ring per fountain, closed-form ballistic position, size and colour lerp, live particles written compacted), counted as engine CPU; two instanced vec4 attributes (position+size, RGBA) uploaded with addUpdateRange over the live part; one instanced Sprite (count = live) with SpriteNodeMaterial, additive, depthWrite off, the RGBA8 dot texture');
      }
      const swaps = s.materialSwaps;
      if (swaps) {
        const geometry = meshGeometry(s.meshes[swaps.mesh]);
        swapMaterials = bindMaterialSwaps(s, (i, x, y, z) => {
          const mesh = new THREE.Mesh(geometry, materials[i]);
          mesh.position.set(x, y, z);
          scene3.add(mesh);
          return mesh;
        }, (mesh, index) => { mesh.material = materials[index]; });
      }
      if (s.shadowLighting) addShadowLights(s.shadowLighting, materials);
      if (s.sway) {
        sway = bindThreeSway(THREE, scene3, s, meshGeometry(s.meshes[s.sway.mesh]), materials[s.sway.material], backend === 'webgpu');
        notes.push(sway.note);
      }
      if (s.closedFormParticles) {
        closedParticles = bindThreeS5(THREE, scene3, camera, renderer, s.closedFormParticles, backend === 'webgpu', width, height);
        notes.push('particles: 20 instanced plume draws and one soft control, closed-form vertex motion, linear HDR composition');
      }
      const linearBlend = s.closedFormParticles || (backend === 'webgl2' && s.materials.some(m => m.alpha?.mode === 'blend'));
      if (s.post?.distort && backend !== 'webgpu') throw new Error('post distort=1 runs on the WebGPU adapters only');
      if (s.post?.shared || s.post?.bloom || s.post?.dof || s.post?.distort || linearBlend) {
        const effects = s.post ?? { bloom: false, dof: false };
        sharedOptics = effects.shared === true;
        renderPost = await extras.makePost(renderer, scene3, camera, width, height, effects);
        const path = effects.shared ? 'shared optics, single-sample HDR' : backend === 'webgpu' ? 'HDR RenderPipeline' : 'HDR EffectComposer';
        notes.push(`${path} with final Neutral output, bloom ${effects.bloom}, depth of field ${effects.dof}${effects.distort ? ', the distortion a texture node sampling the 4× MSAA scene pass at the shifted uv' : ''}`);
      }
      if (s.anchors) {
        const matrix = new THREE.Matrix4();
        drawLabels = createMatrixLabels(s.anchors, width, height, s.near, () => matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements);
      }
    },
    sync(frame: number, pose: CameraPose) {
      swapMaterials?.(frame);
      churn?.sync(frame);
      closedParticles?.sync(frame);
      sway?.sync(frame);
      renderPost?.sync?.(frame);
      camera.position.set(pose.eye[0], pose.eye[1], pose.eye[2]);
      camera.lookAt(pose.target[0], pose.target[1], pose.target[2]);
      updateShadowCamera?.();
      if (instanced.length) {
        const src = arrays.instanceTrs;
        for (let k = 0; k < instanced.length; k++) {
          const g = instanced[k], dst = g.array;
          for (let i = 0; i < g.count; i++) trsToMat4(src, (g.first + i) * 8, dst, i * 16);
          g.mesh.instanceMatrix.needsUpdate = true;
        }
      }
      if (chars) {
        const q = arrays.jointRotations;
        for (let b = 0; b < bones.length; b++) bones[b].quaternion.set(q[b * 4], q[b * 4 + 1], q[b * 4 + 2], q[b * 4 + 3]);
      }
      if (lightsMove) {
        const p = arrays.lightPositions;
        updateLightTiles?.(p);
        for (let i = 0; i < lights.length; i++) lights[i].position.set(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
      }
      // One frame of particle time per call (an own clock, not the frame index: renderAt repeats a frame late).
      if (particles) stepParticles(particles);
    },
    render() {
      closedParticles?.renderDepth?.();
      if (renderPost) renderPost.render();
      else renderer.render(scene3, camera);
      drawLabels?.();
    },
    destroy() {
      renderPost?.destroy();
      renderPost = null;
      renderer?.dispose();
      renderer = null;
    },
    async flush() {
      if (backend === 'webgpu') await renderer.backend.device.queue.onSubmittedWorkDone();
      else {
        const gl = renderer.getContext();
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      }
    },
    info(): AdapterInfo {
      const r = renderer?.info?.render ?? {};
      return {
        drawCalls: r.drawCalls ?? r.calls, triangles: r.triangles,
        msaa: sharedOptics ? 1 : 4, hdrTarget: backend === 'webgpu' || renderPost !== null, toneMapping: 'NeutralToneMapping (PBR Neutral)',
        lightPath: updateLightTiles ? 'WebGL2 world-space tiles (all 500 lights)' : extras.ClusteredLighting && renderer?.lighting instanceof extras.ClusteredLighting ? 'ClusteredLighting (Forward+ clusters)' : 'forward, all lights per shader',
        geometries: renderer?.info?.memory?.geometries, textures: renderer?.info?.memory?.textures,
        ...(churn ? { churn: churn.stats() } : {}),
        ...(closedParticles ? { closedFormParticles: closedParticles.work() } : {}),
        ...(particles ? { particles: { alive: particles.alive, time: particles.time, uploadBytes: particles.alive * 32 } } : {}),
        notes,
      };
    },
    prefetch(url: string, timings: LoadTimings) {
      prefetched = fetchGlb(url).then(b => { timings.fetched = performance.now(); return b; });
    },
    async load(url: string, timings: LoadTimings, content: LoadedScene) {
      const show = await adapter.stageLoad!(url, timings, content);
      show();
      arrays = { instanceTrs: new Float32Array(0), jointRotations: new Float32Array(0), lightPositions: new Float32Array(0) };
      notes.push('GLTFLoader (images decoded with createImageBitmap), compileAsync before the first frame; textures upload on first render');
    },
    async stageLoad(url: string, timings: LoadTimings, content: LoadedScene) {
      const next = new THREE.Scene();
      const buffer = await (prefetched ?? fetchGlb(url));
      timings.fetched ??= performance.now();
      const loader = new extras.GLTFLoader();
      const decoder = ktx2 ? new (await import('three/addons/loaders/KTX2Loader.js')).KTX2Loader()
        .setTranscoderPath('/bench/decoders/basis/').detectSupport(renderer) : null;
      if (decoder) loader.setKTX2Loader(decoder);
      const gltf = await loader.parseAsync(buffer, url.slice(0, url.lastIndexOf('/') + 1)).finally(() => decoder?.dispose());
      timings.parsed = performance.now();
      next.add(gltf.scene);
      gltf.scene.traverse((o: any) => { if (o.isMesh) { o.matrixAutoUpdate = false; o.updateMatrix(); } });
      for (const l of content.lights) {
        const pl = new THREE.PointLight(new THREE.Color().setRGB(l.light.color[0], l.light.color[1], l.light.color[2], THREE.LinearSRGBColorSpace), l.light.intensity, l.light.range, 2);
        pl.position.set(l.position[0], l.position[1], l.position[2]);
        next.add(pl);
      }
      const nextCamera = makeCamera(content.fovY, content.near, content.far);
      // Compile every pipeline/program before the first frame, as three recommends for a load screen.
      await renderer.compileAsync(next, nextCamera);
      timings.uploaded = performance.now();
      return () => { scene3 = next; camera = nextCamera; };
    },
  };
  return adapter;
}
