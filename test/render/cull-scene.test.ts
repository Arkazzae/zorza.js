// The culling hierarchies and cutoffs in whole scenes, on fake WebGL 2 and WebGPU devices: a scene that culls through a
// hierarchy lists, for every camera and shadow view, what the same scene culling flat lists, before and after scene
// edits; and SceneOptions.cutoff hides by size and distance from camera views only, with a gap between the thresholds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { MeshDesc, StaticInstanceDesc } from '../../src/scene-contract/content-types.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { RenderScene } from '../../src/render/renderer.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { CULL_HIERARCHY } from '../../src/render/static-merge.ts';
import { DRAW_FIELDS } from '../../src/render/draw-list.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, w: number): MeshDesc =>
  buildMesh({ name, positions: [0, 0, 0, w, 0, 0, w, w, 0, 0, w, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1] });
const MESHES = [quad('tile', 1), quad('slab', 2)];
const MATERIALS = [{ name: 'a' }, { name: 'b', color: [0.5, 0.6, 0.7] }, { name: 'glow', alphaMode: 'blend' as const, alpha: 0.5 }];
const LIGHTS = [
  { kind: 'directional' as const, direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { cascades: 2, distance: 80 } },
  { kind: 'spot' as const, position: [0, 12, 0], direction: [0, -1, 0], color: [1, 1, 1], intensity: 40, range: 40, innerAngle: 0.5, outerAngle: 1, castShadows: true },
  // A short range in the middle of the field: it, not a face's frustum, ends what a face keeps.
  { kind: 'point' as const, position: [5, 4, 5], color: [1, 1, 1], intensity: 40, range: 14, castShadows: true },
];

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

function place(random: () => number): StaticInstanceDesc {
  const stretched = random() < 0.15;
  return {
    mesh: Math.floor(random() * 2), position: [(random() - 0.5) * 200, random() * 3, (random() - 0.5) * 200],
    ...(stretched ? { scale: [random() < 0.5 ? -2 : 3, 1, 0.5] as [number, number, number] } : {}),
    ...(random() < 0.2 ? { castShadows: false } : {}),
    ...(random() < 0.3 ? { materials: [1] } : random() < 0.1 ? { materials: [2] } : {}),
  };
}

/** As place, without a per-axis scale, which a scene edit does not add yet. */
function unstretched(random: () => number): StaticInstanceDesc {
  const { scale: _, ...rest } = place(random);
  return rest;
}

function content(seed: number, n: number): SceneContent {
  const random = rng(seed);
  return { meshes: MESHES, materials: MATERIALS, statics: Array.from({ length: n }, () => place(random)), lights: LIGHTS };
}

function aim(camera: Camera, random: () => number): void {
  lookAt(camera, (random() - 0.5) * 240, 2 + random() * 30, (random() - 0.5) * 240, (random() - 0.5) * 100, 0, (random() - 0.5) * 100);
}

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

async function publish(engine: Engine, scene: Scene, stage: (e: ReturnType<Scene['edit']>) => void): Promise<void> {
  const edit = scene.edit();
  stage(edit);
  // Both scenes must draw the same warm-up frame after the edit. An inactive light does not rebuild its caster lists.
  const done = edit.commit({ budgetMs: Number.MAX_VALUE });
  await settle();
  engine.frame(scene, engine.createCamera(), 16);
  await done;
}

async function withHierarchy<T>(force: boolean, build: () => Promise<T>): Promise<T> {
  CULL_HIERARCHY.force = force;
  try { return await build(); } finally { CULL_HIERARCHY.force = null; }
}

const glEngine = async (): Promise<Engine> =>
  createEngine(new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 320, 180).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });

