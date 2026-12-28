// KHR_animation_pointer on material factors, lights, cameras and node visibility, through the packer, the reader and the
// players (pointer.ts, property-tracks.ts): clips are built from a GLB made here, played by createAnimPlayers, and the
// values the bound objects receive are compared with the file's keys, interpolated by hand.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { createAnimPlayers, type AnimPlayer } from '../../src/anim/player.ts';
import { loadAnimModel } from '../../src/anim/model-anim.ts';
import { bindProperties, type PropertyTargets } from '../../src/anim/property-tracks.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, fakePng } from './fixtures.ts';
import { engineWith } from '../scene/engine-with.ts';

const POSITIONS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const INDICES = [0, 1, 2, 0, 2, 3];

const pointer = (p: unknown): Record<string, unknown> => ({ path: 'pointer', extensions: { KHR_animation_pointer: { pointer: p } } });

interface Track {
  at: string;
  keys: number[];
  values: number[];
  type: string;
  interpolation?: string;
  componentType?: number;
  normalized?: boolean;
}

/** Two quads (materials 'paint' opaque with every factor, 'glow' blended), three lights and two cameras on nodes. */
function scene(animations: Record<string, Track[]>, extra: (g: GltfBuilder) => void = () => {}): Uint8Array {
  const g = new GltfBuilder();
  const image = g.texture(g.image(fakePng(4, 4, 1), 'image/png', 'data'));
  g.material({
    name: 'paint',
    pbrMetallicRoughness: { baseColorFactor: [0.5, 0.25, 1, 1], metallicFactor: 0.5, roughnessFactor: 0.75, metallicRoughnessTexture: { index: image } },
    occlusionTexture: { index: image, strength: 0.5 },
    normalTexture: { index: image, scale: 2 },
    emissiveFactor: [0.2, 0.4, 0.6],
    extensions: { KHR_materials_emissive_strength: { emissiveStrength: 2 } },
  });
  g.material({ name: 'glow', alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.5] } });
  const quad = (material: number, name: string): number => {
    const attributes = {
      POSITION: g.accessor(POSITIONS, 'VEC3', { minMax: true }), NORMAL: g.accessor(NORMALS, 'VEC3'),
      TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2'),
    };
    return g.mesh({ name, primitives: [{ attributes, indices: g.accessor(INDICES, 'SCALAR', { componentType: 5123 }), material }] });
  };
  const light = (i: number) => ({ extensions: { KHR_lights_punctual: { light: i } } });
  const nodes = [
    g.node({ name: 'a', mesh: quad(0, 'a') }),
    g.node({ name: 'b', mesh: quad(1, 'b'), extensions: { KHR_node_visibility: { visible: true } } }),
    g.node({ name: 'spot', ...light(0) }),
    g.node({ name: 'sun', ...light(1) }),
    g.node({ name: 'lamp', ...light(2) }),
    g.node({ name: 'eye', camera: 0 }),
    g.node({ name: 'map', camera: 1 }),
  ];
  g.json.extensions = {
    KHR_lights_punctual: {
      lights: [
        { type: 'spot', color: [1, 0.5, 0], intensity: 10, range: 8, spot: { innerConeAngle: 0.25, outerConeAngle: 0.5 } },
        { type: 'directional', intensity: 1 },
        { type: 'point', intensity: 3 },
      ],
    },
  };
  g.json.cameras = [
    { type: 'perspective', perspective: { yfov: 1, znear: 0.1 } },
    { type: 'orthographic', orthographic: { xmag: 4, ymag: 2.5, znear: 0.1, zfar: 100 } },
  ];
  for (const [name, tracks] of Object.entries(animations)) {
    g.animation({
      name,
      samplers: tracks.map((t) => ({
        input: g.accessor(t.keys, 'SCALAR', { minMax: true }),
        output: g.accessor(t.values, t.type, { componentType: t.componentType ?? 5126, normalized: t.normalized }),
        interpolation: t.interpolation ?? 'LINEAR',
      })),
      channels: tracks.map((t, i) => ({ sampler: i, target: pointer(t.at) })),
    });
  }
  g.json.extensionsUsed = ['KHR_animation_pointer', 'KHR_lights_punctual', 'KHR_node_visibility', 'KHR_materials_emissive_strength'];
  extra(g);
  g.scene(nodes);
  return g.glb();
}

