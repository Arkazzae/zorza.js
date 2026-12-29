// scene.lights: lights by name and by index, setters that write what a whole description would, members a kind does not
// have, visible, set({ … }), addLight and remove(), and the scene's end. Every record is compared with the one
// writeLight makes from the equivalent description in a light list of its own.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { installFakeWebGpu } from '../render/fakes.ts';
import { createEngine, type Engine, type LightDesc, type Scene } from '../../src/engine.ts';
import { createLightRecords, writeLight, LIGHT_FLOATS, L_COLOR, L_INFO, type LightList } from '../../src/render/lights.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { hexToLinear } from '../../src/core/math/color.ts';
import { closestNames } from '../../src/scene/named.ts';

const box: MeshDesc = {
  name: 'box', layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
  indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
  aabbMin: [-1, 0, -1], aabbMax: [1, 1, 1], uvMin: [0, 0], uvMax: [1, 1],
  submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
};
const sun: LightDesc = { kind: 'directional', direction: [0, -1, 0], color: [1, 0.9, 0.8], intensity: 3 };
const lamp: LightDesc = { kind: 'point', position: [1, 2, 3], range: 8, color: [1, 0.8, 0.6], intensity: 2 };
const cone: LightDesc = {
  kind: 'spot', position: [0, 4, 0], direction: [0, -1, 0.2], range: 12, intensity: 5, innerAngle: 0.5, outerAngle: 0.7,
};

async function open(): Promise<{ engine: Engine; restore: () => void }> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', onError: (m) => { throw new Error(m); } });
  return { engine, restore: () => { engine.destroy(); fake.restore(); } };
}

async function withScene(lights: Record<string, LightDesc> | LightDesc[], run: (scene: Scene) => void | Promise<void>, maxLights?: number): Promise<void> {
  const { engine, restore } = await open();
  try {
    const scene = await engine.createScene({ meshes: [box], statics: [{ mesh: 0 }], lights }, { mergeStatics: false, ...(maxLights ? { maxLights } : {}) });
    await run(scene);
    scene.destroy();
  } finally {
    restore();
  }
}

/** The record of light `i` as writeLight writes it from `d` (a list of its own). */
function recordOf(d: LightDesc): number[] {
  const list = createLightRecords(1, null);
  writeLight(list, 0, d);
  return [...list.f32.subarray(0, LIGHT_FLOATS)];
}

function recordAt(list: LightList, i: number): number[] {
  return [...list.f32.subarray(i * LIGHT_FLOATS, (i + 1) * LIGHT_FLOATS)];
}

test('a record gives its lights by name, in its order, with their names and kinds', async () => {
  await withScene({ sun, lamp, cone }, (scene) => {
    const lights = scene.lights;
    assert.ok(scene.lights === lights, 'one record per scene');
    assert.deepEqual(Object.keys(lights), ['sun', 'lamp', 'cone']);
    assert.equal(lights.sun.name, 'sun'); assert.equal(lights.sun.index, 0); assert.equal(lights.sun.kind, 'directional');
    assert.equal(lights.lamp.kind, 'point'); assert.equal(lights.cone.kind, 'spot'); assert.equal(lights.cone.index, 2);
    assert.equal(lights[0], undefined, 'a record has no indices');
    assert.equal(lights.sun.intensity, 3);
    assert.deepEqual(Array.from(lights.lamp.position), [1, 2, 3]);
    assert.ok(lights.sun.alive);
  });
});

test('a list gives its lights by index and by the name of their entry; a shared name throws and names the indices', async () => {
  await withScene([{ ...sun, name: 'sun' }, lamp, { ...lamp, name: 'torch' }, { ...cone, name: 'torch' }], (scene) => {
    const lights = scene.lights;
    assert.ok(lights.sun === lights[0]);
    assert.deepEqual(Object.keys(lights), ['0', '1', '2', '3']);
    assert.equal(lights[4], undefined);
    assert.throws(() => lights.snu, /did you mean 'sun'\?/);
    assert.ok(Array.isArray(lights) && lights instanceof Array);
    assert.deepEqual(Array.from(lights, light => light.index), [0, 1, 2, 3]);
    assert.equal(lights[1].name, null);
    assert.equal(lights[2].name, 'torch');
    assert.throws(() => lights.torch, /scene\.lights\.torch: 2 lights have this name; use scene\.lights\[2\] or \[3\]/);
  });
});

