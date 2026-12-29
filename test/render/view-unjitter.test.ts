// A view target sampled without the frame's jitter (src/render/view-unjitter.ts): the frame slot, the hook texts and
// the re-key a temporal view list makes on both backends (fake devices). The pixels are examples/flight-check's.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forwardModuleWgsl, MODULE_EXTENDED, MODULE_FOG } from '../../shaders/forward.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText, forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { D_PIPELINE, DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { F_JITTER, FrameStruct } from '../../src/render/material-layout.ts';
import { createFeatureTable, customIndex, variantHook } from '../../src/render/forward-variants.ts';
import { FEATURE_MORPH, FEATURE_SECONDARY_UV } from '../../src/scene-contract/geometry-features.ts';
import { hookForwardGlsl } from '../../src/render/gl/hooks.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { createHookRegistry } from '../../src/render/hook-core.ts';
import { hookForwardWgsl } from '../../src/render/hooks.ts';
import { I_MATERIAL, INSTANCE_FLOATS } from '../../src/render/instance-layout.ts';
import { buildMaterialTables, materialGroupKeys, materialSamplerState } from '../../src/render/materials.ts';
import { f32Index } from '../../src/render/struct-layout.ts';
import { baseTextureOf, unjitterHook, unjitterIndex } from '../../src/render/view-unjitter.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

test('the frame block holds the jitter where both resolves write it, in the slot the reserved probe grid had', () => {
  assert.equal(F_JITTER, f32Index(FrameStruct, 'jitter'));
  assert.equal(f32Index(FrameStruct, 'probeDims'), F_JITTER + 4);
});

test('a material group key starts with its base colour texture, which picks the materials to re-key', () => {
  const descs: MaterialDesc[] = [{ colorTexture: 3 }, { emissiveTexture: 3 }, { colorTexture: 12, normalTexture: 3 }];
  const tables = buildMaterialTables(descs, 13);
  const keyOf = descs.map((d, i) => materialGroupKeys(resolveMaterial(d, i), i, tables, materialSamplerState(resolveMaterial(d, i)))[1]);
  assert.deepEqual(descs.map((_, i) => baseTextureOf(keyOf, { bindGroupOf: Uint16Array.of(0, 1, 2) }, i)), [3, -1, 12]);
});

test('the unjitter hook edits the base colour sample alone, in every forward module and in the GLSL fragment', () => {
  const def = unjitterHook(createHookRegistry());
  assert.equal(def.id, 1);
  assert.equal(unjitterHook({ byName: new Map(), list: [null, def] }), def, 'registered once');
  for (const features of [0, MODULE_EXTENDED, MODULE_FOG, MODULE_EXTENDED | MODULE_FOG]) {
    const stock = forwardModuleWgsl(features), text = hookForwardWgsl(stock, def);
    const line = '  if (MAP_BASE) { baseTex = textureSample(baseColorTex, materialSampler, uv); }';
    assert.equal(text, stock.replace(line, '  if (MAP_BASE) { baseTex = textureSample(baseColorTex, materialSampler, uv + dpdx(uv) * frame.jitter.x + dpdy(uv) * frame.jitter.y); }'));
  }
  const o = optionsOf(1, 0, 0);
  const vertex = forwardVertexGlsl(o, 'layout(location = 0) in vec4 a;'), fragment = forwardFragmentGlsl(o, false);
  const gl = hookForwardGlsl(vertex, fragment, def);
  assert.equal(gl.vertex, vertex);
  assert.equal(gl.fragment, fragment.replace('  baseTex = texture(baseColorTex, uv);\n', '  baseTex = texture(baseColorTex, uv + dFdx(uv) * frame.jitter.x - dFdy(uv) * frame.jitter.y);\n'));
});