/** The camera's draws and every shadow view's list. */
function glLists(scene: Scene) {
  const gl = scene.internal as unknown as GlRenderScene, d = gl.dynamic, s = gl.shadows;
  const listOf = (l: typeof d.list): number[] => Array.from(l.data.subarray(0, l.count * DRAW_FIELDS));
  return {
    draws: listOf(d.list), order: Array.from(d.drawOrder.subarray(0, d.visibleItems)), culled: d.culled, triangles: d.triangles,
    shadows: s.lists.slice(0, s.viewCount).map((l, v) => {
      let n = 0;
      for (let k = 0; k < l.count; k++) n += l.data[k * DRAW_FIELDS + 4];
      return { draws: listOf(l), order: Array.from(s.order.subarray(v * s.itemCapacity, v * s.itemCapacity + n)) };
    }),
  };
}

test('webgl2: with static groups the camera and every shadow view list what they list without, before and after edits', async () => {
  for (const editable of [false, true]) {
    const make = async (force: boolean) => {
      const engine = await glEngine();
      const scene = await withHierarchy(force, () => engine.createScene(content(7, 600), { editable } as SceneOptions));
      return { engine, scene, camera: engine.createCamera() };
    };
    const flat = await make(false), grouped = await make(true);
    assert.equal((flat.scene.internal as unknown as GlRenderScene).dynamic.groups, null);
    const groups = (grouped.scene.internal as unknown as GlRenderScene).dynamic.groups!;
    assert.ok(groups.members > 100, `${groups.members} members`);
    // Every view through the groups, however much it keeps.
    groups.share = 1;
    const compare = (seed: number, note: string): void => {
      const random = rng(seed);
      let kept = 0;
      for (let v = 0; v < 12; v++) {
        const state = Math.floor(random() * 1e9);
        for (const side of [flat, grouped]) {
          aim(side.camera, rng(state));
          side.engine.frame(side.scene, side.camera, 16 * v);
        }
        const a = glLists(flat.scene), b = glLists(grouped.scene);
        assert.deepEqual(b, a, `${note} view ${v}`);
        assert.ok(a.shadows.length > 2);
        kept += a.order.length;
      }
      assert.ok(kept > 0, `${note}: nothing seen`);
    };
    compare(3, `editable ${editable}`);
    if (!editable) continue;
    for (const side of [flat, grouped]) {
      const random = rng(21);
      await publish(side.engine, side.scene, (e) => { e.addStatics(Array.from({ length: 80 }, () => ({ ...unstretched(random), group: 1 }))); });
    }
    compare(4, 'after adds');
    for (const side of [flat, grouped]) await publish(side.engine, side.scene, (e) => { e.removeStatics(0); });
    compare(5, 'after removing the build\'s statics');
  }
});

const gpuLists = (scene: Scene) => {
  const rs = scene.internal as unknown as RenderScene, sys = rs.shadows, n = rs.world.chunkCount;
  return {
    visible: Array.from(rs.vis.visible.subarray(0, rs.vis.visibleCount)), blend: Array.from(rs.vis.blend.subarray(0, rs.vis.blendCount)),
    shadows: Array.from({ length: sys.viewCount }, (_, v) => Array.from(sys.chunkList.subarray(v * n, v * n + sys.chunkCount[v]))),
  };
};

/** A canvas of its own for each of two engines that draw in turn: the later engine holds a canvas they would share. */
const ownCanvas = (fake: ReturnType<typeof installFakeWebGpu>): HTMLCanvasElement => ({ ...fake.canvas }) as HTMLCanvasElement;