test('names that would hide a member or read as an index are refused when the scene is made', async () => {
  const { engine, restore } = await open();
  try {
    for (const bad of ['length', 'map', '0', '12', 'constructor', '']) {
      await assert.rejects(engine.createScene({ meshes: [box], lights: { [bad]: sun } }), /cannot name a light|non-empty string/, bad);
      await assert.rejects(engine.createScene({ meshes: [box], lights: [{ ...sun, name: bad }] }), /cannot name a light|non-empty string/, bad);
    }
    await assert.rejects(engine.createScene({ meshes: [box], lights: { sun: { ...sun, name: 'moon' } } }), /lights\.sun has name 'moon'; in a record the key is the name/);
  } finally {
    restore();
  }
});

test('a misspelt name throws with the closest names', async () => {
  await withScene({ sun, lamp, cone }, (scene) => {
    assert.throws(() => scene.lights.snu, /scene\.lights has no light 'snu'; did you mean 'sun'\?/);
    assert.throws(() => scene.lights.lmap, /did you mean 'lamp'\?/);
    assert.throws(() => scene.lights.zzzzzzzz, /has no light 'zzzzzzzz'; it has 'sun', 'lamp', 'cone'/);
    assert.equal(String(scene.lights.sun.name), 'sun');
  });
  assert.deepEqual(closestNames('Sun', ['sun', 'sum', 'moon']), ['sun', 'sum']);
  assert.deepEqual(closestNames('x', ['alpha']), []);
});

test('each setter writes the record a whole description gives', async () => {
  await withScene({ sun, lamp, cone }, (scene) => {
    const list = scene.internal.lights, { sun: s, lamp: l, cone: c } = scene.lights;
    s.intensity = 1.5;
    s.color = [0.5, 0.25, 1];
    s.direction.x = 0.5; s.direction.z = -0.25;
    assert.deepEqual(recordAt(list, 0), recordOf({ ...sun, intensity: 1.5, color: [0.5, 0.25, 1], direction: [0.5, -1, -0.25] }));
    l.position.set(4, 5, 6); l.position.y = 7;
    l.range = 3.5; l.color.y = 0.25; l.intensity = 0.75;
    assert.deepEqual(recordAt(list, 1), recordOf({ ...lamp, position: [4, 7, 6], range: 3.5, color: [1, 0.25, 0.6], intensity: 0.75 }));
    c.innerAngle = 0.3; c.outerAngle = 0.6; c.direction = [0, -1, 0]; c.position = [1, 1, 1];
    assert.deepEqual(recordAt(list, 2), recordOf({ ...cone, innerAngle: 0.3, outerAngle: 0.6, direction: [0, -1, 0], position: [1, 1, 1] }));
    // Reading gives what was written: linear colour, the direction as written, float32 numbers.
    assert.deepEqual(Array.from(s.color), [0.5, 0.25, 1]);
    assert.deepEqual(Array.from(s.direction), [0.5, -1, -0.25]);
    assert.equal(c.outerAngle, Math.fround(0.6));
    assert.equal(l.range, 3.5);
  });
});

