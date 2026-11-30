// three.js as a reference of the quality suite: WebGPURenderer and GLTFLoader,
// with the renderer settings of bench/adapters/three-common.ts (the entry
// passes its own THREE namespace, as the bench's entries do).
//
// Beyond those settings the adapter changes only what the common conditions
// need, each recorded in `notes`: lights and cameras stored in the file are
// taken out, every texture gets the anisotropy the other engines use, and
// frustum culling is off so a pose that leaves its rest bounds is still drawn.

import type { QualityAdapter, QualityInfo } from '../adapter.ts';
import type { SceneSpec } from '../fit.ts';

export function createThreeAdapter(THREE: any, GLTFLoader: any): QualityAdapter {
  let renderer: any;
  let scene: any;
  let camera: any;
  let mixer: any = null;
  let width = 0, height = 0;
  const warnings: string[] = [];
  const notes: string[] = [];
  const extra: Record<string, unknown> = {};

  return {
    id: 'three-webgpu', version: THREE.REVISION,
    async init(canvas: HTMLCanvasElement, w: number, h: number) {
      width = w; height = h;
      renderer = new THREE.WebGPURenderer({ canvas, antialias: true, powerPreference: 'high-performance', trackTimestamp: false });
      await renderer.init();
      if (!renderer.backend.isWebGPUBackend) throw new Error('three: WebGPURenderer fell back to its WebGL2 backend');
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      renderer.toneMapping = THREE.NeutralToneMapping;
      renderer.toneMappingExposure = 1;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setClearColor(0x000000, 1);
      notes.push('WebGPURenderer: half-float MSAA 4× target resolved, then an output pass (NeutralToneMapping, sRGB)');
    },
    async load(url: string, spec: SceneSpec) {
      const buffer = await (await fetch(url)).arrayBuffer();
      const gltf = await new GLTFLoader().parseAsync(buffer, url.slice(0, url.lastIndexOf('/') + 1));
      // What this loader can handle, for the suite's tile rule (verdict.ts judge): the names of its parser's
      // plugins and of its built-in extensions (unlit, Draco, texture transform, quantization, set when the file uses them).
      extra.extensions = [...new Set([...Object.keys(gltf.parser?.plugins ?? {}), ...Object.keys(gltf.parser?.extensions ?? {})])].sort();
      scene = new THREE.Scene();
      scene.add(gltf.scene);
      const drop: any[] = [];
      let textures = 0;
      const seen = new Set<any>();
      gltf.scene.traverse((o: any) => {
        if (o.isLight || o.isCamera) drop.push(o);
        if (!o.isMesh) return;
        o.frustumCulled = false;
        for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
          for (const v of Object.values(m ?? {}) as any[]) {
            if (v?.isTexture && !seen.has(v)) { seen.add(v); v.anisotropy = 8; textures++; }
          }
        }
      });
      for (const o of drop) o.removeFromParent();
      if (drop.length) notes.push(`${drop.length} light(s) or camera(s) stored in the file left out`);
      notes.push(`anisotropy 8 on ${textures} texture(s) (GLTFLoader's default is 1); frustum culling off`);
      for (const l of spec.lights) {
        const light = new THREE.PointLight(new THREE.Color().setRGB(l.color[0], l.color[1], l.color[2], THREE.LinearSRGBColorSpace), l.intensity, l.range, 2);
        light.position.set(l.position[0], l.position[1], l.position[2]);
        scene.add(light);
      }
      const c = spec.camera;
      camera = new THREE.PerspectiveCamera((c.fovY * 180) / Math.PI, width / height, c.near, c.far);
      camera.position.set(c.eye[0], c.eye[1], c.eye[2]);
      camera.lookAt(c.target[0], c.target[1], c.target[2]);
      if (spec.animation) {
        mixer = new THREE.AnimationMixer(gltf.scene);
        const clips: string[] = [];
        for (const i of spec.animation.indices) {
          const clip = gltf.animations[i];
          if (!clip) { warnings.push(`GLTFLoader gave no clip for animation ${i}`); continue; }
          mixer.clipAction(clip).play();
          clips.push(clip.name);
        }
        extra.animation = { clips };
      }
      // Every pipeline before the first frame, as three recommends for a load screen.
      await renderer.compileAsync(scene, camera);
    },
    render(time: number) {
      if (mixer) mixer.setTime(time);
      renderer.render(scene, camera);
    },
    flush() { return renderer.backend.device.queue.onSubmittedWorkDone(); },
    info(): QualityInfo {
      const r = renderer?.info?.render ?? {};
      return { warnings, notes, ...extra, drawCalls: r.drawCalls ?? r.calls, triangles: r.triangles, msaa: 4 };
    },
  };
}
