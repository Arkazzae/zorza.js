// Which shadow views prepareShadowViews leaves alone (src/render/shadow-frame.ts), against a model on both backends:
// after every frame of random spawns, removals, moves, hides, casting toggles, joint writes, material swaps, light
// moves, moved shadows, mesh replacements and camera turns, what was last drawn into every live view in sight equals what
// a plain cull of the set says it holds. A second run draws two cameras in one frame, one of the lamps in only one of
// them: that lamp keeps its views while the other camera draws.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { hasShadow, moveShadow, setShadowStrength } from '../../src/scene/shadow-slots.ts';
import { INSTANCE_FLOATS, I_JOINT_OFFSET, STRETCH_FLOATS, TRANSFORM_FLOATS } from '../../src/render/instance-layout.ts';
import { LIGHT_FLOATS, L_POS } from '../../src/render/lights.ts';
import { keyClass } from '../../src/render/sort.ts';
import { ALPHA_MASK } from '../../src/render/materials.ts';
import { CULL_HIERARCHY } from '../../src/render/static-merge.ts';
import { LAYOUT_SKINNED, MORPH_WORDS, type MeshArena } from '../../src/render/meshes.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import { SHADOW_CASCADE, type ShadowViews } from '../../src/render/shadow-views.ts';
import { DRAW_FIELDS, D_FIRST_INSTANCE, D_INSTANCE_COUNT } from '../../src/render/draw-list.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const cube = (name: string, w: number, h: number) => {
  const shape = box(w, h, w);
  return buildMesh({ name, positions: shape.positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs });
};
/** A box of two joints: its lower corners follow the first, its upper ones the second. */
const skinned = () => {
  const shape = box(0.5, 1.5, 0.5), count = shape.positions.length / 3;
  return buildMesh({
    name: 'rig', positions: shape.positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs,
    joints: Array.from({ length: count * 4 }, (_, i) => (i % 4 === 0 && shape.positions[(i >> 2) * 3 + 1] > 0 ? 1 : 0)),
    weights: Array.from({ length: count * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)),
  });
};

/** A box with one morph target that moves every vertex up. */
const morphed = () => {
  const mesh = cube('soft', 0.8, 0.8);
  return { ...mesh, morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(mesh.vertexCount * MORPH_WORDS[1] * 4), scales: [1, 1, 1] } };
};

const content = (): SceneContent => ({
  meshes: [cube('box', 1, 1), { ...cube('pole', 0.4, 4), stretch: true }, skinned(), morphed()],
  textures: [{ name: 't', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64).fill(255) } }],
  materials: [{ name: 'a' }, { name: 'cut', colorTexture: 0, alphaMode: 'mask' }, { name: 'clear', alphaMode: 'blend' }, { name: 'b', color: [1, 0, 0] }],
  // Stationary casters for the instance groups.
  statics: Array.from({ length: 120 }, (_, i) => ({ mesh: 0, position: [(i % 12) * 3 - 16, 0, Math.floor(i / 12) * 3 - 14] as const })),
  lights: [
    { kind: 'spot', position: [-8, 5, 0], direction: [0, -1, 0], intensity: 40, range: 9, innerAngle: 0.5, outerAngle: 0.8, castShadows: true, shadow: { resolution: 0.5 } },
    { kind: 'spot', position: [8, 5, -4], direction: [0, -1, 0.2], intensity: 40, range: 9, innerAngle: 0.5, outerAngle: 0.8, castShadows: true, shadow: { resolution: 0.5 } },
    { kind: 'point', position: [0, 2, 8], intensity: 20, range: 7, castShadows: true },
    { kind: 'spot', position: [0, 5, -8], direction: [0, -1, 0], intensity: 40, range: 9, innerAngle: 0.5, outerAngle: 0.8, shadow: { resolution: 0.5 } },
    { kind: 'directional', direction: [-0.3, -1, -0.4], intensity: 2, castShadows: true, shadow: { cascades: 2, distance: 30 } },
  ],
});

interface Internals { dynamic: DynamicSet; arena: MeshArena; shadows: ShadowViews; lights: { f32: Float32Array } }
const inside = (scene: Scene): Internals => scene.internal as unknown as Internals;