test('a direction written through zero keeps the last until it is not zero', async () => {
  await withScene({ sun }, (scene) => {
    const list = scene.internal.lights, d = scene.lights.sun.direction;
    d.set(0, 0, 0);
    assert.deepEqual(recordAt(list, 0), recordOf(sun));
    scene.lights.sun.set({ intensity: 4 });
    assert.deepEqual(recordAt(list, 0), recordOf({ ...sun, intensity: 4 }));
    assert.deepEqual(Array.from(d), [0, 0, 0], 'the live vector keeps the partial edit');
    assert.throws(() => scene.lights.sun.set({ direction: [0, 0, 0] }), /direction must be finite and non-zero/);
    scene.lights.sun.set({ intensity: sun.intensity });
    d.x = 2;
    assert.deepEqual(recordAt(list, 0), recordOf({ ...sun, direction: [1, 0, 0] }));
  });
});

test('colour strings are sRGB hex, read back as linear numbers; others are refused', async () => {
  const out = [0, 0, 0];
  assert.ok(hexToLinear(out, '#ff8000'));
  assert.deepEqual(out, [1, Math.pow((128 / 255 + 0.055) / 1.055, 2.4), 0]);
  assert.ok(hexToLinear(out, '#FFF'));
  assert.deepEqual(out, [1, 1, 1]);
  for (const bad of ['ff8000', '#ff80', '#ff800g', '#ff80001', 'red', '']) assert.equal(hexToLinear(out, bad), false, bad);
  await withScene({ lamp }, (scene) => {
    const l = scene.lights.lamp, list = scene.internal.lights;
    l.color = '#336699';
    const linear = [0, 0, 0];
    hexToLinear(linear, '#336699');
    assert.deepEqual(Array.from(l.color), linear.map(Math.fround));
    assert.deepEqual(recordAt(list, 0), recordOf({ ...lamp, color: linear }));
    assert.throws(() => { l.color = 'red'; }, /light 'lamp'\.color: expected a colour '#rgb' or '#rrggbb', or three linear numbers, got 'red'/);
    assert.throws(() => { l.color = [1, NaN, 1]; }, /light 'lamp': color\.y: expected a finite number/);
  });
});

test('a member the kind does not have throws and names the kind', async () => {
  await withScene({ sun, lamp, cone }, (scene) => {
    const { sun: s, lamp: l } = scene.lights;
    assert.throws(() => s.position, /light 'sun' is a directional light, which has no position; change its kind with set/);
    assert.throws(() => { s.range = 2; }, /directional light, which has no range/);
    assert.throws(() => s.innerAngle, /directional light, which has no innerAngle/);
    assert.throws(() => l.direction, /light 'lamp' is a point light, which has no direction/);
    assert.throws(() => { l.outerAngle = 0.4; }, /point light, which has no outerAngle/);
  });
});

test('values out of range are refused and change nothing', async () => {
  await withScene({ lamp, cone }, (scene) => {
    const { lamp: l, cone: c } = scene.lights, list = scene.internal.lights, before = [...list.f32];
    assert.throws(() => { l.intensity = -1; }, /light 'lamp'\.intensity: expected a finite number, 0 or more, got -1/);
    assert.throws(() => { l.intensity = NaN; }, /intensity/);
    assert.throws(() => { l.range = 0; }, /range: expected a finite number above 0/);
    assert.throws(() => { c.innerAngle = 4; }, /innerAngle: expected radians from 0 to π/);
    assert.throws(() => { l.visible = 1 as unknown as boolean; }, /visible: expected true or false/);
    assert.throws(() => { l.position.y = Infinity; }, /position\.y: expected a finite number/);
    assert.deepEqual([...list.f32], before);
  });
});

test('visible = false draws as intensity 0 and keeps the intensity', async () => {
  await withScene({ lamp }, (scene) => {
    const l = scene.lights.lamp, list = scene.internal.lights;
    l.visible = false;
    assert.equal(l.visible, false);
    assert.deepEqual(recordAt(list, 0), recordOf({ ...lamp, intensity: 0 }));
    l.intensity = 4;
    assert.equal(l.intensity, 4);
    assert.deepEqual(recordAt(list, 0), recordOf({ ...lamp, intensity: 0 }));
    l.visible = true;
    assert.deepEqual(recordAt(list, 0), recordOf({ ...lamp, intensity: 4 }));
  });
});

