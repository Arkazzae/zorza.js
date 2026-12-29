// createOutline (zorzajs/editing) on the fake devices of both backends: what each kind of selection draws into the mask, what is
// refused, and what a frame with nothing selected keeps. The expected draw counts are counted here from the content:
// one draw per selected visible item (an object of one submesh is one item, a model of two parts is two).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack, placeSharedModel } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import { lookAt } from '../../src/engine.ts';
import { addMany, createEngine, createMeshHit, type Engine, type Scene, type SceneContent } from '../../src/index.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createFrameDebugger, inspectMemory } from '../../src/devtools/index.ts';
import { createOutline, selectRect } from '../../src/scene/editing.ts';
import type { Camera } from '../../src/scene-contract/camera.ts';
import { sceneMaskKeys, KEY_DOUBLE, KEY_MASK, KEY_SKINNED } from '../../src/render/outline-draws.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { answerQueries } from '../gpu/answer-queries.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { aimAtCopy, copiesGlb, INSTANCED } from '../pack/shared-fixture.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { COMPILE_FLAGS } from '../allocations/flag-sets.ts';
import { runProbe } from '../support/probe-process.ts';

type Backend = 'webgpu' | 'webgl2';
const BACKENDS: readonly Backend[] = ['webgpu', 'webgl2'];

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({
  meshes: [{ ...panel, pick: true }],
  materials: [{ name: 'grey', unlit: true }],
  statics: [{ mesh: 0, position: [-3, 0, 0] }, { mesh: 0, position: [3, 0, 0] }],
});

/** Labels of GPU objects whose making fails while set, as when the device is out of memory. */
const failing = new Set<string>();

/** The mask pass's draws of each frame: WebGPU's indexed draws in the pass of that label. */
function maskDraws(): number[] {
  const draws: number[] = [];
  type Device = Record<string, unknown>;
  const nav = navigator as unknown as { gpu: { requestAdapter: () => Promise<{ requestDevice: (d?: unknown) => Promise<Device> }> } };
  const requestAdapter = nav.gpu.requestAdapter;
  nav.gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = adapter.requestDevice;
    adapter.requestDevice = async (d?: unknown) => {
      const device = await requestDevice(d);
      for (const method of ['createBuffer', 'createTexture'] as const) {
        const create = device[method] as (d: { label?: string }) => unknown;
        device[method] = (d: { label?: string }) => {
          if (failing.has(d.label ?? '')) throw new Error(`out of memory: ${d.label}`);
          return create(d);
        };
      }
      const createEncoder = device.createCommandEncoder as () => Record<string, unknown>;
      device.createCommandEncoder = () => {
        const encoder = createEncoder();
        const begin = encoder.beginRenderPass as (p: GPURenderPassDescriptor) => Record<string, (...a: unknown[]) => unknown>;
        encoder.beginRenderPass = (p: GPURenderPassDescriptor) => {
          const pass = begin(p);
          if (p.label === 'outline mask') {
            const at = draws.push(0) - 1, indexed = pass.drawIndexed;
            pass.drawIndexed = (...a: unknown[]) => { draws[at]++; return indexed(...a); };
          }
          return pass;
        };
        return encoder;
      };
      return device;
    };
    return adapter;
  };
  return draws;
}

interface Run {
  readonly engine: Engine;
  readonly gl: ReturnType<typeof createFakeGl>;
  readonly camera: Camera;
  /** Draws a frame and returns how many draws its outline masks took. */
  frame(scene: Scene): number;
  errors: string[];
}