const M = '/materials/0';
const L = '/extensions/KHR_lights_punctual/lights';
const VISIBLE = '/nodes/1/extensions/KHR_node_visibility/visible';
const bool = { type: 'SCALAR', componentType: 5121, interpolation: 'STEP' } as const;

/** Keys at 1 s and 3 s: before 1 s the first value holds, after 3 s the last. */
const ALL: Track[] = [
  { at: `${M}/pbrMetallicRoughness/roughnessFactor`, keys: [1, 3], values: [0.125, 0.875], type: 'SCALAR' },
  { at: `${M}/pbrMetallicRoughness/metallicFactor`, keys: [1, 3], values: [0.25, 1], type: 'SCALAR', interpolation: 'STEP' },
  { at: `${M}/pbrMetallicRoughness/baseColorFactor`, keys: [1, 3], values: [0, 0, 0, 0.25, 1, 0.5, 0.25, 0.75], type: 'VEC4' },
  // Cubic spline, per key in-tangent, value, out-tangent.
  { at: `${M}/emissiveFactor`, keys: [1, 3], values: [0, 0, 0, 0.1, 0.2, 0.3, 1, 0, 0, 0, 0, 0, 0.5, 0.6, 0.7, 0, 0, 0], type: 'VEC3', interpolation: 'CUBICSPLINE' },
  { at: `${M}/extensions/KHR_materials_emissive_strength/emissiveStrength`, keys: [1, 3], values: [1, 3], type: 'SCALAR' },
  { at: `${M}/normalTexture/scale`, keys: [1, 3], values: [0, 4], type: 'SCALAR' },
  // A normalised unsigned byte: 51 / 255 = 0.2, 255 / 255 = 1.
  { at: `${M}/occlusionTexture/strength`, keys: [1, 3], values: [51, 255], type: 'SCALAR', componentType: 5121, normalized: true },
  { at: '/materials/1/pbrMetallicRoughness/baseColorFactor', keys: [1, 3], values: [1, 1, 1, 0, 1, 1, 1, 1], type: 'VEC4' },
  { at: `${L}/0/color`, keys: [1, 3], values: [0, 1, 0, 1, 0, 1], type: 'VEC3' },
  { at: `${L}/0/intensity`, keys: [1, 3], values: [20, 40], type: 'SCALAR' },
  { at: `${L}/0/range`, keys: [1, 3], values: [4, 12], type: 'SCALAR' },
  { at: `${L}/0/spot/innerConeAngle`, keys: [1, 3], values: [0.1, 0.3], type: 'SCALAR' },
  { at: `${L}/0/spot/outerConeAngle`, keys: [1, 3], values: [0.6, 1], type: 'SCALAR' },
  { at: '/cameras/0/perspective/yfov', keys: [1, 3], values: [0.5, 1.5], type: 'SCALAR' },
  { at: '/cameras/1/orthographic/ymag', keys: [1, 3], values: [1, 5], type: 'SCALAR' },
  { at: VISIBLE, keys: [1, 2, 3], values: [1, 0, 1], ...bool },
];

interface Recorded {
  materials: Record<number, { color: number[]; alpha: number; emissive: number[]; metallic: number; roughness: number; normalScale: number; occlusionStrength: number; writes: number }>;
  lights: Record<number, { alive: boolean; color: number[]; intensity: number; range: number; innerAngle: number; outerAngle: number }>;
  cameras: Record<number, { fovY: number; height: number }>;
  visible: Map<number, boolean>;
}

