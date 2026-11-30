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
//              as zorza); WebGPU: ClusteredLighting addon for many lights.
// Colour: NeutralToneMapping (Khronos PBR Neutral), sRGB output, MSAA 4×
// (antialias: true), anisotropy 8, no environment, no shadows.

import type { Adapter, AdapterInfo, AdapterOptions, LoadTimings } from '../harness/adapter.ts';
import type { CameraPose, FrameArrays, MeshData, Scene } from '../shared/types.ts';
import { mergeStatics } from '../shared/merge.ts';
import { trsToMat4 } from '../shared/math.ts';
import { LOAD_FOV, LOAD_LIGHTS } from '../shared/load-scene.ts';

export interface ThreeExtras {
  ClusteredLighting?: any;
  GLTFLoader: any;
}

export function createThreeAdapter(THREE: any, backend: 'webgpu' | 'webgl2', extras: ThreeExtras): Adapter {
  let renderer: any;
  let scene3: any;
  let camera: any;
  let arrays: FrameArrays;
  let instanced: { mesh: any; first: number; count: number; array: Float32Array }[] = [];
  let bones: any[] = [];
  let chars = 0, J = 0;
  let lights: any[] = [];
  let lightsMove = false;
  const notes: string[] = [];
  let merge = true;
  let width = 0, height = 0;
  let prefetched: Promise<ArrayBuffer> | null = null;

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

  function setupCamera(fovY: number, near: number, far: number): void {
    camera = new THREE.PerspectiveCamera((fovY * 180) / Math.PI, width / height, near, far);
  }

  const adapter: Adapter & { debug: unknown } = {
    get debug() { return { renderer, scene: scene3, camera, THREE }; },
    id: `three-${backend === 'webgpu' ? 'webgpu' : 'webgl'}`, version: THREE.REVISION, backend,
    async init(canvas: HTMLCanvasElement, o: AdapterOptions) {
      width = o.width; height = o.height;
      merge = o.params.get('merge') !== '0';
      if (backend === 'webgpu') {
        renderer = new THREE.WebGPURenderer({ canvas, antialias: true, powerPreference: 'high-performance', trackTimestamp: false });
        await renderer.init();
        if (!renderer.backend.isWebGPUBackend) throw new Error('three: WebGPURenderer fell back to its WebGL2 backend');
        notes.push('WebGPURenderer: renders into a half-float MSAA framebuffer target, then an output pass (tone mapping + sRGB) — the same structure as zorza');
      } else {
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
        renderer.debug.checkShaderErrors = false;
        notes.push('WebGLRenderer: tone mapping and sRGB conversion inline in the material shaders, no HDR target; MSAA from the default framebuffer (antialias: true)');
      }
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      renderer.toneMapping = THREE.NeutralToneMapping;
      renderer.toneMappingExposure = 1;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setClearColor(0x000000, 1);
    },
    async build(s: Scene, a: FrameArrays) {
      arrays = a;
      scene3 = new THREE.Scene();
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
      }));
      // Statics.
      if (merge) {
        for (const g of mergeStatics(s)) {
          const mesh = new THREE.Mesh(geometryOf(g.positions, g.normals, g.uvs, g.indices), materials[g.material]);
          mesh.matrixAutoUpdate = false; mesh.updateMatrix();
          scene3.add(mesh);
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
          scene3.add(mesh);
        }
        notes.push('merge=0: one Mesh per static, matrixAutoUpdate off');
      }
      // Instances: one InstancedMesh per mesh, contiguous ranges of the neutral arrays.
      instanced = [];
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
      for (let i = 0; i < s.lights.length; i++) {
        const l = s.lights[i];
        const pl = new THREE.PointLight(new THREE.Color().setRGB(l.color[0], l.color[1], l.color[2], THREE.LinearSRGBColorSpace), l.intensity, l.range, 2);
        pl.position.set(s.lightPositions[i * 3], s.lightPositions[i * 3 + 1], s.lightPositions[i * 3 + 2]);
        scene3.add(pl);
        lights.push(pl);
      }
      if (s.lights.length > 16 && backend === 'webgpu' && extras.ClusteredLighting) {
        renderer.lighting = new extras.ClusteredLighting(1024, 32, 24, 128);
        notes.push('ClusteredLighting addon (Forward+ clustered, 32 px tiles × 24 depth slices, up to 128 lights per cluster)');
      } else if (s.lights.length > 16) {
        notes.push('no many-light path in WebGLRenderer: every light is a uniform in every shader (forward, unrolled)');
      }
      setupCamera(s.fovY, s.near, s.far);
    },
    sync(_frame: number, pose: CameraPose) {
      camera.position.set(pose.eye[0], pose.eye[1], pose.eye[2]);
      camera.lookAt(pose.target[0], pose.target[1], pose.target[2]);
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
        for (let i = 0; i < lights.length; i++) lights[i].position.set(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
      }
    },
    render() {
      renderer.render(scene3, camera);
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
        msaa: 4, hdrTarget: backend === 'webgpu', toneMapping: 'NeutralToneMapping (PBR Neutral)',
        lightPath: extras.ClusteredLighting && renderer?.lighting instanceof extras.ClusteredLighting ? 'ClusteredLighting (Forward+ clusters)' : 'forward, all lights per shader',
        geometries: renderer?.info?.memory?.geometries, textures: renderer?.info?.memory?.textures,
        notes,
      };
    },
    prefetch(url: string, timings: LoadTimings) {
      prefetched = fetch(url).then(r => r.arrayBuffer()).then(b => { timings.fetched = performance.now(); return b; });
    },
    async load(url: string, timings: LoadTimings) {
      scene3 = new THREE.Scene();
      const buffer = await (prefetched ?? fetch(url).then(r => r.arrayBuffer()));
      const gltf = await new extras.GLTFLoader().parseAsync(buffer, url.slice(0, url.lastIndexOf('/') + 1));
      timings.parsed = performance.now();
      scene3.add(gltf.scene);
      gltf.scene.traverse((o: any) => { if (o.isMesh) { o.matrixAutoUpdate = false; o.updateMatrix(); } });
      for (const l of LOAD_LIGHTS) {
        const pl = new THREE.PointLight(new THREE.Color().setRGB(l.light.color[0], l.light.color[1], l.light.color[2], THREE.LinearSRGBColorSpace), l.light.intensity, l.light.range, 2);
        pl.position.set(l.position[0], l.position[1], l.position[2]);
        scene3.add(pl);
      }
      setupCamera(LOAD_FOV, 0.1, 1500);
      arrays = { instanceTrs: new Float32Array(0), jointRotations: new Float32Array(0), lightPositions: new Float32Array(0) };
      // Compile every pipeline/program before the first frame, as three recommends for a load screen.
      await renderer.compileAsync(scene3, camera);
      timings.uploaded = performance.now();
      notes.push('GLTFLoader (images decoded with createImageBitmap), compileAsync before the first frame; textures upload on first render');
    },
  };
  return adapter;
}
