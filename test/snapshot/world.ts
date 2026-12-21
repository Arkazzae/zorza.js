// A scene that uses every field a snapshot holds, for the tests of zorzajs/snapshot, on the fake WebGPU device or the
// fake WebGL 2 context.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { pickBox } from '../scene/pick-box.ts';

export type Backend = 'webgpu' | 'webgl2';

export interface Rig {
  engine: Engine;
  close(): void;
}

export async function rig(backend: Backend): Promise<Rig> {
  if (backend === 'webgl2') {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const canvas = new FakeCanvas(fake.gl, 64, 48);
    const engine = await createEngine(canvas.canvas, { backend, fixedDt: 1 / 60, onError: () => {} });
    return { engine, close: () => engine.destroy() };
  }
  const gpu = installFakeWebGpu();
  const engine = await createEngine(gpu.canvas, { backend });
  return { engine, close: () => { engine.destroy(); gpu.restore(); } };
}

export const content = (): SceneContent => ({
  meshes: [
    { ...buildMesh({ name: 'tri', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] }) },
    { ...pickBox('box'), pick: true },
    { ...buildMesh({ name: 'stretchy', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] }), stretch: true },
    { ...buildMesh({ name: 'ground', positions: [0, 0, 0, 1, 0, 0, 0, 0, -1], indices: [0, 1, 2] }) },
  ],
  textures: [],
  materials: [
    { name: 'stone', roughness: 0.5 },
    { name: 'brass', metallic: 1, hook: 'glow', hookParams: { tint: [1, 1, 1] } },
    { name: 'glass', alphaMode: 'blend', color: [1, 1, 1], alpha: 0.5 },
    { name: 'flat', unlit: true },
  ],
  statics: [{ mesh: 3, position: [0, -1, 0] }],
  lights: [
    { name: 'sun', kind: 'directional', direction: [0, -1, 0], intensity: 2 },
    { name: 'spare', kind: 'point', position: [1, 1, 1], range: 3 },
  ],
});

export const options = (): SceneOptions => ({
  groups: true,
  fog: { density: 0.01 },
  hooks: [{
    name: 'glow',
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.params.tint; return o; }',
    params: { tint: 'vec3f' },
  }],
  screen: { name: 'fade', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.gain; }', params: { gain: 'f32' } },
});

export const ASSET = new Uint8Array([90, 111, 114, 122, 97]);
export const assets = { level: ASSET };
export const resolve = () => ({ content: content(), options: { ...options(), groups: false }, assets });

export const frame = (engine: Engine, scene: Scene): void => {
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 10, 0, 0, 0);
  engine.frame(scene, camera, 16);
};