/** Live objects that keep what was written to them, starting at values no file holds. */
function objects(): Recorded {
  const material = () => {
    const m = { color: [9, 9, 9], alpha: 9, emissive: [9, 9, 9], metallic: 9, roughness: 9, normalScale: 9, occlusionStrength: 9, writes: 0 };
    return new Proxy(m, {
      set(target, key, value) {
        (target as any)[key] = Array.isArray(value) ? value.slice() : value;
        if (key !== 'writes') target.writes++;
        return true;
      },
    });
  };
  const light = () => {
    const l = { alive: true, color: [9, 9, 9], intensity: 9, range: 9, innerAngle: 9, outerAngle: 9 };
    return new Proxy(l, { set(target, key, value) { (target as any)[key] = key === 'color' ? Array.from(value as number[]) : value; return true; } });
  };
  return { materials: { 0: material(), 1: material() }, lights: { 2: light(), 3: light(), 4: light() }, cameras: { 0: { fovY: 9, height: 9 }, 1: { fovY: 9, height: 9 } }, visible: new Map() };
}

async function open(bytes: Uint8Array, authored = true) {
  const built = buildPack([{ file: 'show.glb', bytes, authored }], { codecs: nodeCodecs });
  const pack = await openPack(built.bytes);
  const content = await pack.content();
  return { built, pack, content, entry: content.models.get('show')! };
}

async function play(bytes: Uint8Array, authored = true) {
  const all = await open(bytes, authored);
  const model = await loadAnimModel(all.pack, 'show', 'show', []);
  const players = createAnimPlayers();
  const player = players.add(model, null);
  const live = objects();
  const targets: PropertyTargets = {
    materials: live.materials, materialMap: all.entry.materials, authored: all.entry.authored,
    // Source nodes 2 to 4 carry the lights.
    placement: { light: (node) => live.lights[node], setVisible: (node, v) => { live.visible.set(node, v); } },
    cameras: live.cameras,
  };
  const binding = bindProperties(players.world, player.instance, model, targets);
  return { ...all, model, players, player, live, binding };
}

/** Plays `clip` once from 0 and stops at `time` seconds. */
function seek(t: { players: ReturnType<typeof createAnimPlayers>; player: AnimPlayer }, clip: string, time: number): void {
  t.player.play(clip, { fade: 0, loop: false, restart: true });
  t.players.update(time);
}

const near = (actual: number | ArrayLike<number>, expected: number | number[], label: string): void => {
  const a = typeof actual === 'number' ? [actual] : Array.from(actual), e = typeof expected === 'number' ? [expected] : expected;
  assert.ok(a.length === e.length && a.every((v, i) => Math.abs(v - e[i]) < 1e-5), `${label}: [${a}] is not [${e}]`);
};

// First in the file: once other objects have passed through the same writers, V8 boxes the numbers it stores.
test('no allocation: a player writing its properties every frame', async () => {
  const t = await play(scene({ show: ALL }));
  // Plain objects: the recording proxies above copy every array.
  const sink = { color: [0, 0, 0], alpha: 0, emissive: [0, 0, 0], metallic: 0, roughness: 0, normalScale: 0, occlusionStrength: 0 };
  const lamp = { alive: true, color: [0, 0, 0] as ArrayLike<number>, intensity: 0, range: 0, innerAngle: 0, outerAngle: 0 };
  const players = createAnimPlayers({ timings: false });
  const player = players.add(t.model, null);
  bindProperties(players.world, player.instance, t.model, {
    materials: [sink, sink], materialMap: t.entry.materials, authored: t.entry.authored,
    placement: { light: () => lamp, setVisible: () => {} }, cameras: { 0: { fovY: 1, height: 1 }, 1: { fovY: 1, height: 1 } },
  });
  player.play('show');
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  // The least of a few rounds: the first ones also hold what V8 compiles for the loop.
  let grown = Infinity;
  for (let round = 0; round < 4; round++) {
    for (let f = 0; f < 100000; f++) players.update(0.013);
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let f = 0; f < 20000; f++) players.update(0.013);
    grown = Math.min(grown, process.memoryUsage().heapUsed - before);
  }
  // 20000 frames that allocated one 16 B number each would grow the heap by 320 kB.
  assert.ok(grown < 200_000, `the heap grew by ${grown} bytes`);
});