async function withEngine(backend: Backend, run: (r: Run) => Promise<void>): Promise<void> {
  const fake = installFakeWebGpu();
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  if (backend === 'webgl2') answerQueries(gl.gl);
  const draws = maskDraws();
  const errors: string[] = [];
  const engine = await createEngine(backend === 'webgl2' ? new FakeCanvas(gl.gl, 640, 360).canvas : fake.canvas, {
    backend, tier: 'high', fixedDt: 1 / 60, onError: (e) => { errors.push(e); },
  });
  try {
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 12, 0, 0, 0);
    let t = 0;
    const indexed = (): number => gl.named('drawElementsInstanced').length;
    await run({
      engine, camera, errors, gl,
      frame(scene) {
        if (backend === 'webgpu') {
          draws.length = 0;
          engine.frame(scene, camera, (t += 16));
          return draws.reduce((a, b) => a + b, 0);
        }
        // WebGL 2 draws everything with one call name: the outline's are what the frame has beyond one without it.
        const before = indexed();
        engine.frame(scene, camera, (t += 16));
        return indexed() - before;
      },
    });
    assert.deepEqual(fake.misuse, []);
    assert.deepEqual(gl.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
}

/** The mask's draws of a frame: WebGL 2 subtracts the same frame's draws with nothing selected. */
function counter(backend: Backend, r: Run, scene: Scene, clear: () => void): (select: () => void) => number {
  r.frame(scene);
  const base = backend === 'webgl2' ? r.frame(scene) : 0;
  return (select) => {
    clear();
    select();
    return r.frame(scene) - base;
  };
}

const refuses = (fn: () => unknown, re: RegExp): void => {
  assert.throws(fn, (e: unknown) => e instanceof EngineError && re.test(e.message));
};

for (const backend of BACKENDS) {
  test(`objects, groups, blocks, statics and picks draw their items, and only those (${backend})`, async () => {
    await withEngine(backend, async (r) => {
      const scene = await r.engine.createScene(content(), { keepMergedSources: true, groups: true });
      const a = scene.add(0, { position: [0, 0, 0] }), b = scene.add(0, { position: [0, 3, 0] });
      const block = addMany(scene, 0, 4);
      for (let i = 0; i < 4; i++) block.transforms.set([i - 2, -3, 0, 1, 0, 0, 0, 1], i * 8);
      block.changed();
      const outline = await createOutline(scene);
      assert.equal(await createOutline(scene), outline, 'one outline a scene');
      const set = outline.createSet();
      const count = counter(backend, r, scene, () => outline.clear());

      assert.equal(count(() => {}), 0, 'nothing selected');
      assert.equal(count(() => { assert.equal(set.add(a), true); assert.equal(set.add(a), false, 'held already'); }), 1);
      assert.equal(count(() => { set.add(a); set.add(b); }), 2);
      assert.equal(count(() => { set.add({ block, index: 2 }); }), 1, 'one instance of a block');
      assert.equal(count(() => { set.add({ staticIndex: 1 }); }), 1, 'one static');
      assert.equal(count(() => { set.add({ staticIndex: 0 }); set.add({ staticIndex: 1 }); set.add(b); }), 3);
      assert.equal(count(() => { set.add(a); set.add(b); assert.equal(set.delete(a), true); assert.equal(set.delete(a), false); }), 1);
      assert.equal(count(() => { set.add(a); assert.equal(set.select(b), true); }), 1, 'select replaces');

      // What selectRect returns: the objects, members and statics; its groups are not added.
      const picked = selectRect(scene, { camera: r.camera, canvas: { width: 640, height: 360, clientWidth: 640, clientHeight: 360 }, rect: { x: 0, y: 0, width: 640, height: 360 } });
      assert.deepEqual([picked.objects.length, picked.members.length, picked.statics.length], [2, 4, 2]);
      assert.equal(count(() => { assert.equal(set.addAll(picked), 8); assert.equal(set.addAll(picked), 0); }), 8);
      assert.equal(set.count, 8);
      assert.equal(count(() => { set.add(picked.members[1]); assert.equal(set.add(picked.members[1]), false); }), 1, 'a member, as the gizmo takes it');
      assert.equal(count(() => { set.add(picked.statics[0]); }), 1, 'a static by its index');
      assert.equal(count(() => { assert.throws(() => set.addAll({ objects: [a], members: [], statics: [9] })); }), 0, 'all or nothing');

      // A pick is a selection: the ray down -z at the object at the origin.
      const hit = createMeshHit();
      assert.ok(scene.pick(new Float32Array([0, 0, 5, 0, 0, -1]), hit));
      assert.equal(hit.object, a);
      assert.equal(count(() => { assert.equal(set.add(hit), true); assert.equal(set.add(a), false, 'the pick names the object'); }), 1);
      assert.equal(scene.pick(new Float32Array([0, 40, 5, 0, 0, -1]), hit), false);
      assert.equal(set.add(hit), false, 'a missed pick names nothing');

      // A group holds what it has at the frame, later children too.
      const group = scene.createGroup(), child = scene.createGroup({ parent: group });
      group.add(scene.add(0, { position: [-1, 1, 0] }));
      assert.equal(count(() => { set.add(group); }), 1);
      child.add(scene.add(0, { position: [1, 1, 0] }));
      assert.equal(r.frame(scene) - (backend === 'webgl2' ? frameBase(r, scene, set, group) : 0), 2, 'a later child joins');

      // Hidden objects are left out, as the main pass leaves them out.
      assert.equal(count(() => { set.add(a); set.add(b); a.visible = false; }), 1);
      a.visible = true;
      // Two sets: each draws its own items.
      const second = outline.createSet({ color: [0, 1, 0], width: 5, occluded: 0 });
      assert.equal(count(() => { set.add(a); second.add(b); }), 2);
      second.remove();
      assert.equal(count(() => { set.add(a); }), 1, 'a removed set draws nothing');

      // A removed object leaves its set at the next frame.
      assert.equal(count(() => { set.add(b); b.remove(); }), 0);
      assert.equal(set.count, 0);
      assert.deepEqual(r.errors, []);
      outline.destroy();
      scene.destroy();
    });
  });

  test(`bad input is refused, and nothing selected keeps no target (${backend})`, async () => {
    await withEngine(backend, async (r) => {
      const scene = await r.engine.createScene(content());
      const a = scene.add(0);
      r.frame(scene);
      r.frame(scene);
      const idle = r.engine.stats.targetBytes;
      const outline = await createOutline(scene);
      const set = outline.createSet();
      refuses(() => set.width = 0, /width 0/);
      refuses(() => set.width = 17, /at most 16/);
      refuses(() => set.occluded = 2, /occluded 2/);
      refuses(() => set.setColor(-1, 0, 0), /colour/);
      refuses(() => set.add({ staticIndex: 2 }), /static 2/);
      refuses(() => set.add(-1), /static -1/);
      refuses(() => set.add({ block: addMany(scene, 0, 2), index: 2 }), /index 2 is not in the block/);
      refuses(() => set.add(null as never), /expected an object/);
      refuses(() => set.add({} as never), /expected an object/);
      for (let i = 0; i < 7; i++) outline.createSet();
      refuses(() => outline.createSet(), /at most 8/);
      const other = await r.engine.createScene(content());
      refuses(() => set.add(other.add(0)), /another scene/);

      // With no scene depth to read, the outline's own targets are all it adds, and they go with the selection.
      set.occluded = 1;
      set.add(a);
      r.frame(scene);
      r.frame(scene);
      assert.ok(r.engine.stats.targetBytes > idle, 'the outline has targets while something is selected');
      outline.clear();
      r.frame(scene);
      r.frame(scene);
      assert.equal(r.engine.stats.targetBytes, idle, 'and none afterwards');
      // Telling hidden parts apart, WebGPU makes the renderer's shared scene depth readable, which then stays; the
      // outline's own targets still go, and a second selection adds no more.
      set.occluded = 0.35;
      const toggle = (): number => {
        set.add(a);
        r.frame(scene);
        outline.clear();
        r.frame(scene);
        r.frame(scene);
        return r.engine.stats.targetBytes;
      };
      const after = toggle();
      assert.ok(after - idle <= (backend === 'webgl2' ? 0 : 640 * 360 * 4), `${after - idle} bytes stayed`);
      assert.equal(toggle(), after);
      set.add(a);
      r.frame(scene);
      outline.destroy();
      r.frame(scene);
      r.frame(scene);
      assert.equal(r.engine.stats.targetBytes, after, 'destroy releases them');
      refuses(() => set.add(a), /removed|destroyed/);
      refuses(() => outline.createSet(), /destroyed/);
      const again = await createOutline(scene);
      assert.notEqual(again, outline);
      again.createSet().add(a);
      r.frame(scene);
      scene.destroy();
      await assert.rejects(async () => createOutline(scene), /destroyed/);
      assert.deepEqual(r.errors, []);
    });
  });

  test(`a static of a mesh without pick is refused, naming the option (${backend})`, async () => {
    await withEngine(backend, async (r) => {
      const scene = await r.engine.createScene({ ...content(), meshes: [panel] }, { keepMergedSources: true });
      const set = (await createOutline(scene)).createSet();
      refuses(() => set.add(0), /static 0.*MeshDesc\.pick/);
      assert.equal(set.add(scene.add(0)), true, 'objects need no pick');
    });
  });

  test(`a failed allocation releases what the frame had made, and a later frame draws again (${backend})`, async () => {
    await withEngine(backend, async (r) => {
      const scene = await r.engine.createScene(content(), { keepMergedSources: true });
      scene.add(0);
      const outline = await createOutline(scene);
      const set = outline.createSet({ occluded: 1 });
      r.frame(scene);
      r.frame(scene);
      const stats = r.engine.stats;
      const held = (): number[] => [stats.targetBytes, stats.bufferBytes, stats.textureBytes];
      /** Fails the frame that first makes `what`, and returns what stays held after a later frame with nothing selected. */
      const fails = (what: string, select: () => void): number[] => {
        outline.clear();
        r.frame(scene);
        r.frame(scene);
        select();
        const createFramebuffer = r.gl.gl.createFramebuffer;
        if (backend === 'webgpu') failing.add(what);
        else r.gl.gl.createFramebuffer = () => null as unknown as WebGLFramebuffer;
        try {
          assert.throws(() => r.frame(scene));
        } finally {
          failing.delete(what);
          r.gl.gl.createFramebuffer = createFramebuffer;
        }
        outline.clear();
        r.frame(scene);
        r.frame(scene);
        return held();
      };
      // One good round first, so that what the outline keeps between selections (its draw order) is in the base.
      set.add(0);
      r.frame(scene);
      outline.clear();
      r.frame(scene);
      r.frame(scene);
      const base = held();
      const cases = backend === 'webgpu' ? ['outline ids', 'outline view'] : ['framebuffer'];
      for (const what of cases) assert.deepEqual(fails(what, () => set.add(0)), base, what);
      set.add(0);
      assert.ok(r.frame(scene) !== undefined);
      r.frame(scene);
      assert.ok(stats.targetBytes > base[0], 'the next frame makes the targets');
      outline.destroy();
    });
  });

  test(`a static whose mesh was merged away is refused with the option that keeps it (${backend})`, async () => {
    await withEngine(backend, async (r) => {
      // One placement of a mesh is merged into its chunk; its own geometry is not uploaded.
      const scene = await r.engine.createScene({ ...content(), statics: [{ mesh: 0, position: [0, 0, 0] }] });
      const set = (await createOutline(scene)).createSet();
      refuses(() => set.add({ staticIndex: 0 }), /keepMergedSources/);
      assert.equal(set.count, 0);
      assert.deepEqual(r.errors, []);
    });
  });

  test(`an editable scene selects objects and refuses statics (${backend})`, async () => {
    await withEngine(backend, async (r) => {
      const scene = await r.engine.createScene(content(), { editable: true });
      const outline = await createOutline(scene);
      const set = outline.createSet();
      refuses(() => set.add({ staticIndex: 0 }), /editable scene/);
      assert.equal(set.add(scene.add(0)), true);
    });
  });

  test(`one copy of an imported instanced mesh, object or static (${backend})`, async () => {
    const g = new GltfBuilder();
    const mesh = g.mesh({ name: 'tile', primitives: [{
      attributes: { POSITION: g.accessor([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 'VEC3', { minMax: true }) },
      indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }),
    }] });
    const translation = Array.from({ length: 3 }, (_, k) => [k * 3, 0, 0]).flat();
    g.scene([g.node({ name: 'tiles', mesh, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: g.accessor(translation, 'VEC3') } } } })]);
    g.json.extensionsUsed = ['EXT_mesh_gpu_instancing'];
    const packed = await (await openPack(buildPack([{ file: 'tiles.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes)).content();
    const pack = { ...packed, meshes: packed.meshes.map((m) => ({ ...m, pick: true })) };
    await withEngine(backend, async (r) => {
      const scene = await r.engine.createScene({ meshes: pack.meshes, materials: pack.materials, textures: pack.textures, statics: [{ mesh: 0 }] }, { keepMergedSources: true });
      const outline = await createOutline(scene);
      const set = outline.createSet();
      const count = counter(backend, r, scene, () => outline.clear());
      // One submesh: the whole mesh and one copy of it are each one draw; a node that is not in the mesh draws none.
      assert.equal(count(() => { set.add({ staticIndex: 0, sourceNode: 0, sourceInstance: 1 }); }), 1);
      assert.equal(count(() => { set.add({ staticIndex: 0, sourceNode: 5, sourceInstance: 0 }); }), 0);
      assert.deepEqual(r.errors, []);
    });
  });

  test(`a copy of a model packed with sharedGeometry is drawn whole when a pick names it (${backend})`, async () => {
    const built = buildPack([{ file: 'copies.glb', bytes: copiesGlb(), sharedGeometry: true }], { codecs: nodeCodecs }).bytes;
    const packed = await (await openPack(built)).content();
    await withEngine(backend, async (r) => {
      const scene = await r.engine.createScene({
        meshes: packed.meshes.map((m) => ({ ...m, pick: true })), materials: packed.materials, textures: packed.textures,
        statics: placeSharedModel(packed, 'copies', [0, 0, 0]),
      }, { keepMergedSources: true });
      const outline = await createOutline(scene);
      const set = outline.createSet();
      const count = counter(backend, r, scene, () => outline.clear());
      const hit = createMeshHit();
      assert.ok(scene.pick(aimAtCopy(62).ray, hit));
      assert.deepEqual([hit.sourceNode, hit.sourceInstance, hit.staticIndex >= 0], [INSTANCED, 62, true]);
      // One box of one submesh: one draw.
      assert.equal(count(() => { set.add(hit); }), 1);
      assert.deepEqual(r.errors, []);
    });
  });
}

/** WebGL 2's draw count of the same frame with nothing selected. */
function frameBase(r: Run, scene: Scene, set: { clear(): void; add(what: never): boolean }, again: unknown): number {
  set.clear();
  const base = r.frame(scene);
  set.add(again as never);
  return base;
}

for (const backend of BACKENDS) {
  test(`a model of scene.add is outlined with every part of it (${backend})`, async () => {
    const built = buildPack([{ file: 'copies.glb', bytes: copiesGlb(), sharedGeometry: true }], { codecs: nodeCodecs }).bytes;
    const pack = await openPack(built);
    await withEngine(backend, async (r) => {
      const scene = await r.engine.createScene({ models: { bolts: { pack, name: 'copies', events: [], warnings: [] } } }, { maxInstances: 512 });
      const model = scene.add('bolts');
      const set = (await createOutline(scene)).createSet();
      const count = counter(backend, r, scene, () => set.clear());
      // 125 copies of the instanced node, two nodes repeating a mesh and one mesh placed once, a box of one submesh each.
      assert.equal(count(() => { set.add(model); }), 128);
      model.remove();
      r.frame(scene);
      assert.equal(set.count, 0, 'a removed model leaves its set');
    });
  });
}

for (const backend of BACKENDS) {
  test(`the frame debugger names the outline's passes and the memory inspector their owner (${backend})`, async () => {
    // Before the engine: a scope that exists already is not observed.
    const inspector = inspectMemory();
    try {
      await withEngine(backend, async (r) => {
        const debug = createFrameDebugger(r.engine);
        const scene = await r.engine.createScene(content());
        const set = (await createOutline(scene)).createSet();
        set.add(scene.add(0));
        r.frame(scene);
        const { recording } = debug.capture(() => { r.frame(scene); });
        const labels = recording.passes.map((p) => p.label).filter((label) => label.startsWith('outline'));
        const final = recording.passes.at(-1)!.label;
        // WebGL 2 names a pass by its attachments; its last one draws on the canvas.
        assert.deepEqual(labels, backend === 'webgpu' ? ['outline mask', 'outline ids', 'outline rows', 'outline']
          // WebGL 2 copies the scene's depth first, when hidden parts are told apart.
          : ['outline mask', 'outline ids + outline mask', 'outline depth', 'outline rows']);
        assert.equal(final, backend === 'webgpu' ? 'outline' : 'canvas');
        const held = inspector.snapshot().resources.filter((x) => x.label.startsWith('outline'));
        assert.ok(['outline mask', 'outline ids', 'outline rows'].every((label) => held.some((x) => x.label === label)));
        assert.deepEqual([...new Set(held.map((x) => x.owner))], ['scene 1']);
        debug.detach();
        scene.destroy();
        assert.equal(inspector.snapshot().resources.filter((x) => x.label.startsWith('outline')).length, 0);
      });
    } finally {
      inspector.stop();
    }
  });
}

test('the mask keys of a scene: each geometry row with each material, by what the depth text and the culling need', () => {
  const geometry = { count: 2, layout: [0, 1], features: [0, 0] } as never;
  const keys = sceneMaskKeys(geometry, { alphaOf: [0, 1], doubleSidedOf: [0, 1] });
  const want = [0, KEY_MASK | KEY_DOUBLE, KEY_SKINNED, KEY_SKINNED | KEY_MASK | KEY_DOUBLE];
  assert.deepEqual([...keys].sort((a, b) => a - b), want.sort((a, b) => a - b));
});

test('changing a live set\'s style allocates nothing', async (t) => {
  const result = await runProbe([fileURLToPath(new URL('./outline-alloc-probe.ts', import.meta.url))]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});

for (const backend of BACKENDS) {
  test(`${backend}: a steady outlined frame allocates nothing beyond the same frame without one`, async (t) => {
    const result = await runProbe([...COMPILE_FLAGS, fileURLToPath(new URL('./outline-frame-alloc-probe.ts', import.meta.url)), backend]);
    t.diagnostic(result.stdout.trim());
    assert.equal(result.status, 0, result.stderr);
  });
}

for (const tier of ['medium', 'high'] as const) {
  test(`${tier}: the depth an outline reads in a canvas view is one a pass of that frame wrote`, async () => {
    const fake = installFakeWebGpu();
    try {
      const engine = await createEngine(fake.canvas, { tier, fixedDt: 1 / 60 });
      type Ref = { texture?: { label: string } };
      const device = fake.device() as unknown as { createCommandEncoder(): { beginRenderPass(p: object): { setBindGroup(i: number, g: { refs: Ref[] }): void } } };
      const create = device.createCommandEncoder.bind(device);
      const written = new Set<object>(), read: object[] = [];
      device.createCommandEncoder = () => {
        const e = create(), begin = e.beginRenderPass.bind(e);
        e.beginRenderPass = (p) => {
          const desc = p as { label?: string; colorAttachments: ({ view: Ref; resolveTarget?: Ref } | null)[]; depthStencilAttachment?: { view: Ref } };
          for (const c of desc.colorAttachments) { if (c) { written.add(c.view?.texture!); if (c.resolveTarget) written.add(c.resolveTarget.texture!); } }
          if (desc.depthStencilAttachment) written.add(desc.depthStencilAttachment.view?.texture!);
          const pass = begin(p), set = pass.setBindGroup.bind(pass);
          if (desc.label === 'outline rows') pass.setBindGroup = (i, group) => {
            set(i, group);
            for (const r of group.refs) if (r.texture?.label.startsWith('scene depth')) read.push(r.texture);
          };
          return pass;
        };
        return e;
      };
      const scene = await engine.createScene({
        meshes: [buildMesh({ name: 'box', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] })], materials: [{ name: 'grey' }], statics: [{ mesh: 0 }],
      }, { keepMergedSources: true });
      const box = scene.add(0, { position: [0, 0, -1] }), camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const outline = await createOutline(scene);
      outline.createSet({ width: 3, occluded: 0 }).add(box);
      const views = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: 32, height: 32 } }]);
      for (let i = 0; i < 4; i++) { written.clear(); read.length = 0; engine.frameViews(scene, views, i * 16); await new Promise((r) => setImmediate(r)); }
      assert.ok(read.length > 0, 'the outline reads the scene depth');
      for (const t of read) assert.ok(written.has(t), 'and a pass wrote it');
      views.release();
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally { fake.restore(); }
  });
}
