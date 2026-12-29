// What a first-person layer's own shadows decide on the CPU: which lights get a map, how strong it is from frame to
// frame, and the views the maps are drawn with.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import {
  casterBounds, fitLamp, fitSun, LayerShadowState, LayerShadowViews, MAP_BORDER, shadowSettings,
} from '../../src/render/first-person-shadow-core.ts';
import { TRANSFORM_FLOATS } from '../../src/render/instance-layout.ts';
import { createLightRecords, LIGHT_FLOATS, L_INFO, freeLight, writeLight, type LightList } from '../../src/render/lights.ts';
import { FRAME_FLOATS, F_SHADOW_MATRICES, F_SHADOW_PARAMS } from '../../src/render/material-layout.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';
import type { Light } from '../../src/scene/light-object.ts';
import { runProbe } from '../support/probe-process.ts';

const EYE = [0, 0, 0], ON = new Float32Array(32).fill(1), FRAME = 1 / 60;

/** A point lamp `d` metres above the eye. */
const lamp = (d: number, intensity = 1, castShadows = true): LightDesc => ({ kind: 'point', position: [0, d, 0], range: 20, intensity, castShadows });

function lights(...descs: LightDesc[]): LightList {
  const list = createLightRecords(16, null);
  descs.forEach((d, i) => writeLight(list, i, d));
  return list;
}

/** The part of a Light the choice reads. */
const named = (list: LightList, index: number): Light => ({ _list: list, index, alive: true }) as unknown as Light;

function state(over: Partial<ReturnType<typeof shadowSettings>> = {}): { s: LayerShadowState; step(list: LightList, frames?: number, cuts?: number): string[] } {
  const s = new LayerShadowState({ ...shadowSettings({}), ...over });
  let time = 0;
  return {
    s,
    /** Runs frames and tells the maps as `light:strength`. */
    step(list, frames = 1, cuts = 0) {
      for (let i = 0; i < frames; i++) s.choose(list, ON, EYE, (time += FRAME), cuts);
      return s.lamps.map((m) => m.light < 0 ? '-' : `${m.light}:${m.strength.toFixed(2)}`);
    },
  };
}

test('shadows options have their defaults and refuse what they cannot be', () => {
  assert.deepEqual(shadowSettings({}), { size: 512, reach: 0.75, lights: 2, fade: 0.25 });
  for (const bad of [null, { soft: 1 }, { size: 63 }, { size: 100.5 }, { reach: 0 }, { lights: 5 }, { lights: -1 }, { fade: -1 }]) {
    assert.throws(() => shadowSettings(bad), /createFirstPersonLayer: shadows/, JSON.stringify(bad));
  }
});

test('the engine takes the brightest lamps at the eye that ask for shadows', () => {
  // At the eye a lamp of intensity I at d metres gives about I / d²: 0 -> 1, 1 -> 4, 2 -> 0.25, 3 -> 100 but no shadows.
  const list = lights(lamp(1), lamp(1, 4), lamp(2), lamp(1, 100, false));
  assert.deepEqual(state().step(list), ['1:1.00', '0:1.00']);
  assert.deepEqual(state({ lights: 1 }).step(list), ['1:1.00']);
  assert.deepEqual(state({ lights: 0 }).step(list), []);
});

test('a lamp keeps its map until another is 1.3 times brighter, and then they cross by fading', () => {
  const run = state({ lights: 1, fade: 4 * FRAME });
  assert.deepEqual(run.step(lights(lamp(1, 1), lamp(1, 0.5))), ['0:1.00']);
  assert.deepEqual(run.step(lights(lamp(1, 1), lamp(1, 1.25))), ['0:1.00'], 'not yet 1.3 times');
  const brighter = lights(lamp(1, 1), lamp(1, 1.4));
  // The holder fades out over four frames; only then does the other take the map, and fade in.
  assert.deepEqual([1, 2, 3].map(() => run.step(brighter)[0]), ['0:0.75', '0:0.50', '0:0.25']);
  assert.equal(run.step(brighter)[0], '-');
  assert.deepEqual([1, 2, 3, 4].map(() => run.step(brighter)[0]), ['1:0.25', '1:0.50', '1:0.75', '1:1.00']);
});

test('named lamps take the maps in the order named, and only those that give light', () => {
  const list = lights(lamp(1), lamp(2), lamp(3), lamp(4, 0), { kind: 'directional', direction: [0, -1, 0], castShadows: true });
  const run = state();
  run.s.named = [null, named(list, 3), named(list, 4), named(list, 2), named(list, 0), named(list, 1)];
  // 3 is dark and 4 is the sun: neither takes a map. 1 comes after the maps ran out.
  assert.deepEqual(run.step(list), ['2:1.00', '0:1.00']);
  assert.equal(run.s.sun, 4);
});