test('set changes several fields, the kind too, and refuses what it cannot do', async () => {
  await withScene({ sun, lamp }, (scene) => {
    const { lamp: l, sun: s } = scene.lights, list = scene.internal.lights;
    assert.ok(l.set({ kind: 'spot', direction: [0, -1, 0], innerAngle: 0.3, outerAngle: 0.5, intensity: 6 }) === l);
    assert.equal(l.kind, 'spot');
    assert.deepEqual(recordAt(list, 1), recordOf({ ...lamp, kind: 'spot', direction: [0, -1, 0], innerAngle: 0.3, outerAngle: 0.5, intensity: 6 }));
    l.set({ kind: 'point' });
    assert.deepEqual(recordAt(list, 1), recordOf({ ...lamp, intensity: 6 }));
    l.set({ visible: false, layer: 2 });
    assert.equal(l.visible, false);
    assert.equal(list.u32[LIGHT_FLOATS + L_INFO + 1], 2);
    assert.throws(() => l.set({ kind: 'spot' }), /a spot light needs a direction, innerAngle and outerAngle/);
    assert.throws(() => s.set({ kind: 'point' }), /a point light needs a position and a range/);
    assert.throws(() => s.set({ range: 3 }), /a directional light has no range/);
    assert.throws(() => s.set({ radius: 1 }), /a directional light has no radius/);
    assert.throws(() => l.set({ radius: -1 }), /radius: expected metres, 0 or more, got -1/);
    // A lamp's size goes with the lamp: a directional light has none.
    l.set({ radius: 0.5 });
    assert.equal((list.descs[1] as { radius?: number }).radius, 0.5);
    l.set({ kind: 'directional', direction: [0, -1, 0] });
    assert.equal('radius' in list.descs[1]!, false);
    assert.throws(() => l.set({ intensty: 2 } as never), /set has no field 'intensty'; did you mean 'intensity'\?/);
    assert.throws(() => l.set({ shadow: { near: 1 } } as never), /shadow views are made with the scene/);
    assert.throws(() => l.set({ castShadows: true }), /shadow views are made with the scene; put the light into the scene's content with castShadows: true and visible: false/);
    assert.throws(() => l.set({ name: 'x' } as never), /a light keeps its name/);
  });
});

test('addLight takes the first free slot, remove() frees it, and the old object stays dead', async () => {
  await withScene({ sun, lamp, cone }, (scene) => {
    const list = scene.internal.lights, old = scene.lights.lamp;
    old.remove();
    assert.equal(old.alive, false);
    assert.throws(() => old.intensity, /light 'lamp'\.intensity: the light was removed/);
    assert.throws(() => { old.intensity = 1; }, /the light was removed/);
    assert.throws(() => scene.lights.lamp, /has no light 'lamp'/);
    old.remove();
    assert.equal(list.count, 3, 'a free slot below the last keeps the count');
    assert.deepEqual(recordAt(list, 1).slice(L_COLOR, L_COLOR + 3), [0, 0, 0]);
    const torch = scene.addLight({ ...lamp, name: 'torch', intensity: 9 });
    assert.equal(torch.index, 1);
    assert.ok(torch !== old && scene.lights.torch === torch);
    assert.equal(old.alive, false, 'a Light made later in the slot is another object');
    assert.deepEqual(recordAt(list, 1), recordOf({ ...lamp, intensity: 9 }));
    assert.throws(() => scene.addLight({ ...lamp, name: 'torch' }), /a light named 'torch' is in the scene already/);
    // Removing the last slots lowers the count.
    scene.lights.cone.remove();
    torch.remove();
    assert.equal(list.count, 1);
    assert.equal(scene.addLight(lamp).index, 1);
  });
});

test('auto clustering and stats count live lights across a hole and its reuse', async () => {
  const { engine, restore } = await open();
  try {
    const scene = await engine.createScene({ meshes: [box], lights: [sun, ...Array.from({ length: 12 }, () => lamp)] });
    const camera = engine.createCamera();
    engine.frame(scene, camera, 0);
    assert.deepEqual([engine.stats.clustered, engine.stats.lights], [1, 13]);
    scene.lights[1].remove();
    engine.frame(scene, camera, 16);
    assert.equal(scene.internal.lights.count, 13, 'the last light still needs slot 12');
    assert.deepEqual([engine.stats.clustered, engine.stats.lights], [0, 12]);
    const replacement = scene.addLight(lamp);
    assert.equal(replacement.index, 1);
    replacement.set({ intensity: 3 });
    engine.frame(scene, camera, 32);
    assert.deepEqual([engine.stats.clustered, engine.stats.lights], [1, 13]);
  } finally { restore(); }
});

test('a kept vector of a removed light writes no other light', async () => {
  await withScene({ lamp }, (scene) => {
    const list = scene.internal.lights, l = scene.lights.lamp, at = l.position;
    l.remove();
    const other = scene.addLight({ ...lamp, position: [9, 9, 9] });
    assert.equal(other.index, l.index);
    assert.throws(() => { at.x = 1; }, /light 'lamp'\.position: the light was removed/);
    assert.deepEqual(Array.from(other.position), [9, 9, 9]);
    assert.deepEqual(recordAt(list, 0), recordOf({ ...lamp, position: [9, 9, 9] }));
  });
});

test('removing a directional light frees one of the three directional places', async () => {
  const d = (x: number): LightDesc => ({ kind: 'directional', direction: [x, -1, 0] });
  await withScene({ a: d(0), b: d(1), c: d(2) }, (scene) => {
    assert.throws(() => scene.addLight(d(3)), /at most 3 directional lights/);
    scene.lights.b.remove();
    assert.equal(scene.internal.lights.directionalCount, 2);
    const e = scene.addLight({ ...d(3), name: 'e' });
    assert.equal(e.index, 1);
    assert.equal(scene.internal.lights.directionalCount, 3);
  });
});

test('addLight refuses shadows, a full list and a bad name', async () => {
  await withScene([sun], (scene) => {
    assert.throws(() => scene.addLight({ ...lamp, castShadows: true }), /addLight: shadow views are made with the scene/);
    scene.addLight(lamp);
    assert.throws(() => scene.addLight(lamp), /addLight: all light slots are taken; raise SceneOptions\.maxLights/);
    assert.throws(() => scene.addLight({ ...lamp, name: 'length' }), /cannot name a light/);
    assert.ok(scene.lights[1].alive, 'an unnamed light added to a list has its index');
  }, 2);
});

test('a destroyed scene: its lights throw, and so does scene.lights', async () => {
  const { engine, restore } = await open();
  try {
    const scene = await engine.createScene({ meshes: [box], lights: { lamp } });
    const l = scene.lights.lamp, at = l.position;
    scene.destroy();
    assert.equal(l.alive, false);
    assert.throws(() => { l.intensity = 1; }, /light 'lamp'\.intensity: the scene was destroyed/);
    assert.throws(() => l.kind, /the scene was destroyed/);
    assert.throws(() => { at.y = 1; }, /the scene was destroyed/);
    assert.throws(() => scene.lights, /lights: the scene was destroyed/);
    assert.throws(() => scene.addLight(lamp), /addLight: the scene was destroyed/);
    l.remove();
  } finally {
    restore();
  }
});

test('a light hidden in the content can be switched on without resetting its intensity', async () => {
  await withScene({ sun: { ...sun, visible: false } }, scene => {
    const light = scene.lights.sun;
    assert.equal(light.visible, false);
    assert.equal(light.intensity, 3);
    assert.throws(() => light.set({ intensity: -1, visible: true }));
    assert.equal(light.visible, false);
    light.visible = true;
    assert.deepEqual(recordAt(scene.internal.lights, 0), recordOf(sun));
  });
});
