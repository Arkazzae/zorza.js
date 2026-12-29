// createShadowDirector (zorzajs/shadow-slots) on the fake WebGPU device: a seeded walk through rooms of 240 lamps with
// twelve shadow slots. What a frame shows of the shadows is read from the shadow word of every light, and the bounds are
// worked out from the fade time and the positions, not from the director.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lookAt, type Camera, type LightDesc, type Scene, type SceneContent } from '../../src/engine.ts';
import { LIGHT_FLOATS, L_INFO } from '../../src/render/lights.ts';
import { createShadowDirector, hasShadow, setShadowStrength, type ShadowDirector } from '../../src/scene/shadow-slots.ts';
import type { Light } from '../../src/scene/light-object.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createRng } from '../../src/core/math/scalar.ts';
import { rig } from '../snapshot/world.ts';
import { runProbe } from '../support/probe-process.ts';

const DT = 1 / 60, FADE = 0.4;
const ROOMS = 30, PER_ROOM = 8, ROOM = 12;

/** Room r spans x in [r·12, r·12 + 12): two rows of four lamps, spots at the even places. */
function corridor(spots: number, points: number): LightDesc[] {
  const lamps: LightDesc[] = [];
  let spot = 0, point = 0;
  for (let r = 0; r < ROOMS; r++) {
    for (let k = 0; k < PER_ROOM; k++) {
      const position: [number, number, number] = [r * ROOM + 1.5 + (k >> 1) * 3, 3, k & 1 ? 3 : -3];
      const name = `r${r}k${k}`;
      lamps.push(k % 4 === 0
        ? { kind: 'point', name, position, range: 6, intensity: 4, castShadows: point++ < points }
        : { kind: 'spot', name, position, direction: [0, -1, 0], innerAngle: 0.5, outerAngle: 0.9, range: 6, intensity: 4, castShadows: spot++ < spots });
    }
  }
  return lamps;
}

const world = (lights: LightDesc[]): SceneContent => ({
  meshes: [buildMesh({ name: 'ground', positions: [0, 0, 0, 1, 0, 0, 0, 0, -1], indices: [0, 1, 2] })],
  textures: [],
  materials: [{ name: 'grey' }],
  statics: [{ mesh: 0, position: [0, 0, 0] }],
  lights,
});

async function setUp(lights: LightDesc[], casters: number) {
  const r = await rig('webgpu');
  const scene = await r.engine.createScene(world(lights), { shadowCasters: casters, maxLights: lights.length });
  const camera = r.engine.createCamera();
  return { r, scene, camera, lamps: Object.values(scene.lights) };
}

/** What the shaders would draw of each light's shadow: 0 without views, else its strength. */
function shown(scene: Scene, lamps: readonly Light[], out: Float64Array): Float64Array {
  const u32 = scene.internal.lights.u32;
  for (let i = 0; i < lamps.length; i++) {
    const w = lamps[i].alive ? u32[lamps[i].index * LIGHT_FLOATS + L_INFO + 2] : 0;
    out[i] = w === 0 ? 0 : 1 - (w >>> 8) / 255;
  }
  return out;
}

/** Runs the director and checks what every step of it may change. */
function stepper(scene: Scene, director: ShadowDirector, lamps: readonly Light[], camera: Camera, dark: (i: number) => boolean) {
  const was = new Float64Array(lamps.length), now = new Float64Array(lamps.length);
  const had = lamps.map(l => hasShadow(scene, l));
  shown(scene, lamps, was);
  let moves = 0;
  const step = (): void => {
    director.update(camera, DT);
    shown(scene, lamps, now);
    let gained = 0, lost = 0;
    for (let i = 0; i < lamps.length; i++) {
      const has = hasShadow(scene, lamps[i]);
      if (has && !had[i]) {
        gained++;
        assert.equal(now[i], 0, `${lamps[i].name} arrives unseen`);
      } else if (!has && had[i]) {
        lost++;
        assert.ok(dark(i) || was[i] <= DT / FADE + 1 / 255, `${lamps[i].name} left at strength ${was[i]}`);
      } else if (has && !dark(i)) {
        assert.ok(Math.abs(now[i] - was[i]) <= DT / FADE + 1 / 255, `${lamps[i].name} jumped from ${was[i]} to ${now[i]}`);
      }
      had[i] = has;
    }
    assert.ok(gained <= 1 && lost === gained, `${gained} gained and ${lost} lost a shadow in one update`);
    moves += gained;
    was.set(now);
  };
  return { step, moves: () => moves, now };
}