test('every property type and interpolation, before the first key, between keys and after the last', async () => {
  const t = await play(scene({ show: ALL }));
  assert.equal(t.built.warnings.filter((w) => w.includes('animates')).length, 0, t.built.warnings.join('\n'));
  assert.deepEqual(t.binding.unbound, []);
  const paint = t.live.materials[t.entry.materials[0]], glow = t.live.materials[t.entry.materials[1]];
  const spot = t.live.lights[2], eye = t.live.cameras[0], map = t.live.cameras[1];
  const check = (label: string, v: {
    roughness: number; metallic: number; color: number[]; alpha: number; emissive: number[]; normal: number; ao: number; glow: number;
    lightColor: number[]; intensity: number; range: number; inner: number; outer: number; fov: number; height: number; visible: boolean;
  }): void => {
    near(paint.roughness, v.roughness, `${label} roughness`);
    near(paint.metallic, v.metallic, `${label} metallic`);
    near(paint.color, v.color, `${label} colour`);
    // Opaque: glTF ignores the alpha, and the engine would refuse it.
    assert.equal(paint.alpha, 9, `${label} opaque alpha`);
    near(paint.emissive, v.emissive, `${label} emissive`);
    near(paint.normalScale, v.normal, `${label} normal scale`);
    near(paint.occlusionStrength, v.ao, `${label} occlusion`);
    near(glow.alpha, v.glow, `${label} blended alpha`);
    near(spot.color, v.lightColor, `${label} light colour`);
    near(spot.intensity, v.intensity, `${label} intensity`);
    near(spot.range, v.range, `${label} range`);
    near(spot.innerAngle, v.inner, `${label} inner`);
    near(spot.outerAngle, v.outer, `${label} outer`);
    near(eye.fovY, v.fov, `${label} fov`);
    near(map.height, v.height, `${label} ortho height`);
    assert.equal(t.live.visible.get(1), v.visible, `${label} visible`);
  };
  const first = {
    roughness: 0.125, metallic: 0.25, color: [0, 0, 0], alpha: 0.25, emissive: [0.1, 0.2, 0.3], normal: 0, ao: 0.2, glow: 0,
    lightColor: [0, 1, 0], intensity: 20, range: 4, inner: 0.1, outer: 0.6, fov: 0.5, height: 2, visible: true,
  };
  seek(t, 'show', 0.5);
  // Visibility is the file's own at the first key, so nothing wrote it yet.
  assert.equal(t.live.visible.size, 0);
  t.live.visible.set(1, true);
  check('before', first);

  // t = 2: s = 0.5. Cubic emissive with dt = 2: h00 = h01 = 0.5, h10 = 0.125, h11 = -0.125; out-tangent of key 0 is
  // [1, 0, 0], in-tangent of key 1 is [0, 0, 0]: [0.5·0.1 + 0.5·0.5 + 0.125·2·1, 0.5·0.2 + 0.5·0.6, 0.5·0.3 + 0.5·0.7]
  // = [0.55, 0.4, 0.5], times the strength 2.
  seek(t, 'show', 2);
  check('middle', {
    roughness: 0.5, metallic: 0.25, color: [0.5, 0.25, 0.125], alpha: 0.5, emissive: [1.1, 0.8, 1], normal: 2, ao: 0.6, glow: 0.5,
    lightColor: [0.5, 0.5, 0.5], intensity: 30, range: 8, inner: 0.2, outer: 0.8, fov: 1, height: 6, visible: false,
  });

  seek(t, 'show', 10);
  check('after', {
    roughness: 0.875, metallic: 1, color: [1, 0.5, 0.25], alpha: 0.75, emissive: [1.5, 1.8, 2.1], normal: 4, ao: 1, glow: 1,
    lightColor: [1, 0, 1], intensity: 40, range: 12, inner: 0.3, outer: 1, fov: 1.5, height: 10, visible: true,
  });

  // Seeking backwards gives the first values again.
  seek(t, 'show', 0);
  check('back', first);
});