test('a lamp that was dark last frame has its shadow in full in its first frame, a lit one fades in', () => {
  const list = lights(lamp(1), lamp(1, 0));
  const run = state({ fade: 4 * FRAME });
  run.s.named = [named(list, 0)];
  assert.deepEqual(run.step(list), ['0:1.00', '-']);
  writeLight(list, 1, lamp(1, 5));
  run.s.named = [named(list, 0), named(list, 1)];
  assert.deepEqual(run.step(list), ['0:1.00', '1:1.00'], 'a flash');
  run.s.named = [named(list, 0)];
  run.step(list, 6);
  run.s.named = [named(list, 0), named(list, 1)];
  assert.deepEqual(run.step(list), ['0:1.00', '1:0.25'], 'lit all along');
  assert.deepEqual(run.step(list, 2), ['0:1.00', '1:0.75']);
});

test('a flash with no map free borrows the last one and gives it back in full', () => {
  const list = lights(lamp(1), lamp(2), lamp(1, 0));
  const run = state();
  run.s.named = [named(list, 0), named(list, 1)];
  run.step(list, 2);
  run.s.named = [named(list, 2), named(list, 0), named(list, 1)];
  assert.deepEqual(run.step(list), ['0:1.00', '1:1.00'], 'a dark flash lamp takes nothing');
  writeLight(list, 2, lamp(1, 3));
  assert.deepEqual(run.step(list), ['0:1.00', '2:1.00'], 'the last-ranked holder gives way at once');
  writeLight(list, 2, lamp(1, 0));
  assert.deepEqual(run.step(list), ['0:1.00', '1:1.00'], 'and is back at once');
});

test('a named lamp that is removed leaves its map at once, and a camera cut ends every fade', () => {
  const list = lights(lamp(1), lamp(2), lamp(3));
  const run = state({ fade: 100 * FRAME });
  const second = named(list, 1) as unknown as { alive: boolean };
  run.s.named = [named(list, 0), second as unknown as Light];
  run.step(list);
  freeLight(list, 1);
  second.alive = false;
  assert.deepEqual(run.step(list), ['0:1.00', '-']);
  run.s.named = [named(list, 2)];
  assert.deepEqual(run.step(list), ['0:0.99', '2:0.01']);
  assert.deepEqual(run.step(list, 1, 1), ['-', '2:1.00']);
});

/** A dynamic set of spheres, as casterBounds reads it. */
function spheres(...all: [number, number, number, number][]): { set: DynamicSet; order: Uint32Array } {
  const transforms = new Float32Array(all.length * TRANSFORM_FLOATS);
  all.forEach(([x, y, z], i) => transforms.set([x, y, z, 1], i * TRANSFORM_FLOATS));
  const set = { itemInstance: Int32Array.from(all, (_, i) => i), transforms, cullRadius: Float32Array.from(all, (s) => s[3]) };
  return { set: set as unknown as DynamicSet, order: Uint32Array.from(all, (_, i) => i) };
}

/** `point` as the matrix maps it: x, y, depth, w. */
function project(m: Float32Array, p: readonly number[]): number[] {
  const row = (r: number): number => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r];
  const w = row(3);
  return [row(0) / w, row(1) / w, row(2) / w, w];
}

const corners = (box: Float32Array): number[][] => Array.from({ length: 8 }, (_, c) => [box[c & 1 ? 3 : 0], box[c & 2 ? 4 : 1], box[c & 4 ? 5 : 2]]);

test('the casters\' box holds the spheres that come within reach of the eye', () => {
  const { set, order } = spheres([0, -0.25, -0.5, 0.25], [0, 0, -2, 0.25], [0.875, 0, 0, 0.25]);
  const box = new Float32Array(6);
  assert.equal(casterBounds(box, set, order, 3, EYE, 0.75), true);
  // The second is wholly past 0.75 m; the third reaches in to 0.625 m.
  assert.deepEqual([...box], [-0.25, -0.5, -0.75, 1.125, 0.25, 0.25]);
  assert.equal(casterBounds(box, set, order, 0, EYE, 0.75), false);
});

