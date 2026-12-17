// three.js as a reference of the quality suite: WebGPURenderer and GLTFLoader,
// with the renderer settings of bench/adapters/three-common.ts (the entry
// passes its own THREE namespace, as the bench's entries do).
//
// Beyond those settings the adapter changes only what the common conditions
// need, each recorded in `notes`: lights and cameras stored in the file are
// taken out, every texture gets the anisotropy the other engines use, and
// frustum culling is off so a pose that leaves its rest bounds is still drawn.
//
// The same code drives WebGLRenderer for a measurement (entries/three-webgl.ts,
// not a reference of the suite): it mixes fog after tone mapping, and gets the
// fog colour whose fully fogged surface WebGPURenderer shows (fog.ts
// webglHorizonColor), so the two differ by where they mix alone.

import type { QualityAdapter, QualityInfo } from '../adapter.ts';
import type { SceneSpec } from '../fit.ts';
import { addThreeHemisphere, addThreeSky } from '../../shared/adapt-lighting.ts';
import { describeFog, webglHorizonColor } from '../fog.ts';

/**
 * What GLTFLoader left out of played animation `index`: its KHR_animation_pointer channels for which the clip has no
 * track. three.js 0.187's loader has no plugin for the extension, so those targets keep the file's static values
 * while Zorza and Babylon.js animate them. Counted from the file and the clip as loaded, so a loader that turns them
 * into tracks gives null. `json` is the file's glTF JSON, `tracks` the clip's track count.
 */
export function ignoredPointerChannels(json: any, index: number, tracks: number): string | null {
  const channels: any[] = json?.animations?.[index]?.channels ?? [];
  const pointers = channels.map((c) => c?.target?.extensions?.KHR_animation_pointer?.pointer).filter((p): p is string => typeof p === 'string');
  const missing = pointers.length - Math.max(0, tracks - (channels.length - pointers.length));
  if (pointers.length === 0 || missing <= 0) return null;
  return `GLTFLoader made no track for ${missing} of the ${pointers.length} KHR_animation_pointer channel(s) of animation ${index} (${pointers.join(', ')}): three.js draws their targets at the file's static values`;
}

export function createThreeAdapter(THREE: any, GLTFLoader: any, backend: 'webgpu' | 'webgl'): QualityAdapter {
  let renderer: any;
  let scene: any;
  let camera: any;
  let mixer: any = null;
  let width = 0, height = 0;
  const warnings: string[] = [];
  const notes: string[] = [];
  const extra: Record<string, unknown> = {};

  return {
    id: `three-${backend}`, version: THREE.REVISION,
    async init(canvas: HTMLCanvasElement, w: number, h: number) {
      width = w; height = h;
      if (backend === 'webgpu') {
        renderer = new THREE.WebGPURenderer({ canvas, antialias: true, powerPreference: 'high-performance', trackTimestamp: false });
        await renderer.init();
        if (!renderer.backend.isWebGPUBackend) throw new Error('three: WebGPURenderer fell back to its WebGL2 backend');
      } else {
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
      }
      renderer.setPixelRatio(1);
      renderer.setSize(width, height, false);
      renderer.toneMapping = THREE.NeutralToneMapping;
      renderer.toneMappingExposure = 1;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setClearColor(0x000000, 1);
      notes.push(backend === 'webgpu'
        ? 'WebGPURenderer: half-float MSAA 4× target resolved, then an output pass (NeutralToneMapping, sRGB)'
        : 'WebGLRenderer: NeutralToneMapping and the sRGB encode inline in the material shaders, then fog; MSAA of the default framebuffer (antialias: true)');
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
      // Copies (fit.ts copyOffsets): clones share geometry and materials; each moves by its offset from where the file puts it
      // and, when the case scales them (SceneSpec.copyScales), its root's scale is multiplied by the copy's per axis: the
      // node scale, so a mirror's winding follows the world matrix's determinant (WebGPUPipelineUtils frontFace) and
      // normals the inverse transpose (nodes/accessors/Normal.js transformNormal). Every clone is made before any moves.
      if (spec.copies) {
        const p0 = gltf.scene.position.clone(), s0 = gltf.scene.scale.clone();
        const roots = spec.copies.map((_, k) => (k === 0 ? gltf.scene : gltf.scene.clone()));
        spec.copies.forEach((t, k) => {
          const copy = roots[k], s = spec.copyScales?.[k] ?? [1, 1, 1];
          copy.position.set(p0.x + t[0], p0.y + t[1], p0.z + t[2]);
          copy.scale.set(s0.x * s[0], s0.y * s[1], s0.z * s[2]);
          if (k > 0) scene.add(copy);
        });
        notes.push(spec.copyScales
          ? `${spec.copies.length} copies scaled per axis (Object3D.clone: shared geometry and materials; the root's Object3D.scale, mirrors by negative components)`
          : `${spec.copies.length} copies at depth (Object3D.clone: shared geometry and materials)`);
      }
      if (spec.fog) {
        // FogExp2 takes the colour in the working colour space (linear sRGB). WebGPURenderer mixes it so, before tone
        // mapping; WebGLRenderer converts it to the output colour space and mixes after tone mapping.
        const color = backend === 'webgpu' ? spec.fog.color : webglHorizonColor(spec.fog);
        scene.fog = new THREE.FogExp2(new THREE.Color().setRGB(color[0], color[1], color[2], THREE.LinearSRGBColorSpace), spec.fog.density);
        const exempt = new Set(spec.fog.exempt ?? []), off = new Set<string>();
        scene.traverse((o: any) => {
          if (!o.isMesh) return;
          for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m && exempt.has(m.name)) { m.fog = false; off.add(m.name); }
        });
        for (const name of exempt) if (!off.has(name)) throw new Error(`three: no material '${name}' to draw without fog`);
        notes.push(`${describeFog(spec.fog)}: scene.fog = FogExp2${backend === 'webgl' ? ` with linear colour (${color.map((c) => c.toFixed(4)).join(', ')}), the colour's Neutral tone mapping, so that full fog shows what WebGPURenderer shows` : ''}; distance = view depth${exempt.size ? '; material.fog = false on the exempt' : ''}`);
      }
      if (spec.ambient) {
        addThreeHemisphere(THREE, scene, spec.ambient);
        notes.push('three.js uses the shared sky/ground hemisphere');
      }
      if (spec.ibl) {
        await addThreeSky(THREE, scene, spec.ibl);
        notes.push(`three.js filters the shared RGBE panorama at intensity ${spec.ibl.intensity}, yaw ${spec.ibl.rotation} radians`);
      }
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
          const ignored = ignoredPointerChannels(gltf.parser?.json, i, clip.tracks.length);
          if (ignored) warnings.push(ignored);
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
    flush() {
      if (backend === 'webgpu') return renderer.backend.device.queue.onSubmittedWorkDone();
      renderer.getContext().finish();
      return Promise.resolve();
    },
    info(): QualityInfo {
      const r = renderer?.info?.render ?? {};
      return { warnings, notes, ...extra, drawCalls: r.drawCalls ?? r.calls, triangles: r.triangles, msaa: 4 };
    },
  };
}