test('a seeded walk through rooms: no jump, one move at a time, the lamps beside the player get shadows', async () => {
  const lights = corridor(9, 3);
  assert.equal(lights.length, 240);
  const { r, scene, camera, lamps } = await setUp(lights, 12);
  const x = lamps.map(l => l.position[0]), z = lamps.map(l => l.position[2]);
  const room = lamps.map((_, i) => Math.floor(i / PER_ROOM));
  let here = 0;
  // A room is seen from itself and from the next one.
  const reach = (l: Light): boolean => Math.abs(Math.floor(l.index / PER_ROOM) - here) <= 1;
  const director = createShadowDirector(scene, { candidates: lamps, reach, fade: FADE });
  assert.equal(lamps.filter(l => hasShadow(scene, l)).length, 12);
  const run = stepper(scene, director, lamps, camera, i => Math.abs(room[i] - here) > 1);

  const rng = createRng(7);
  let px = 3, pz = 0, heading = 0, stops = 0;
  const walk = (tx: number, tz: number): void => {
    const length = Math.hypot(tx - px, tz - pz), frames = Math.ceil(length / (3 * DT));
    heading = Math.atan2(tz - pz, tx - px);
    const sx = px, sz = pz;
    for (let f = 1; f <= frames; f++) {
      px = sx + (tx - sx) * f / frames;
      pz = sz + (tz - sz) * f / frames;
      here = Math.floor(px / ROOM);
      lookAt(camera, px, 1.7, pz, px + Math.cos(heading), 1.7, pz + Math.sin(heading));
      run.step();
    }
  };
  for (let leg = 0; leg < 40; leg++) {
    const target = Math.max(1, Math.min(ROOMS * ROOM - 1, px + (rng() - 0.3) * 30));
    walk(target, (rng() - 0.5) * 4);
    // Standing still, looking along the corridor: fade out, at most twelve moves, fade in.
    const settle = Math.ceil((2 * FADE + 1) / DT) + 12;
    here = Math.floor(px / ROOM);
    lookAt(camera, px, 1.7, pz, px + 1, 1.7, pz);
    for (let f = 0; f < settle; f++) run.step();
    stops++;
    // The two nearest lamps ahead that can be seen have their full shadow.
    const ahead = lamps.map((_, i) => i).filter(i => x[i] > px + 0.5 && Math.abs(room[i] - here) <= 1)
      .sort((a, b) => Math.hypot(x[a] - px, z[a] - pz) - Math.hypot(x[b] - px, z[b] - pz));
    for (const i of ahead.slice(0, 2)) assert.equal(run.now[i], 1, `stop ${stops} at ${px.toFixed(1)}: ${lamps[i].name} has shadow ${run.now[i]}`);
    // Standing on, nothing moves and nothing fades.
    const settled = run.moves(), held = run.now.slice();
    for (let f = 0; f < 60; f++) run.step();
    assert.equal(run.moves(), settled, `stop ${stops}: moves while standing`);
    assert.deepEqual(Array.from(run.now), Array.from(held));
  }
  assert.ok(run.moves() > 100, `only ${run.moves()} moves on the whole walk`);
  scene.destroy();
  r.close();
});

/** Four lamps in a line, one shadow view: what decides between them is easy to work out by hand. */
const four = (): LightDesc[] => [0, 1, 2, 3].map(k => ({
  kind: 'spot', name: `l${k}`, position: [k * 4, 3, 0], direction: [0, -1, 0], innerAngle: 0.5, outerAngle: 0.9, range: 8, castShadows: k === 0,
}));