/** What one caster item puts into a shadow map. */
function cast(scene: Scene, it: number): string {
  const { dynamic: set, arena } = inside(scene), h = set.itemInstance[it];
  const t = set.transforms.subarray(h * TRANSFORM_FLOATS, (h + 1) * TRANSFORM_FLOATS);
  let s = `${set.handles[h]}:${set.itemGeometry[it]}:${t.join()}`;
  if (set.st !== null) s += `:${set.st.ratios.subarray(h * STRETCH_FLOATS, h * STRETCH_FLOATS + 3).join()}`;
  if (keyClass(set.itemKey[it]) === ALPHA_MASK) s += `:alpha ${set.tint[h * 4 + 3]} uv ${set.uvx?.values.subarray(h * 4, h * 4 + 4).join() ?? '1,1,0,0'}`;
  if (arena.meshLayout[set.mesh[h]] === LAYOUT_SKINNED) {
    const off = set.recordsU32[it * INSTANCE_FLOATS + I_JOINT_OFFSET];
    s += `:joints ${scene.joints.subarray(off * 12, (off + 2) * 12).join()}`;
  }
  return s;
}

/** View v by plain comparisons over every live instance, without the set's sorted list. */
function plain(scene: Scene, v: number): string[] {
  const { dynamic: set, shadows: sys, lights } = inside(scene);
  const planes = sys.planes[v], local = sys.kind[v] !== SHADOW_CASCADE, o = sys.lightOf[v] * LIGHT_FLOATS + L_POS, out: string[] = [];
  for (let h = 1; h < set.count; h++) {
    if ((set.handles[h] === 0 && set.staticSlot[h] === 0) || set.visible[h] === 0 || set.castShadow[h] === 0) continue;
    const t = h * TRANSFORM_FLOATS, x = set.transforms[t], y = set.transforms[t + 1], z = set.transforms[t + 2], rad = set.cullRadius[h] * set.transforms[t + 3];
    let kept = true;
    for (let p = 0; p < 20; p += 4) if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] + rad < 0) kept = false;
    if (kept && local) {
      const dx = x - lights.f32[o], dy = y - lights.f32[o + 1], dz = z - lights.f32[o + 2], r = lights.f32[o + 3] + rad;
      kept = dx * dx + dy * dy + dz * dz <= r * r;
    }
    if (!kept) continue;
    let it = set.firstItem[h];
    for (let s = 0; s < set.itemCount[h]; s++, it = set.itemNext[it]) if (keyClass(set.itemKey[it]) <= ALPHA_MASK) out.push(cast(scene, it));
  }
  return out.sort();
}

/** What view v's draws name now. */
function listed(scene: Scene, v: number): string[] {
  const { shadows: sys } = inside(scene), list = sys.lists[v], out: string[] = [];
  for (let d = 0; d < list.count; d++) {
    const first = list.data[d * DRAW_FIELDS + D_FIRST_INSTANCE];
    for (let k = 0; k < list.data[d * DRAW_FIELDS + D_INSTANCE_COUNT]; k++) out.push(cast(scene, sys.order[first + k]));
  }
  return out.sort();
}