test('the sun\'s view holds the casters inside its border and every depth of the layer', () => {
  const casters = Float32Array.of(-0.3, -0.5, -0.9, 0.3, -0.1, -0.3), all = Float32Array.of(-0.3, -0.5, -3, 0.3, 0.2, -0.3);
  const vp = new Float32Array(16), size = 512, inside = 1 - 2 * MAP_BORDER / size * 2;
  const texels = new Float32Array(1), dir = Float32Array.of(0.6, -0.8, 0);
  fitSun(texels, 0, vp, dir, 0, casters, all, size);
  const texel = texels[0];
  for (const p of corners(casters)) {
    const [x, y] = project(vp, p);
    assert.ok(Math.abs(x) <= inside && Math.abs(y) <= inside, `${p}: ${x}, ${y}`);
  }
  for (const p of corners(all)) {
    const z = project(vp, p)[2];
    assert.ok(z > 0 && z < 1, `${p}: depth ${z}`);
  }
  // The box's half diagonal is 0.47 m, so the map spans a little over 0.5 m each way: about 2 mm a texel.
  assert.ok(texel > 0.0019 && texel < 0.0022, `texel ${texel}`);
  // A move under a texel does not move the map against the world.
  const moved = casters.map((v, i) => i % 3 === 0 ? v + texel * 0.2 : v), again = new Float32Array(16);
  fitSun(texels, 0, again, dir, 0, moved, all, size);
  assert.deepEqual([...again.slice(0, 12)], [...vp.slice(0, 12)]);
  assert.ok(Math.abs(again[12] - vp[12]) < 1e-5 || Math.abs(Math.abs(again[12] - vp[12]) - 2 / size) < 1e-4, `${again[12]} ${vp[12]}`);
});

test('a lamp\'s view holds the casters, opens to 120 degrees at most, and is none with the layer behind it', () => {
  const casters = Float32Array.of(-0.2, -0.4, -0.8, 0.2, -0.1, -0.4), vp = new Float32Array(16);
  const texels = new Float32Array(1);
  const fit = (x: number, y: number, z: number, all = casters): number => {
    fitLamp(texels, 0, vp, Float32Array.of(x, y, z), 0, casters, all, 512);
    return texels[0];
  };
  const perMetre = fit(0, 1.5, -0.6);
  assert.ok(perMetre > 0);
  for (const p of corners(casters)) {
    const [x, y, z, w] = project(vp, p);
    assert.ok(Math.abs(x) < 1 && Math.abs(y) < 1 && z > 0 && z <= 1 && w > 0, `${p}: ${x} ${y} ${z} ${w}`);
  }
  // A muzzle flash just past the weapon: the casters are all in front of it, wider than the view can hold.
  const flash = fit(0, -0.25, -0.86);
  // Half of 120°, with the filter's margin of spotShadowMatrix (shadow-math.ts SHADOW_KERNEL_MARGIN).
  assert.ok(Math.abs(flash - 2 * Math.tan(Math.PI / 3) * (1 + 6 / 512) / 512) < 1e-7, `${flash}`);
  assert.ok(flash > perMetre);
  // A torch inside the hand: part of the layer is behind any view from it.
  assert.equal(fit(0, -0.25, -0.6), 0);
  // The casters in front but another part of the layer behind the lamp.
  assert.equal(fit(0, 0.5, -0.6, Float32Array.of(-0.2, -0.4, -0.8, 0.2, 1, -0.4)), 0);
});

test('the layer\'s records name its own views alone, whatever the world\'s hold', () => {
  // As after the shadow director took the named lamp's world views: its world record holds none.
  const list = lights(lamp(1.5), lamp(2), { kind: 'directional', direction: [0, -1, 0], castShadows: true });
  list.u32[0 * LIGHT_FLOATS + L_INFO + 2] = 0;
  list.u32[1 * LIGHT_FLOATS + L_INFO + 2] = 7;
  const world = list.u32.slice();
  const run = state({ lights: 1 });
  run.s.named = [named(list, 0)];
  run.step(list);
  const { set, order } = spheres([0, -0.25, -0.6, 0.25]), views = new LayerShadowViews();
  const frame = new Float32Array(FRAME_FLOATS), records = list.u32.slice(), box = Float32Array.of(-0.25, -0.5, -0.85, 0.25, 0, -0.35);
  views.build(run.s, list, set, order, 1, box, EYE, 512, frame, records);
  const z = (i: number): number => records[i * LIGHT_FLOATS + L_INFO + 2];
  assert.equal(z(0), 2, 'the lamp: view 1, at full strength');
  assert.equal(z(1), 0, 'a lamp without a layer map reads none, though it has a world view');
  assert.equal(z(2), 1, 'the sun: view 0');
  assert.deepEqual([...list.u32], [...world], 'the scene\'s records are left as they are: the world\'s share follows them');
  assert.deepEqual([...views.drawn], [1, 1, 0, 0, 0]);
  // The six views a point light picks from are the one map.
  const matrix = (v: number): number[] => [...frame.slice(F_SHADOW_MATRICES + v * 16, F_SHADOW_MATRICES + v * 16 + 16)];
  for (let v = 2; v <= 6; v++) assert.deepEqual(matrix(v), matrix(1));
  for (let v = 1; v <= 6; v++) assert.equal(frame[F_SHADOW_PARAMS + v * 4], 1, 'atlas layer 1');
});

test('choosing the lamps and fitting the views allocate nothing in steady frames', async (t) => {
  const result = await runProbe([fileURLToPath(new URL('./first-person-shadow-alloc-probe.ts', import.meta.url))]);
  t.diagnostic(result.stdout.trim());
  assert.equal(result.status, 0, result.stderr);
});