test('stop(), remove() and restore() bring the file values back, and an untouched property keeps the game values', async () => {
  const t = await play(scene({ show: ALL, quiet: [{ at: `${L}/1/intensity`, keys: [0, 1], values: [1, 1], type: 'SCALAR' }] }));
  const paint = t.live.materials[t.entry.materials[0]];
  t.players.update(0.1);
  assert.equal(paint.writes, 0, 'nothing plays: nothing is written');
  seek(t, 'show', 2);
  t.player.stop({ fade: 0 });
  t.players.update(0.1);
  near(paint.roughness, 0.75, 'roughness at rest');
  near(paint.metallic, 0.5, 'metallic at rest');
  near(paint.color, [0.5, 0.25, 1], 'colour at rest');
  near(paint.emissive, [0.4, 0.8, 1.2], 'emissive factor × strength at rest');
  near(t.live.lights[2].intensity, 10, 'intensity at rest');
  near(t.live.lights[2].color, [1, 0.5, 0], 'light colour at rest');
  near(t.live.cameras[1].height, 5, 'ortho height at rest');
  assert.equal(t.live.visible.get(1), true);

  // The game's own value stays while no animation moves the property.
  paint.roughness = 0.33;
  t.player.play('quiet', { fade: 0 });
  t.players.update(0.1);
  near(paint.roughness, 0.33, 'not rewritten');

  seek(t, 'show', 2);
  near(paint.roughness, 0.5, 'animated again');
  t.binding.restore();
  near(paint.roughness, 0.75, 'restored');
  t.players.update(0);
  seek(t, 'show', 2);
  t.binding.remove();
  near(paint.roughness, 0.75, 'restored on removal');
  assert.equal(t.binding.alive, false);
  seek(t, 'show', 3);
  near(paint.roughness, 0.75, 'a removed binding writes nothing');
});

test('fades, weighted blends and layers apply to properties as to joints', async () => {
  const roughness = (v: number): Track[] => [{ at: `${M}/pbrMetallicRoughness/roughnessFactor`, keys: [0, 1], values: [v, v], type: 'SCALAR' }];
  const t = await play(scene({ low: roughness(0.2), high: roughness(0.8), on: [{ at: VISIBLE, keys: [0], values: [0], ...bool }] }));
  const paint = t.live.materials[t.entry.materials[0]];
  t.player.play('low', { fade: 0 });
  t.players.update(0.1);
  near(paint.roughness, 0.2, 'low');
  // A smooth fade of 1 s at a quarter: u²(3 − 2u) = 0.15625.
  t.player.play('high', { fade: 1 });
  t.players.update(0.25);
  near(paint.roughness, 0.2 + 0.6 * 0.15625, 'quarter of the fade');
  t.players.update(1);
  near(paint.roughness, 0.8, 'faded');

  t.player.setGraph({ layers: [{ states: { mix: { motion: { blend: [{ weight: 0.25, motion: 'low' }, { weight: 0.75, motion: 'high' }] } } } }] });
  t.players.update(0.1);
  near(paint.roughness, 0.25 * 0.2 + 0.75 * 0.8, 'weighted blend');

  // An override layer at half weight over the base: halfway between 0.2 and 0.8.
  t.player.setGraph({
    layers: [{ states: { base: { motion: 'low' } } }, { name: 'top', weight: 0.5, states: { top: { motion: 'high' } } }],
  });
  t.players.update(0.1);
  near(paint.roughness, 0.5, 'layer');

  // A switch is on from 0.5: a clip that hides fading in over the file's "visible" flips halfway.
  t.player.setGraph(null);
  t.player.play('on', { fade: 1 });
  t.players.update(0.4);
  assert.notEqual(t.live.visible.get(1), false);
  t.players.update(0.3);
  assert.equal(t.live.visible.get(1), false);
});

test('a cubic spline that overshoots is held in the range of the property', async () => {
  const t = await play(scene({ over: [{
    at: `${M}/pbrMetallicRoughness/roughnessFactor`, keys: [0, 1], values: [0, 0.9, 4, 0, 0.9, 0], type: 'SCALAR', interpolation: 'CUBICSPLINE',
  }] }));
  seek(t, 'over', 0.5);
  near(t.live.materials[t.entry.materials[0]].roughness, 1, 'clamped');
});

