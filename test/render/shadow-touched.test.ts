// Which shadow views prepareShadowViews leaves alone (src/render/shadow-frame.ts), against a model on both backends:
// after every frame of random spawns, removals, moves, hides, casting toggles, joint writes, material swaps, light
// moves and camera turns, what was last drawn into every live view equals what a plain cull of the set says it holds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { INSTANCE_FLOATS, I_JOINT_OFFSET, STRETCH_FLOATS, TRANSFORM_FLOATS } from '../../src/render/instance-layout.ts';
import { LIGHT_FLOATS, L_POS } from '../../src/render/lights.ts';
import { keyClass } from '../../src/render/sort.ts';
import { ALPHA_MASK } from '../../src/render/materials.ts';
import { LAYOUT_SKINNED, type MeshArena } from '../../src/render/meshes.ts';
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

const content = (): SceneContent => ({
  meshes: [cube('box', 1, 1), cube('pole', 0.4, 4), skinned()],
  textures: [{ name: 't', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64).fill(255) } }],
  materials: [{ name: 'a' }, { name: 'cut', colorTexture: 0, alphaMode: 'mask' }, { name: 'clear', alphaMode: 'blend' }, { name: 'b', color: [1, 0, 0] }],
  statics: [],
  lights: [
    { kind: 'spot', position: [-8, 5, 0], direction: [0, -1, 0], intensity: 40, range: 9, innerAngle: 0.5, outerAngle: 0.8, castShadows: true },
    { kind: 'spot', position: [8, 5, -4], direction: [0, -1, 0.2], intensity: 40, range: 9, innerAngle: 0.5, outerAngle: 0.8, castShadows: true },
    { kind: 'point', position: [0, 2, 8], intensity: 20, range: 7, castShadows: true },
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
    if (set.handles[h] === 0 || set.visible[h] === 0 || set.castShadow[h] === 0) continue;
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

interface Start { engine: Engine; scene: Scene; restore(): void }
async function start(backend: 'webgl2' | 'webgpu'): Promise<Start> {
  if (backend === 'webgl2') {
    const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend, tier: 'high', fixedDt: 1 / 60 });
    return { engine, scene: await engine.createScene(content(), { maxInstances: 600 }), restore: () => { engine.destroy(); } };
  }
  const gpu = installFakeWebGpu();
  const engine = await createEngine(gpu.canvas, { tier: 'high', fixedDt: 1 / 60 });
  return { engine, scene: await engine.createScene(content(), { maxInstances: 600 }), restore: () => { engine.destroy(); gpu.restore(); } };
}

/** How many times each thing was done over every seed, to show the run does them all. */
type Tally = Map<string, number>;

function run(at: Start, seed: number, frames: number, tally: Tally): void {
  const { engine, scene } = at;
  const random = (n: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  const camera: Camera = engine.createCamera(), second = engine.createCamera();
  lookAt(camera, 0, 14, 18, 0, 0, 0);
  lookAt(second, -30, 6, 0, -40, 0, 0);
  // Places about the lights: most in no view but a cascade, some out of every one.
  const place = (): [number, number, number] => (random(8) === 0 ? [200 + random(50), 0, 0] : [random(33) - 16, random(3), random(29) - 12]);
  const rigs = [scene.allocateJoints(2), scene.allocateJoints(2), scene.allocateJoints(2)];
  const live: Instance[] = [];
  const spawn = (): void => {
    const mesh = random(3);
    live.push(scene.add(mesh, {
      position: place(), materials: [[0, 0, 1, 3, 2][random(5)]], castShadows: random(4) !== 0, visible: random(5) !== 0,
      ...(mesh === 2 ? { jointOffset: random(4) === 0 ? 0 : rigs[random(3)] } : {}),
    }));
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
    ['light moves', 2, () => { lights[random(3)].set({ position: [random(17) - 8, 2 + random(4), random(13) - 6] }); }],
    ['light off or on', 2, () => { const l = lights[random(4)]; l.intensity = l.intensity === 0 ? 20 : 0; }],
    ['camera turns', 2, () => { lookAt(camera, random(9) - 4, 14, 18, random(9) - 4, 0, 0); }],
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
  for (let frame = 0; frame < frames; frame++) {
    // Most frames change one thing or two, some nothing.
    for (let n = [0, 1, 1, 1, 2, 3][random(6)]; n > 0; n--) {
      let pick = random(total);
      const op = OPS.find((o) => (pick -= o[1]) < 0)!;
      tally.set(op[0], (tally.get(op[0]) ?? 0) + 1);
      op[2]();
    }
    // Now and then the other camera, from which the lights are out of view.
    engine.frame(scene, random(25) === 0 ? second : camera, time += 16);
    const { shadows: sys } = inside(scene);
    const updated = new Set(sys.updateList.subarray(0, sys.updateCount));
    for (let v = 0; v < sys.viewCount; v++) {
      if (sys.liveValid[v] === 0) continue;
      const want = plain(scene, v), now = listed(scene, v);
      if (updated.has(v)) drawn[v] = now;
      const where = `frame ${frame}, view ${v}`;
      assert.equal(now.join('\n'), want.join('\n'), `${where}: its draws`);
      assert.equal(drawn[v].join('\n'), want.join('\n'), `${where}: what was last drawn into it`);
      tally.set(updated.has(v) ? 'views drawn' : 'views left', (tally.get(updated.has(v) ? 'views drawn' : 'views left') ?? 0) + 1);
    }
  }
}

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(`${backend}: over random frames every live shadow view holds what a plain cull says, drawn or left alone`, async () => {
    const tally: Tally = new Map();
    for (let seed = 1; seed <= 12; seed++) {
      const at = await start(backend);
      try { run(at, seed * 7919, 250, tally); } catch (error) { throw new Error(`seed ${seed}: ${(error as Error).message.slice(0, 600)}`); } finally { at.restore(); }
    }
    for (const [name, n] of tally) assert.ok(n > 40, `${name}: ${n}`);
    assert.ok(tally.get('views left')! > tally.get('views drawn')! / 4, JSON.stringify([...tally]));
  });
}
