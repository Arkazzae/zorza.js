// A vertex hook gets the `uv` the surface hook of its material gets, the stored unorm16 pair put back over the
// record's range, in every pass that runs it: one that did not would draw the vertex somewhere else than the forward
// pass does. Every shader a hooked scene hands its driver is checked, so a new pass is checked as soon as it exists,
// and the table below says which passes there are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { createOutline } from '../../src/scene/editing.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, stretch?: boolean) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 0, 3, 0, 3, 3, 0, 3], indices: [0, 1, 2, 0, 2, 3], material: 0, stretch,
});
const HOOK = { name: 'byUv', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(v.uv.x, 0.0, 0.0), v.normal, v.tangent); }', maxDisplacement: 3, castShadows: true };

/** The shader texts of a scene that draws the hooked mesh every way it can be drawn. */
async function sources(backend: 'webgpu' | 'webgl2'): Promise<string[]> {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = backend === 'webgl2' ? createFakeGl({ extensions: ['EXT_color_buffer_float'] }) : null;
  const found: string[] = [];
  try {
    if (fake !== null) {
      const adapter = (await navigator.gpu.requestAdapter())!;
      const request = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = async (d) => {
        const device = await request(d), create = device.createShaderModule.bind(device);
        device.createShaderModule = (m) => { found.push(m.code); return create(m); };
        return device;
      };
      navigator.gpu.requestAdapter = async () => adapter;
    }
    const engine = await createEngine(fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 64, 48).canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    engine.post.taa = true;
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 8, 0, 0, 0);
    const scene = await engine.createScene({
      meshes: [quad('plain'), quad('stretched', true)], materials: [{ name: 'hooked', hook: 'byUv' }],
      statics: [{ mesh: 0 }], lights: [{ kind: 'directional', direction: [0, -1, -1], castShadows: true }],
    }, { hooks: [HOOK], maxInstances: 8 });
    const outline = await createOutline(scene), set = outline.createSet({ color: [1, 0, 1], width: 3, occluded: 1 });
    set.add(scene.add(0, { position: [2, 0, 0] }));
    set.add(scene.add(1, { position: [-2, 0, 0], scale: [1, 2, 1] }));
    for (let k = 0; k < 4; k++) { engine.frame(scene, camera, k * 16); await new Promise((r) => setTimeout(r, 1)); }
    if (gl !== null) found.push(...gl.named('shaderSource').map((c) => c[2] as string));
    engine.destroy();
  } finally {
    fake?.restore();
  }
  return found;
}

const PASSES = {
  webgpu: {
    call: /(?<!fn )hookVertexApply\(.*/g, ranged: /, v\.uv, f\.inst\.uv0, /,
    passes: {
      forward: (t: string) => t.includes('finishVertex(f, hooked.position') && !t.includes('fn vs_static_stretch('),
      'forward, stretched': (t: string) => t.includes('stretchFrame(f, hooked.position'),
      'shadow and mask depth': (t: string) => t.includes('depthVertex(f, hooked.position, v.uv)'),
      'shadow and mask depth, stretched': (t: string) => t.includes('depthVertex(f, hooked.position * stretchRatios(f)'),
      'motion vectors': (t: string) => t.includes('fn vs_velocity_static_hook('),
    },
  },
  webgl2: {
    call: /vertex\(VertexHookIn\(.*/g, ranged: /VertexHookIn\(local, hn, ht, a_uv\.xy \* f\.inst\.uv0\.xy \+ f\.inst\.uv0\.zw, /,
    passes: {
      forward: (t: string) => t.includes('a_uv.xy * f.inst.uv0.xy + f.inst.uv0.zw, frame.time.x'),
      depth: (t: string) => t.includes('uniform vec4 shadowHook;'),
      'motion vectors': (t: string) => t.includes('uniform MoversView'),
    },
  },
} as const;

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: every pass that runs a vertex hook hands it the mesh's own uv`, async () => {
    const { call, ranged, passes } = PASSES[backend];
    const hooked = (await sources(backend)).filter((t) => t.match(call) !== null);
    for (const text of hooked) for (const line of text.match(call)!) assert.match(line, ranged);
    for (const [name, is] of Object.entries(passes)) assert.ok(hooked.some(is), `${name}: no shader of this pass calls the hook`);
  });
}