async function line() {
  const set = await setUp(four(), 1);
  const [a, b, c, d] = set.lamps;
  const director = createShadowDirector(set.scene, { candidates: set.lamps });
  /** The eye above the line at x, looking down, so that every lamp is beside the view alike. */
  const eye = (x: number) => lookAt(set.camera, x, 8, 0.01, x, 0, 0);
  const run = (seconds: number) => { for (let f = 0; f < seconds / DT; f++) director.update(set.camera, DT); };
  const holder = () => set.lamps.find(l => hasShadow(set.scene, l))!.name;
  const strength = () => shown(set.scene, set.lamps, new Float64Array(4));
  return { ...set, a, b, c, d, director, eye, run, holder, strength };
}

test('two equal lamps do not swap: the eye moves to and fro between them, and only a clear winner takes the slot', async () => {
  const t = await line();
  t.eye(0);
  t.run(1);
  assert.equal(t.holder(), 'l0');
  for (let f = 0; f < 120; f++) {
    t.eye(f & 1 ? 1.8 : 2.2);
    t.director.update(t.camera, DT);
    assert.equal(t.holder(), 'l0');
    assert.equal(t.strength()[0], 1);
  }
  // Between l1 and l2 neither outweighs the holder by half; past l2 it does.
  t.eye(7);
  t.run(2);
  assert.equal(t.holder(), 'l2');
  for (let f = 0; f < 120; f++) { t.eye(f & 1 ? 5.8 : 6.2); t.director.update(t.camera, DT); assert.equal(t.holder(), 'l2'); }
  t.r.close();
});

test('a flicker takes no slot away, a lamp that goes out loses it, and it comes back with a fade', async () => {
  const t = await line();
  // Far enough on the side of l0 that it outweighs the next lamp by more than the loyalty.
  t.eye(-4);
  t.run(1);
  for (let f = 0; f < 240; f++) {
    t.a.intensity = f % 7 < 3 ? 0 : 1;
    t.director.update(t.camera, DT);
    assert.equal(t.holder(), 'l0');
  }
  t.a.intensity = 0;
  t.run(3);
  assert.equal(t.holder(), 'l1', 'out for good: the next lamp has the shadow');
  t.a.intensity = 1;
  t.director.update(t.camera, DT);
  assert.equal(t.holder(), 'l1', 'back on, it waits for the other to fade');
  t.run(1.5);
  assert.equal(t.holder(), 'l0');
  assert.equal(t.strength()[0], 1);
  t.r.close();
});

test('priority: 0 gives no shadow, a higher one outweighs distance', async () => {
  const t = await line();
  t.eye(0);
  t.run(1);
  t.director.setPriority(t.a, 0);
  t.run(3);
  assert.equal(t.holder(), 'l1');
  t.director.setPriority(t.b, 0);
  t.director.setPriority(t.c, 0);
  t.director.setPriority(t.d, 0);
  t.run(2);
  assert.deepEqual(Array.from(t.strength()), [0, 0, 0, 0]);
  t.director.setPriority(t.c, 1);
  t.director.setPriority(t.d, 100);
  t.run(2);
  assert.equal(t.holder(), 'l3');
  assert.equal(t.strength()[3], 1);
  t.r.close();
});

test('removed lamps: a removed candidate is left out, a removed holder\'s views go to the next lamp', async () => {
  const t = await line();
  t.eye(0);
  t.run(1);
  t.b.remove();
  t.eye(4);
  t.run(3);
  assert.notEqual(t.holder(), 'l1');
  // Each removal hands the one set of views on, and the new holder fades in from nothing.
  for (let gone = 0; gone < 2; gone++) {
    const name = t.holder();
    t.lamps.find(l => l.name === name)!.remove();
    t.director.update(t.camera, DT);
    const next = t.holder();
    assert.notEqual(next, name);
    const i = t.lamps.findIndex(l => l.name === next);
    assert.ok(t.strength()[i] <= DT / FADE + 1 / 255, `${next} arrives unseen, not at ${t.strength()[i]}`);
    t.run(1);
    assert.equal(t.holder(), next);
    assert.equal(t.strength()[i], 1);
  }
  // The last live lamp removed: the views wait with nobody to take them.
  const last = t.lamps.filter(l => l.alive);
  for (const l of last) l.remove();
  t.run(1);
  assert.equal(t.lamps.some(l => hasShadow(t.scene, l)), false);
  t.scene.destroy();
  t.director.update(t.camera, DT);
  t.r.close();
});