interface Start { engine: Engine; scene: Scene; webgpu: boolean; restore(): void }
async function start(backend: 'webgl2' | 'webgpu', scenery: SceneContent = content()): Promise<Start> {
  // Instance groups (cull-tree.ts) from the first static on.
  CULL_HIERARCHY.force = true;
  const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
  const canvas = gpu === null ? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas : gpu.canvas;
  const engine = await createEngine(canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
  const scene = await engine.createScene(scenery, { maxInstances: 600, editable: true, mergeStatics: false, shadowCasters: 6 });
  // WebGL 2 keeps its statics in the dynamic set, where the groups stand in front of the flat loop.
  if (backend === 'webgl2') assert.ok(inside(scene).dynamic.groups !== null);
  return { engine, scene, webgpu: gpu !== null, restore: () => { engine.destroy(); gpu?.restore(); CULL_HIERARCHY.force = null; } };
}

/** Every time the shadow views are gone through, `after` runs: after each camera of a view list too. */
function watch(scene: Scene, after: () => void): void {
  const sys = inside(scene).shadows as { frame: NonNullable<ShadowViews['frame']> };
  const frame = sys.frame;
  sys.frame = {
    ...frame,
    prepareShadowViews: (...args: Parameters<typeof frame.prepareShadowViews>) => { frame.prepareShadowViews(...args); after(); },
  };
}

/** How many times each thing was done over every seed, to show the run does them all. */
type Tally = Map<string, number>;

async function run(at: Start, seed: number, frames: number, tally: Tally, twoViews: boolean): Promise<void> {
  const { engine, scene, webgpu } = at;
  const random = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  const camera: Camera = engine.createCamera(), second = engine.createCamera();
  lookAt(camera, 0, 14, 18, 0, 0, 0);
  lookAt(second, -30, 6, 0, -40, 0, 0);
  // Two halves of one canvas: the first camera sees the lamps at the left and the middle, the other the one at the right.
  const list = twoViews ? await engine.prepareViews(scene, [
    { camera, rect: { x: 0, y: 0, width: 32, height: 48 } },
    { camera: second, rect: { x: 32, y: 0, width: 32, height: 48 } },
  ]) : null;
  if (twoViews) {
    lookAt(camera, -18, 8, 10, -8, 0, 0);
    lookAt(second, 18, 8, 6, 8, 0, -4);
  }
  // Places about the lights: most in no view but a cascade, some out of every one.
  const place = (): [number, number, number] => (random(8) === 0 ? [200 + random(50), 0, 0] : [random(33) - 16, random(3), random(29) - 12]);
  const rigs = [scene.allocateJoints(2), scene.allocateJoints(2), scene.allocateJoints(2)];
  const live: Instance[] = [], meshOf = new WeakMap<Instance, number>();
  const spawn = (): void => {
    const mesh = random(4);
    const added = scene.add(mesh, {
      position: place(), materials: [[0, 0, 1, 3, 2][random(5)]], castShadows: random(4) !== 0, visible: random(5) !== 0,
      ...(mesh === 2 ? { jointOffset: random(4) === 0 ? 0 : rigs[random(3)] } : {}),
    });
    meshOf.set(added, mesh);
    live.push(added);
  };
  for (let i = 0; i < 40; i++) spawn();
  const drawn: string[][] = [];
  let time = 0;
  const lights = scene.lights;
  const OPS: [string, number, () => void][] = [
    ['spawn', 4, () => { if (live.length < 400) spawn(); }],
    ['remove', 4, () => { if (live.length > 5) live.splice(random(live.length), 1)[0].remove(); }],
    ['move', 14, () => { live[random(live.length)].position.set(...place()); }],
    ['nudge', 14, () => { const i = live[random(live.length)]; i.position.x += 0.125; }],
    ['scale', 3, () => { live[random(live.length)].scale = 0.5 + random(5) * 0.5; }],
    ['scale an axis', 3, () => {
      const poles = live.filter((i) => meshOf.get(i) === 1);
      if (poles.length === 0) return;
      poles[random(poles.length)].scale = [1, 0.5 + random(4) * 0.5, 1 + random(3)];
      tally.set('axis scaled', (tally.get('axis scaled') ?? 0) + 1);
    }],
    ['morph weights', 3, () => {
      const soft = live.filter((i) => meshOf.get(i) === 3);
      if (soft.length === 0) return;
      soft[random(soft.length)].setMorphWeights([random(5) / 4]);
      tally.set('weights set', (tally.get('weights set') ?? 0) + 1);
    }],
    ['hide or show', 4, () => { const i = live[random(live.length)]; i.visible = !i.visible; }],
    ['casting', 4, () => { const i = live[random(live.length)]; i.castShadows = !i.castShadows; }],
    ['joints of a rig', 12, () => {
      const rig = rigs[random(3)], joint = rig + random(2);
      scene.joints.set([1, 0, 0, random(9) / 8, 0, 1, 0, random(9) / 8, 0, 0, 1, 0], joint * 12);
      scene.markJoints(joint, 1);
    }],
    ['material', 4, () => { live[random(live.length)].material = [0, 1, 2, 3][random(4)]; }],
    ['tint alpha', 3, () => { live[random(live.length)].tint = [1, 1, 1, 0.25 * (1 + random(4))]; }],
    ['uv transform', 3, () => { live[random(live.length)].uvOffset.x = random(4) / 4; }],
    ['light moves', 2, () => { lights[random(4)].set({ position: [random(17) - 8, 2 + random(4), random(13) - 6] }); }],
    ['light off or on', 2, () => { const l = lights[random(5)]; l.intensity = l.intensity === 0 ? 20 : 0; }],
    ['shadow moves', 2, () => {
      const spots = [lights[0], lights[1], lights[3]];
      const free = spots.filter((l) => !hasShadow(scene, l));
      moveShadow(scene, spots.filter((l) => hasShadow(scene, l))[random(2)], free[0]);
    }],
    ['shadow strength', 2, () => {
      const held = [lights[0], lights[1], lights[2], lights[3]].filter((l) => hasShadow(scene, l));
      setShadowStrength(scene, held[random(held.length)], random(3) / 2);
    }],
    ['camera turns', 2, () => { if (!twoViews) lookAt(camera, random(9) - 4, 14, 18, random(9) - 4, 0, 0); }],
    ['many move', 1, () => { for (let k = 0; k < 160; k++) live[random(live.length)].position.set(...place()); }],
    // The bulk path: a range of slots written and marked, the instance's among them.
    ['bulk move', 2, () => {
      const i = live[random(live.length)];
      for (let h = i.slot; h < i.slot + 4; h++) scene.transforms[h * TRANSFORM_FLOATS] += 0.25;
      scene.markMoved(i.slot, 4);
    }],
    ['many spawn', 1, () => { if (live.length < 200) for (let k = 0; k < 150; k++) spawn(); }],
  ];
  const total = OPS.reduce((n, o) => n + o[1], 0);
  let frame = 0;
  watch(scene, () => {
    const { shadows: sys } = inside(scene);
    const updated = new Set(sys.updateList.subarray(0, sys.updateCount));
    for (let v = 0; v < sys.viewCount; v++) {
      // An unseen lamp's view is checked when a camera sees it again. Only its moving casters are lost to a page copy.
      if (sys.away[v] !== 0) {
        if (webgpu && sys.away[v] > sys.others && sys.pageUpdates[sys.page[v]] > 0 && sys.lists[v].count > 0) delete drawn[v];
        const name = sys.liveValid[v] === 0 ? 'views out of sight' : 'views kept out of sight';
        tally.set(name, (tally.get(name) ?? 0) + 1);
        continue;
      }
      if (sys.liveValid[v] === 0) continue;
      const want = plain(scene, v), now = listed(scene, v);
      if (updated.has(v)) drawn[v] = now;
      const where = `frame ${frame}, view ${v}`;
      assert.equal(now.join('\n'), want.join('\n'), `${where}: its draws`);
      assert.equal(drawn[v]?.join('\n'), want.join('\n'), `${where}: what was last drawn into it`);
      const name = updated.has(v) ? 'views drawn' : 'views left';
      tally.set(name, (tally.get(name) ?? 0) + 1);
    }
  });
  const draw = (): void => {
    if (list !== null) engine.frameViews(scene, list, time += 16);
    // Now and then the other camera, from which the lights are out of view.
    else engine.frame(scene, random(25) === 0 ? second : camera, time += 16);
  };
  for (; frame < frames; frame++) {
    // An edit replaces a mesh of casters now and then; its commit takes frames of its own, each checked as the others.
    if (random(60) === 0) {
      const edit = scene.edit();
      edit.replaceMesh(0, cube('box', 0.5 + random(3), 1));
      let done = false, failed: unknown = null;
      const committed = edit.commit().then(() => { done = true; }, (error: unknown) => { done = true; failed = error; });
      for (let k = 0; k < 60 && !done; k++) {
        await new Promise((r) => setImmediate(r));
        draw();
      }
      await committed;
      if (failed !== null) throw failed;
      tally.set('mesh replaced', (tally.get('mesh replaced') ?? 0) + 1);
    }
    // Most frames change one thing or two, some nothing.
    for (let n = [0, 1, 1, 1, 2, 3][random(6)]; n > 0; n--) {
      let pick = random(total);
      const op = OPS.find((o) => (pick -= o[1]) < 0)!;
      tally.set(op[0], (tally.get(op[0]) ?? 0) + 1);
      op[2]();
    }
    draw();
  }
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  for (const twoViews of [false, true]) {
    test(`${backend}: over random frames ${twoViews ? 'of a two-camera view list ' : ''}every live shadow view holds what a plain cull says, drawn or left alone`, async () => {
      const tally: Tally = new Map();
      for (let seed = 1; seed <= (twoViews ? 6 : 12); seed++) {
        const at = await start(backend);
        try { await run(at, seed * 7919, 250, tally, twoViews); } catch (error) { throw new Error(`seed ${seed}: ${(error as Error).stack!.slice(0, 900)}`); } finally { at.restore(); }
      }
      for (const name of ['axis scaled', 'weights set', 'mesh replaced', 'views out of sight', 'views kept out of sight']) assert.ok(tally.has(name), name);
      for (const [name, n] of tally) assert.ok(n > (name === 'mesh replaced' || twoViews ? 5 : 30), `${name}: ${n}`);
      if (!twoViews) assert.ok(tally.get('views left')! > tally.get('views drawn')! / 4, JSON.stringify([...tally]));
    });
  }
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: a still scene of two cameras and six lamps draws no shadow view after its first frame`, async () => {
    const at = await start(backend, {
      ...content(),
      lights: [-18, -12, -6, 6, 12, 18].map((x) => (
        { kind: 'spot', position: [x, 5, 0], direction: [0, -1, 0], intensity: 40, range: 4, innerAngle: 0.5, outerAngle: 0.8, castShadows: true, shadow: { resolution: 0.5 } } as const)),
    });
    try {
      const { engine, scene } = at;
      for (let x = -18; x <= 18; x += 3) scene.add(0, { position: [x, 0.5, 0] });
      const left = engine.createCamera(), right = engine.createCamera();
      const list = await engine.prepareViews(scene, [
        { camera: left, rect: { x: 0, y: 0, width: 32, height: 48 } },
        { camera: right, rect: { x: 32, y: 0, width: 32, height: 48 } },
      ]);
      lookAt(left, -12, 4, 14, -12, 0, 0);
      lookAt(right, 12, 4, 14, 12, 0, 0);
      let drawn = 0, unseen = 0, frame = 0;
      watch(scene, () => {
        const sys = inside(scene).shadows;
        if (frame > 0) drawn += sys.updateCount;
        for (let v = 0; v < sys.viewCount; v++) if (sys.away[v] !== 0) unseen++;
      });
      for (; frame < 10; frame++) engine.frameViews(scene, list, frame * 16);
      assert.ok(unseen > 0, 'each camera leaves some lamp out');
      assert.equal(drawn, 0);
    } finally { at.restore(); }
  });
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: a lamp unseen while its page was drawn again holds its casters when it is seen again`, async () => {
    const at = await start(backend, {
      ...content(),
      lights: [-12, 12].map((x) => (
        { kind: 'spot', position: [x, 5, 0], direction: [0, -1, 0], intensity: 40, range: 6, innerAngle: 0.5, outerAngle: 0.8, castShadows: true, shadow: { resolution: 0.5 } } as const)),
    });
    try {
      const { engine, scene } = at, sys = inside(scene).shadows;
      assert.equal(sys.page[0], sys.page[1], 'the two lamps share a page');
      const mover = scene.add(0, { position: [-12, 0.5, 0] });
      scene.add(0, { position: [12, 0.5, 0] });
      const camera = engine.createCamera();
      let time = 0;
      const draw = (x: number, y: number): number[] => {
        lookAt(camera, x, y, 14, x, 0, 0);
        engine.frame(scene, camera, time += 16);
        return [...sys.updateList.subarray(0, sys.updateCount)];
      };
      assert.deepEqual(draw(0, 30), [0, 1]);
      mover.position.x += 0.125;
      assert.deepEqual(draw(-12, 4), [0]);
      assert.equal(sys.away[1], 1);
      // WebGPU copied the page's still casters over both tiles, WebGL 2 drew the one tile.
      assert.deepEqual(draw(0, 30), backend === 'webgpu' ? [1] : []);
      assert.deepEqual(draw(0, 30), []);
    } finally { at.restore(); }
  });
}