test('webgpu: with the chunk tree the camera and every shadow view list the chunks they list without, before and after edits', async () => {
  const fake = installFakeWebGpu();
  try {
    const make = async (force: boolean) => {
      const engine = await createEngine(ownCanvas(fake), { tier: 'high' });
      const scene = await withHierarchy(force, () => engine.createScene(content(11, 500), { editable: true, chunkSize: 8 }));
      return { engine, scene, camera: engine.createCamera() };
    };
    const flat = await make(false), tree = await make(true);
    assert.equal((flat.scene.internal as unknown as RenderScene).world.tree, null);
    const world = (tree.scene.internal as unknown as RenderScene).world;
    assert.ok(world.tree !== null && world.chunkCount > 100, `${world.chunkCount} chunks`);
    const compare = (seed: number, note: string): void => {
      const random = rng(seed);
      let kept = 0, casters = 0;
      for (let v = 0; v < 16; v++) {
        const state = Math.floor(random() * 1e9);
        for (const side of [flat, tree]) {
          aim(side.camera, rng(state));
          side.engine.frame(side.scene, side.camera, 16 * v);
        }
        const a = gpuLists(flat.scene), b = gpuLists(tree.scene);
        assert.deepEqual(b, a, `${note} view ${v}`);
        kept += a.visible.length;
        casters += a.shadows.reduce((s, l) => s + l.length, 0);
      }
      assert.ok(kept > 0 && (casters > 0 || note !== 'built'), `${note}: kept ${kept}, casters ${casters}`);
    };
    compare(2, 'built');
    for (const side of [flat, tree]) {
      const random = rng(33);
      await publish(side.engine, side.scene, (e) => {
        e.addStatics(Array.from({ length: 40 }, () => ({ ...unstretched(random), group: 1, position: [300 + random() * 100, 0, random() * 100] as [number, number, number] })));
      });
    }
    compare(6, 'after new chunks');
    for (const side of [flat, tree]) await publish(side.engine, side.scene, (e) => { e.removeStatics(0); });
    compare(8, 'after emptied chunks');
    flat.engine.destroy();
    tree.engine.destroy();
  } finally {
    fake.restore();
  }
});

// --- Cutoffs -----------------------------------------------------------------------------------------------------

/** A unit quad at the origin: its cull sphere is centred on the origin with radius |centre| + half diagonal = √2. */
test('webgpu: an editable scene that edits take past the count gets the chunk tree, and lists what the flat loop lists', async () => {
  const fake = installFakeWebGpu(), threshold = CULL_HIERARCHY.chunks;
  try {
    const make = async () => {
      const engine = await createEngine(ownCanvas(fake), { tier: 'high' });
      const scene = await engine.createScene(content(11, 100), { editable: true, chunkSize: 8 });
      return { engine, scene, camera: engine.createCamera(), world: (scene.internal as unknown as RenderScene).world };
    };
    const grown = await make();
    const built = grown.world.chunkCount;
    CULL_HIERARCHY.chunks = built + 20;
    assert.equal(grown.world.tree, null);
    const flat = await make();
    const random = rng(5);
    const added = Array.from({ length: 60 }, (_, i) => ({ ...unstretched(random), group: 1, position: [300 + i * 16, 0, 0] as [number, number, number] }));
    await publish(grown.engine, grown.scene, (e) => { e.addStatics(added); });
    assert.ok(grown.world.chunkCount >= built + 20, `${grown.world.chunkCount} chunks`);
    assert.ok(grown.world.tree !== null);
    CULL_HIERARCHY.force = false;
    await publish(flat.engine, flat.scene, (e) => { e.addStatics(added); });
    assert.equal(flat.world.tree, null);
    const views = rng(9);
    let kept = 0;
    for (let v = 0; v < 16; v++) {
      const state = Math.floor(views() * 1e9);
      for (const side of [flat, grown]) {
        aim(side.camera, rng(state));
        side.engine.frame(side.scene, side.camera, 16 * v);
      }
      const want = gpuLists(flat.scene);
      assert.deepEqual(gpuLists(grown.scene), want, `view ${v}`);
      kept += want.visible.length;
    }
    assert.ok(kept > 0);
    flat.engine.destroy();
    grown.engine.destroy();
  } finally {
    CULL_HIERARCHY.chunks = threshold;
    CULL_HIERARCHY.force = null;
    fake.restore();
  }
});

const ONE: SceneContent = { meshes: [quad('one', 1)], materials: [{ name: 'a' }], lights: [LIGHTS[0]] };