test('the re-key gives custom indices as customIndex does, and fails naming the material once they are all given out', () => {
  const a = createFeatureTable(), b = createFeatureTable();
  const pairs = [[1, 0x40], [2, 0x40], [1, 0x41], [1, 0x40], [3, 0x1000000]] as const;
  for (const [hook, word] of pairs) assert.equal(unjitterIndex(a, hook, word, 7, 'portal'), customIndex(b, hook, word, 'material 7 (portal)'));
  assert.deepEqual([a.customNext, [...a.custom], [...a.customHook], [...a.words]], [b.customNext, [...b.custom], [...b.customHook], [...b.words]]);
  while (b.customNext < a.words.length) customIndex(b, 9, b.customNext, 'filler');
  a.customNext = b.customNext;
  assert.throws(() => unjitterIndex(a, 4, 0x42, 7, 'portal'), /views: material 7 \(portal\) needs a pipeline of its own for a temporal view, and the 341 custom pipelines/);
  assert.throws(() => customIndex(b, 4, 0x42, 'x'), /341 combinations/);
});

const panel = (name: string, material: number, extra: object = {}) => buildMesh({
  name, material, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], ...extra,
});
const morphed = {
  ...buildMesh({ name: 'morphed', material: 1, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0], uvs: [0, 1, 1, 1, 1, 0], indices: [0, 1, 2] }),
  morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(3 * 2 * 4), scales: [0.1, 0, 0] },
};

// 1 is the portal (opaque, base colour the target): re-keyed. 2 masks it, 3 shows it as emissive, 4 samples nothing.
function content(portal: MaterialDesc = {}, stretch = false): SceneContent {
  return {
    textures: [{ usage: 'color', target: { width: 16, height: 16 } }],
    meshes: [panel('source', 0), { ...panel('portal', 1), stretch }, morphed, { ...panel('lightmapped', 1), secondaryUv: new Uint8Array(4 * 8) }],
    materials: [{ unlit: true }, { colorTexture: 0, ...portal }, { colorTexture: 0, alphaMode: 'mask' }, { emissiveTexture: 0 }, {}],
    statics: [{ mesh: 0, visibility: 1 }, { mesh: 1, visibility: 2 }, { mesh: 1, materials: [2], visibility: 2 }, { mesh: 1, materials: [3], visibility: 2 },
      { mesh: 1, materials: [4], visibility: 2 }],
    lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }],
  };
}

async function start(backend: 'webgpu' | 'webgl2') {
  const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
  const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
  return { engine, restore: () => { engine.destroy(); gpu?.restore(); } };
}