test('without authored data, lights, cameras and visibility are named in the report and materials still animate', async () => {
  const t = await open(scene({ show: ALL }), false);
  for (const p of [`${L}/0/color`, `${L}/0/intensity`, '/cameras/0/perspective/yfov', VISIBLE]) {
    assert.ok(t.built.warnings.some((w) => w.includes(`animates ${p}, which only a pack made with authored: true keeps`)), p);
  }
  const clip = t.built.toc.clips[0];
  assert.deepEqual(new Set(clip.properties!.map((p) => p.property)),
    new Set(['roughness', 'metallic', 'baseColor', 'emissive', 'emissiveStrength', 'normalScale', 'occlusionStrength']));
  assert.equal(clip.skeleton, -1);
});

test('a property the pack or the material cannot animate is named', async () => {
  const bytes = scene({ odd: [
    { at: `${M}/alphaCutoff`, keys: [0], values: [0.5], type: 'SCALAR' },
    { at: '/nodes/0/translation', keys: [0], values: [0, 0, 0], type: 'VEC3' },
    { at: '/materials/1/normalTexture/scale', keys: [0], values: [1], type: 'SCALAR' },
    { at: '/materials/1/occlusionTexture/strength', keys: [0], values: [1], type: 'SCALAR' },
  ] });
  const t = await open(bytes);
  for (const p of [`${M}/alphaCutoff`, '/nodes/0/translation']) assert.ok(t.built.warnings.some((w) => w.includes(`animates ${p}, which the pack does not animate`)), p);
  assert.ok(t.built.warnings.some((w) => w.includes('/materials/1/normalTexture/scale, but the material has no normal map')));
  assert.ok(t.built.warnings.some((w) => w.includes('/materials/1/occlusionTexture/strength, but the pack keeps no occlusion map')));
  assert.equal(t.built.toc.clips.length, 0);
});

test('a malformed pointer, a missing object, another kind of object and a wrong value type are refused', () => {
  const refused = (track: Partial<Track>, message: RegExp): void => {
    const bytes = scene({ bad: [{ at: `${M}/pbrMetallicRoughness/roughnessFactor`, keys: [0], values: [1], type: 'SCALAR', ...track }] });
    assert.throws(() => buildPack([{ file: 'bad.glb', bytes, authored: true }], { codecs: nodeCodecs }), message);
  };
  refused({ at: 'materials/0' }, /is not a JSON pointer/);
  refused({ at: 7 as unknown as string }, /is not a string/);
  refused({ at: '/materials/first/emissiveFactor' }, /array index that is not a whole number/);
  refused({ at: '/materials/5/emissiveFactor' }, /missing material 5/);
  refused({ at: `${L}/9/intensity` }, /missing light 9/);
  refused({ at: `${L}/2/spot/outerConeAngle` }, /light 2 is point, which has no such property/);
  refused({ at: `${L}/1/range` }, /light 1 is directional/);
  refused({ at: '/cameras/1/perspective/yfov' }, /camera 1 is orthographic/);
  refused({ values: [1, 1, 1], type: 'VEC3' }, /is VEC3, expected SCALAR/);
  refused({ componentType: 5123, values: [1] }, /componentType 5123/);
  refused({ at: VISIBLE, values: [1], type: 'SCALAR', interpolation: 'STEP' }, /takes unsigned bytes/);
  refused({ at: VISIBLE, values: [1], ...bool, interpolation: 'LINEAR' }, /must be STEP/);
});

test('a model without a pointer on a property keeps its clips and TOC as they were', async () => {
  const plain = buildPack([{ file: 'show.glb', bytes: scene({}), authored: true }], { codecs: nodeCodecs });
  assert.equal(plain.toc.clips.length, 0);
  assert.ok(!JSON.stringify(plain.toc).includes('"properties"'));
});