test('webgl2: a cutoff by distance hides beyond hideBeyond and shows again only within showWithin, from camera views only', async () => {
  const engine = await glEngine();
  const scene = await engine.createScene(ONE, { cutoff: { distance: { hideBeyond: 50, showWithin: 40 } }, keepMergedSources: true });
  scene.add(0);
  const camera = engine.createCamera();
  const at = (z: number): number => {
    lookAt(camera, 0, 0, z, 0, 0, 0);
    engine.frame(scene, camera, 0);
    return (scene.internal as unknown as GlRenderScene).dynamic.visibleItems;
  };
  // The distance is to the sphere: z − √2.
  assert.equal(at(30), 1);
  assert.equal(at(48), 1, 'between the thresholds it stays as it was: shown');
  assert.equal(at(60), 0);
  assert.equal(at(48), 0, 'between the thresholds it stays as it was: hidden');
  const gl = scene.internal as unknown as GlRenderScene;
  assert.ok(gl.shadows.lists.slice(0, gl.shadows.viewCount).some((l) => l.count > 0), 'it still casts its shadow');
  assert.equal(at(35), 1);
  engine.destroy();
});

test('webgl2: a cutoff by size counts output pixels of the view', async () => {
  const engine = await glEngine();
  const scene = await engine.createScene(ONE, { cutoff: { size: { hideBelow: 10, showAbove: 20 } }, keepMergedSources: true });
  scene.add(0);
  const camera = engine.createCamera({ fovY: Math.PI / 2 });
  const at = (z: number): number => {
    lookAt(camera, 0, 0, z, 0, 0, 0);
    engine.frame(scene, camera, 0);
    return (scene.internal as unknown as GlRenderScene).dynamic.visibleItems;
  };
  // 180 output rows, fovY 90°: height = 180 · √2 / √(z² − 2) pixels: 25.6 at z = 10, 14.2 at z = 18, 6.4 at z = 40.
  assert.equal(at(10), 1);
  assert.equal(at(18), 1);
  assert.equal(at(40), 0);
  assert.equal(at(18), 0);
  assert.equal(at(10), 1);
  engine.destroy();
});

test('webgpu: a cutoff drops whole chunks from the camera and keeps them in the shadow views', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    const statics = [{ mesh: 0, position: [0, 0, 0] as [number, number, number] }, { mesh: 0, position: [0, 0, -100] as [number, number, number] }];
    const scene = await engine.createScene({ ...ONE, statics }, { cutoff: { distance: { hideBeyond: 50, showWithin: 40 } } });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 10, 0, 0, 0);
    engine.frame(scene, camera, 0);
    const rs = scene.internal as unknown as RenderScene;
    assert.equal(rs.world.chunkCount, 2);
    assert.equal(rs.vis.visibleCount, 1);
    assert.ok(rs.shadows.chunkCount.reduce((a, b) => a + b, 0) > 0);
    lookAt(camera, 0, 0, -70, 0, 0, -100);
    engine.frame(scene, camera, 16);
    assert.equal(rs.vis.visibleCount, 1);
    engine.destroy();
  } finally {
    fake.restore();
  }
});

test('a cutoff with no gap, no criterion or a bad number is refused', async () => {
  const engine = await glEngine();
  for (const [cutoff, message] of [
    [{}, /at least one/],
    [{ size: { hideBelow: 4, showAbove: 4 } }, /hideBelow < showAbove/],
    [{ size: { hideBelow: 0, showAbove: 4 } }, /0 < hideBelow/],
    [{ distance: { hideBeyond: 10, showWithin: 20 } }, /showWithin < hideBeyond/],
    [{ distance: { hideBeyond: NaN, showWithin: 20 } }, /showWithin < hideBeyond/],
  ] as const) {
    await assert.rejects(engine.createScene(ONE, { cutoff } as SceneOptions), message);
  }
  engine.destroy();
});