/** Every live dynamic item's material, the hook of its variant and whether its geometry has morph targets or a secondary UV set. */
function itemHooks(scene: { internal: unknown }): [material: number, hook: number, plain: boolean][] {
  const s = scene.internal as {
    dynamic: { itemCount: Uint8Array; firstItem: Uint32Array; itemNext: Int32Array; itemVariant: Uint16Array; itemGeometry: Uint32Array; recordsU32: Uint32Array; features: Parameters<typeof variantHook>[0] };
    arena: { geometry: { features: Uint32Array } };
  };
  const d = s.dynamic, out: [number, number, boolean][] = [];
  for (let slot = 0; slot < d.itemCount.length; slot++) {
    for (let k = 0, it = d.firstItem[slot]; k < d.itemCount[slot]; k++, it = d.itemNext[it]) {
      out.push([d.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL], variantHook(d.features, d.itemVariant[it]), (s.arena.geometry.features[d.itemGeometry[it]] & (FEATURE_MORPH | FEATURE_SECONDARY_UV)) !== 0]);
    }
  }
  return out;
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: a temporal view list re-keys the opaque materials whose base colour is a view target, once, and draws them`, async () => {
    const { engine, restore } = await start(backend);
    try {
      const scene = await engine.createScene(content(), { mergeStatics: false });
      const internal = scene.internal as unknown as { materials: { hookOf: Uint8Array }; hookSlot?: Uint8Array };
      const camera = engine.createCamera();
      // The spawns: the portal on the panel, on the meshes with morph targets and with a secondary UV set, and the plain material.
      scene.add(1, { visibility: 2 }); scene.add(2, { visibility: 2 }); scene.add(3, { visibility: 2 }); scene.add(1, { materials: [4], visibility: 2 });
      const plain = await engine.prepareViews(scene, [{ camera, mask: 1, destination: 0 }, { camera, mask: 2 }]);
      assert.deepEqual([...internal.materials.hookOf.slice(0, 5)], [0, 0, 0, 0, 0], 'a list without a temporal view re-keys nothing');
      plain.release();
      const views = await engine.prepareViews(scene, [{ camera, mask: 1, destination: 0 }, { camera, mask: 2, temporalScale: 1 }]);
      const hooks = (internal.materials.hookOf);
      const id = hooks[1];
      assert.ok(id > 0);
      assert.deepEqual([...hooks.slice(0, 5)], [0, id, 0, 0, 0]);
      // The portal's items draw with the hook but on the meshes with morph targets or a secondary UV set, which keep the plain variant.
      const items = itemHooks(scene), portal = items.filter(([m]) => m === 1);
      assert.equal(portal.filter(([, , plain]) => plain).length, 2, JSON.stringify(items));
      assert.ok(portal.every(([, h, plain]) => h === (plain ? 0 : id)), JSON.stringify(portal));
      assert.ok(items.every(([m, h]) => m === 1 || h === 0));
      const count = portal.filter(([, h]) => h === id).length;
      // The WebGL 2 draws read the hook's stream slot: 0, the arena's alone.
      if (backend === 'webgl2') assert.equal(internal.hookSlot![id], 0);
      for (let f = 0; f < 3; f++) engine.frameViews(scene, views, f * 16);
      engine.frame(scene, camera, 64);
      // A spawn after the re-key picks it (and the meshes it cannot take still spawn, plain), a second list keeps it.
      scene.add(1, { visibility: 2 }); scene.add(2, { visibility: 2 }); scene.add(3, { visibility: 2 });
      assert.equal(itemHooks(scene).filter(([m, h]) => m === 1 && h === id).length, count + 1);
      assert.ok(itemHooks(scene).every(([m, h, plain]) => m !== 1 || h === (plain ? 0 : id)));
      const again = await engine.prepareViews(scene, [{ camera, mask: 1, destination: 0 }, { camera, mask: 2, temporalScale: 1 }]);
      assert.equal(internal.materials.hookOf[1], id);
      engine.frameViews(scene, again, 80);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
    } finally { restore(); }
  });

  test(`${backend}: a re-keyed portal keeps its hook through per-axis scale, a mirror and setMaterial, and stays plain where it cannot take it`, async () => {
    const { engine, restore } = await start(backend);
    try {
      const scene = await engine.createScene(content({}, true), { mergeStatics: false });
      const camera = engine.createCamera();
      // Stretched and mirrored before the re-key, which moves it to the hook's twin rows.
      const before = scene.add(1, { visibility: 2 });
      before.scale.set(-2, 1, 1);
      const views = await engine.prepareViews(scene, [{ camera, mask: 1, destination: 0 }, { camera, mask: 2, temporalScale: 1 }]);
      const id = (scene.internal as unknown as { materials: { hookOf: Uint8Array } }).materials.hookOf[1];
      const hooksOf = (h: typeof before) => {
        const d = (scene.internal as unknown as { dynamic: { firstItem: Uint32Array; itemCount: Uint8Array; itemNext: Int32Array; itemVariant: Uint16Array; features: Parameters<typeof variantHook>[0] } }).dynamic;
        const slot = h.slot, out: number[] = [];
        for (let k = 0, it = d.firstItem[slot]; k < d.itemCount[slot]; k++, it = d.itemNext[it]) out.push(variantHook(d.features, d.itemVariant[it]));
        return out;
      };
      assert.deepEqual(hooksOf(before), [id]);
      let f = 0;
      const frame = () => engine.frameViews(scene, views, f++ * 16);
      // After it: a per-axis scale, then a mirror, then back.
      const h = scene.add(1, { visibility: 2 });
      for (const sx of [2, -2, 1]) { h.scale.set(sx, 1, 1); frame(); assert.deepEqual(hooksOf(h), [id], `scale ${sx} 1 1`); }
      before.scale.set(1, 1, 1);
      assert.deepEqual(hooksOf(before), [id]);
      // setMaterial onto the portal: the hook on the panel, the plain variant on the meshes it cannot take; and off it.
      const panel = scene.add(1, { materials: [4], visibility: 2 }), morph = scene.add(2, { materials: [4], visibility: 2 });
      const lightmapped = scene.add(3, { materials: [4], visibility: 2 });
      for (const x of [panel, morph, lightmapped]) x.material = 1;
      assert.deepEqual([hooksOf(panel), hooksOf(morph), hooksOf(lightmapped)], [[id], [0], [0]]);
      panel.material = 4;
      assert.deepEqual(hooksOf(panel), [0]);
      for (let k = 0; k < 3; k++) frame();
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
    } finally { restore(); }
  });

  test(`${backend}: a portal that names a hook, animates its base colour or reads a secondary UV set is refused, naming it`, async () => {
    const { engine, restore } = await start(backend);
    try {
      const hook = { name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = vec3f(1.0); return o; }' };
      const cases: [MaterialDesc, RegExp, object][] = [
        [{ hook: 'tint' }, /material 1 \(material1\) has a view target as its base colour and a hook/, { hooks: [hook] }],
        [{ animatedUv: ['color'] }, /material 1 \(material1\) has a view target as its base colour with an animated placement/, {}],
        [{ emissiveTexture: 0, secondaryUv: ['emissive'] }, /material 1 \(material1\) has a view target as its base colour and reads a secondary UV set/, {}],
      ];
      for (const [portal, message, opts] of cases) {
        const c = content(portal);
        // A hooked material takes no mesh with morph targets or a secondary UV set at all (the user hook's case).
        const meshes = portal.secondaryUv ? c.meshes.slice(0, 2).map((m) => ({ ...m, secondaryUv: new Uint8Array(m.vertexCount * 8) })) : c.meshes.slice(0, 2);
        const scene = await engine.createScene({ ...c, meshes }, { mergeStatics: false, ...opts });
        const camera = engine.createCamera(), before = [...(scene.internal as unknown as { materials: { hookOf: Uint8Array } }).materials.hookOf];
        await assert.rejects(engine.prepareViews(scene, [{ camera, mask: 1, destination: 0 }, { camera, mask: 2, temporalScale: 1 }]), message);
        assert.deepEqual([...(scene.internal as unknown as { materials: { hookOf: Uint8Array } }).materials.hookOf], before, 'nothing re-keyed');
        scene.destroy();
      }
    } finally { restore(); }
  });

  test(`${backend}: a failed temporal frame cannot leave its jitter in an ordinary portal view`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu ? null : createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl;
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!, 64, 48).canvas, { backend, tier: 'medium' });
    try {
      const scene = await engine.createScene(content(), { mergeStatics: false });
      const camera = engine.createCamera();
      const temporal = await engine.prepareViews(scene, [{ camera, mask: 2, temporalScale: 1 }]);
      const ordinary = await engine.prepareViews(scene, [{ camera, mask: 2 }]);
      const offsets: number[][] = [];
      const record = (f: Float32Array) => {
        offsets.push([f[F_JITTER], f[F_JITTER + 1]]);
        if (offsets.length === 1) throw new Error('injected frame upload failure');
      };
      if (gl) {
        const upload = gl.bufferSubData.bind(gl);
        gl.bufferSubData = ((target: number, offset: number, data: Float32Array, start: number = 0, length?: number) => {
          if (target === gl.UNIFORM_BUFFER && length === FrameStruct.size / 4) record(data);
          upload(target, offset, data, start, length);
        }) as typeof upload;
      } else {
        const queue = gpu!.device()!.queue;
        const upload = queue.writeBuffer.bind(queue);
        queue.writeBuffer = (buffer, offset, data, start, size) => {
          if (buffer.label === 'frame') record(new Float32Array(data as ArrayBuffer, start));
          upload(buffer, offset, data, start, size);
        };
      }
      assert.throws(() => engine.frameViews(scene, temporal, 0), /injected frame upload failure/);
      assert.notDeepEqual(offsets[0], [0, 0]);
      engine.frameViews(scene, ordinary, 16);
      assert.deepEqual(offsets[1], [0, 0]);
    } finally { engine.destroy(); gpu?.restore(); }
  });

  test(`${backend}: a pending portal program cannot move a replacement material to its hook`, async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = gpu ? null : createFakeGl({ extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] }).gl;
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!, 64, 48).canvas, { backend, tier: 'medium' });
    let pause = true;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    try {
      const camera = engine.createCamera(), specs = [{ camera, temporalScale: 1 }];
      const meshes = [panel('panel', 0)];
      const scene = await engine.createScene({
        meshes, textures: content().textures, materials: [{}, { colorTexture: 0 }],
      }, { editable: true });
      let blocked!: () => void;
      const compiling = new Promise<void>(resolve => { blocked = resolve; });
      if (gl) {
        // Link the shared temporal programs first. Only the portal program remains.
        const warm = await engine.createScene({ meshes, materials: [{}] });
        await engine.prepareViews(warm, specs);
        const get = gl.getProgramParameter.bind(gl);
        let held: WebGLProgram | undefined;
        gl.getProgramParameter = (program, name) => {
          if (pause && name === 0x91b1 && program === (held ??= program)) { blocked(); return false; }
          return get(program, name);
        };
      } else {
        const device = gpu!.device()!;
        const make = device.createRenderPipelineAsync.bind(device);
        device.createRenderPipelineAsync = async d => {
          if (d.label?.includes('hook-view-unjitter')) { blocked(); await gate; }
          return make(d);
        };
      }
      const pending = engine.prepareViews(scene, specs);
      assert.equal(await Promise.race([compiling, pending]), undefined, 'the portal variant is still compiling');
      // The edits wait in the scene's line until the view list has loaded, and then take the slot it re-keyed.
      const remove = scene.edit();
      remove.release({ materials: [1] });
      const removed = remove.commit();
      const add = scene.edit();
      const index = add.addMaterials([{ name: 'wall' }]);
      const added = add.commit();
      let waiting = true;
      void removed.then(() => { waiting = false; });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(waiting, true, 'the edit waits for the view list');
      pause = false; resume();
      const views = await pending;
      await removed;
      await added;
      scene.add(0, { materials: [index] });
      assert.equal(scene.internal.materials.hookOf![1], 0);
      assert.deepEqual(itemHooks(scene), [[1, 0, false]]);
      engine.frameViews(scene, views, 16);
    } finally { pause = false; resume(); engine.destroy(); gpu?.restore(); }
  });

  test(`${backend}: an edit that adds a material and a mesh of a new kind drawn with a re-keyed portal, and replaces its mesh, carries the re-key`, async () => {
    const { engine, restore } = await start(backend);
    try {
      const c = content();
      const scene = await engine.createScene({ ...c, meshes: c.meshes.slice(0, 2) }, { editable: true, mergeStatics: false });
      const camera = engine.createCamera();
      const views = await engine.prepareViews(scene, [{ camera, mask: 1, destination: 0 }, { camera, mask: 2, temporalScale: 1 }]);
      const id = (scene.internal as unknown as { materials: { hookOf: Uint8Array } }).materials.hookOf[1];
      const portal = scene.add(1, { visibility: 2 });
      const e = scene.edit();
      e.addMaterials([{ color: [0, 1, 0] }]);
      const mesh = e.addMeshes([panel('tinted', 1, { colors: new Array(16).fill(1) })]);
      // The portal's own mesh, which a static and an instance draw with it, replaced by a larger one.
      e.replaceMesh(1, panel('portal', 1, { positions: [-2, -1, 0, 2, -1, 0, 2, 1, 0, -2, 1, 0] }));
      const done = e.commit();
      let published = false;
      void done.then(() => { published = true; }, () => { published = true; });
      for (let f = 0; f < 60 && !published; f++) { engine.frameViews(scene, views, f * 16); await new Promise((r) => setTimeout(r, 0)); }
      await done;
      assert.equal((scene.internal as unknown as { materials: { hookOf: Uint8Array } }).materials.hookOf[1], id, 'the set keeps the mark');
      const h = scene.add(mesh, { visibility: 2 });
      assert.ok(h.alive);
      assert.ok(itemHooks(scene).some(([m, hk]) => m === 1 && hk === id), 'the spawn of the added mesh draws with the hook');
      assert.ok(itemHooks(scene).every(([m, hk]) => m !== 1 || hk === id));
      assert.ok(portal.slot >= 0);
      engine.frameViews(scene, views, 1000);
      assert.equal(engine.stats.lateCompiles, 0);
    } finally { restore(); }
  });

  test(`${backend}: a material an edit adds that shows the target takes the re-key, though none did before it`, async () => {
    const { engine, restore } = await start(backend);
    try {
      // No material of the scene shows the target: the portals all come by edits, as in a world that streams in.
      const c = content();
      const scene = await engine.createScene({ ...c, meshes: [c.meshes[0], panel('slab', 1)], materials: [{ unlit: true }, {}], statics: [{ mesh: 0, visibility: 1 }] },
        { editable: true, mergeStatics: false });
      const camera = engine.createCamera();
      const views = await engine.prepareViews(scene, [{ camera, mask: 1, destination: 0 }, { camera, mask: 2, temporalScale: 1 }]);
      const e = scene.edit();
      const first = e.addMaterials([{ colorTexture: 0 }, { colorTexture: 0, alphaMode: 'mask' }]);
      e.addStatics([{ mesh: 1, materials: [first], visibility: 2 }]);
      const done = e.commit();
      let published = false;
      void done.then(() => { published = true; }, () => { published = true; });
      for (let f = 0; f < 60 && !published; f++) { engine.frameViews(scene, views, f * 16); await new Promise((r) => setTimeout(r, 0)); }
      await done;
      const internal = scene.internal as unknown as { materials: { hookOf: Uint8Array }; materialSlot: Int32Array; dynamic: { targetMaterials: Uint32Array } };
      const at = internal.materialSlot[first], masked = internal.materialSlot[first + 1];
      assert.ok(internal.materials.hookOf[at] > 0, 'the opaque one draws with the engine\'s hook');
      assert.equal(internal.materials.hookOf[masked], 0, 'the masked one stays plain, as at createScene');
      assert.deepEqual([internal.dynamic.targetMaterials[at], internal.dynamic.targetMaterials[masked]], [1, 1]);
      const spawned = scene.add(1, { materials: [first], visibility: 2 });
      assert.ok(spawned.alive);
      assert.ok(itemHooks(scene).some(([m, h]) => m === at && h === internal.materials.hookOf[at]));
      engine.frameViews(scene, views, 1000);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
    } finally { restore(); }
  });
}


// Drawing straight into the canvas prepared after the views (direct-pass.ts prepareDirect): the re-key moved the
// static draws to the hook's variants, so the direct bundles need FRAME_DIRECT pipelines for those too.
for (const during of [false, true]) {
  test(`webgpu: directOutput turned on ${during ? 'while a temporal view list is prepared' : 'after a temporal view list'} has pipelines for the re-keyed draws`, async () => {
    const { engine, restore } = await start('webgpu');
    try {
      const scene = await engine.createScene(content(), { mergeStatics: false });
      const internal = scene.internal as unknown as {
        direct: null | { resources: { pipelines: { get(v: number): unknown } } };
        world: { chunkCount: number; casterLists: { count: number; data: Uint32Array }[] };
      };
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      let t = 0;
      const frame = (): void => engine.frame(scene, camera, t += 16);
      const list = [{ camera, mask: 1, destination: 0 }, { camera, mask: 2, temporalScale: 1 }];
      const on = (): void => { engine.post.directOutput = true; frame(); };
      if (during) {
        const views = engine.prepareViews(scene, list);
        on();
        await views;
      } else {
        await engine.prepareViews(scene, list);
        on();
      }
      for (let i = 0; i < 200 && !engine.stats.direct; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        frame();
      }
      assert.equal(engine.stats.direct, true);
      let draws = 0;
      for (let c = 0; c < internal.world.chunkCount; c++) {
        const l = internal.world.casterLists[c];
        for (let i = 0; i < l.count; i++, draws++) assert.ok(internal.direct!.resources.pipelines.get(l.data[i * DRAW_FIELDS + D_PIPELINE]) !== undefined, `chunk ${c} draw ${i}`);
      }
      assert.ok(draws > 0);
      assert.equal(engine.stats.lateCompiles, 0);
      assert.equal(engine.stats.gpuErrors, 0);
    } finally { restore(); }
  });
}