test('removing, stopping or restoring one copy leaves a shared material and camera to the copy that still animates them', async () => {
  const R = `${M}/pbrMetallicRoughness/roughnessFactor`, E = `${M}/emissiveFactor`, S = `${M}/extensions/KHR_materials_emissive_strength/emissiveStrength`;
  const hold = (at: string, value: number[], type = 'SCALAR'): Track => ({ at, keys: [0, 1], values: [...value, ...value], type });
  // `on` holds roughness 0.9, a yfov of 0.5 and an emission of (0.1, 0.2, 0.3) × 4 throughout.
  const t = await play(scene({ on: [hold(R, [0.9]), hold('/cameras/0/perspective/yfov', [0.5]), hold(E, [0.1, 0.2, 0.3], 'VEC3'), hold(S, [4])] }));
  const paint = t.live.materials[t.entry.materials[0]], camera = t.live.cameras[0];
  const targets: PropertyTargets = { materials: t.live.materials, materialMap: t.entry.materials, cameras: t.live.cameras };
  const copy = () => {
    const player = t.players.add(t.model, null);
    return { player, binding: bindProperties(t.players.world, player.instance, t.model, targets) };
  };
  const held = (when: string): void => {
    near(paint.roughness, 0.9, `${when}: roughness`);
    near(camera.fovY, 0.5, `${when}: yfov`);
    near(paint.emissive, [0.4, 0.8, 1.2], `${when}: emission`);
  };
  const rest = (when: string): void => {
    near(paint.roughness, 0.75, `${when}: roughness`);
    near(camera.fovY, 1, `${when}: yfov`);
    near(paint.emissive, [0.4, 0.8, 1.2], `${when}: emission`);
  };
  t.player.play('on', { fade: 0 });
  const b = copy();
  b.player.play('on', { fade: 0 });
  const run = (): void => { for (let i = 0; i < 4; i++) t.players.update(0.1); };
  run();
  held('both play');
  b.binding.restore();
  held('b restored');
  b.binding.remove();
  held('b removed');
  t.players.remove(b.player);
  run();
  held('a plays on');
  const c = copy();
  c.player.play('on', { fade: 0 });
  run();
  c.player.stop({ fade: 0 });
  run();
  held('c stopped');
  // The last holder goes: the file's values come back.
  c.binding.remove();
  t.binding.remove();
  rest('all removed');
});

test('a removed placement stops neither the frame loop nor the removal of the binding', async () => {
  const all = await open(scene({ blink: [{ at: VISIBLE, keys: [0, 0.5, 1], values: [1, 0, 1], ...bool }] }));
  // The fixture's image is only a header: nothing here reads its pixels.
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap ??= async () => ({ width: 4, height: 4, close() {} });
  await engineWith('webgl2', async (engine) => {
    const scene = await engine.createScene({ meshes: all.content.meshes, materials: all.content.materials, textures: all.content.textures }, { maxLights: 8 });
    const placement = addAuthoredModel(scene, all.content, 'show');
    const players = createAnimPlayers();
    const player = players.add(await loadAnimModel(all.pack, 'show', 'show', []), null);
    const binding = bindProperties(players.world, player.instance, player.model, { materials: scene.materials, materialMap: all.entry.materials, placement });
    player.play('blink', { fade: 0 });
    players.update(0.25);
    assert.equal(placement.localVisible(1), true);
    players.update(0.5);
    assert.equal(placement.localVisible(1), false);
    placement.remove();
    // The clip switches the node on and off a few more times.
    for (let i = 0; i < 40; i++) players.update(0.1);
    binding.remove();
    assert.equal(binding.alive, false);
    players.update(0.5);
  });
});

test('a light the file gives no range keeps the one it was placed with at rest and after restore', async () => {
  // The lamp of light 2 has no range in the file.
  const t = await play(scene({ reach: [{ at: `${L}/2/range`, keys: [0, 1], values: [4, 4], type: 'SCALAR' }] }));
  t.binding.remove();
  const lamp = t.live.lights[4];
  lamp.range = 10;
  const binding = bindProperties(t.players.world, t.player.instance, t.model,
    { authored: t.entry.authored, placement: { light: (node) => t.live.lights[node], setVisible() {} } });
  for (const back of [() => binding.restore(), () => t.player.stop({ fade: 0 }), () => binding.remove()]) {
    seek(t, 'reach', 0.5);
    near(lamp.range, 4, 'animated');
    back();
    t.players.update(0);
    near(lamp.range, 10, 'placed range');
  }
});