test('what the director refuses, by name', async () => {
  const lights = four().concat({ kind: 'directional', name: 'sun', direction: [0, -1, 0] }, { kind: 'spot', name: 'bad', position: [0, 1, 0], direction: [0, -1, 0], innerAngle: 0.1, outerAngle: 0.2, range: 2, shadow: { near: -1 } });
  const { r, scene, camera } = await setUp(lights, 1);
  const { l0, l1, sun, bad } = scene.lights;
  const make = (candidates: Light[], more: object = {}) => () => createShadowDirector(scene, { candidates, ...more });
  assert.throws(make([]), /createShadowDirector: candidates is empty/);
  assert.throws(make([l0, sun]), /light 'sun' is directional/);
  assert.throws(make([l0, l0]), /light 'l0' is listed twice/);
  assert.throws(make([l0, bad]), /createShadowDirector: light 'bad': shadow\.near must be positive/);
  assert.throws(make([l1]), /no candidate holds shadow views/);
  assert.throws(make([l0], { fade: 0 }), /fade must be/);
  assert.throws(make([l0], { maxRanges: -1 }), /maxRanges must be/);
  assert.throws(make([l0], { loyalty: 0.5 }), /loyalty must be/);
  const director = createShadowDirector(scene, { candidates: [l0] });
  assert.throws(() => director.setPriority(l1, 1), /light 'l1' is not a candidate/);
  assert.throws(() => director.setPriority(l0, -1), /priority must be 0 or more/);
  // A holder outside the candidates keeps its shadow and its strength.
  setShadowStrength(scene, l0, 0.5);
  director.update(camera, 0);
  r.close();
});

test('frames with a director that fades and moves stay within the heap measurement noise', async t => {
  const result = await runProbe([fileURLToPath(new URL('./shadow-director-alloc-probe.ts', import.meta.url))]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});

test('a list of cameras lights the shadows of every room one of them stands in', async () => {
  // Twelve slots: eight for spots, four for points; the two first holders are in rooms 0 to 5.
  const { r, scene, camera, lamps } = await setUp(corridor(8, 4), 8);
  try {
    const director = createShadowDirector(scene, { candidates: lamps, reach: (l) => l.alive });
    const other = r.engine.createCamera();
    // One player in the middle of room 10, one in the middle of room 20, each looking along the corridor.
    lookAt(camera, 10 * ROOM + 6, 1.6, 0, 10 * ROOM + 12, 1.6, 0);
    lookAt(other, 20 * ROOM + 6, 1.6, 0, 20 * ROOM + 12, 1.6, 0);
    const players = [camera, other];
    for (let i = 0; i < 1200; i++) director.update(players, DT);
    const rooms = lamps.filter((l) => hasShadow(scene, l)).map((l) => Number(/^r(\d+)k/.exec(l.name!)![1]));
    const near = (room: number): number => rooms.filter((n) => Math.abs(n - room) <= 1).length;
    assert.ok(near(10) >= 4 && near(20) >= 4, `rooms holding shadows: ${rooms.join(' ')}`);
    assert.equal(near(10) + near(20), rooms.length);
    // One camera alone takes them all to its own room again.
    for (let i = 0; i < 1200; i++) director.update([camera], DT);
    assert.equal(lamps.filter((l) => hasShadow(scene, l) && Math.abs(Number(/^r(\d+)k/.exec(l.name!)![1]) - 10) <= 1).length, rooms.length);
    assert.throws(() => director.update([], DT), /update: the list of cameras is empty/);
  } finally { r.close(); }
});
