// A light that asks for a shadow and gets none, because of the tier's caster count or the 32 views, is named once.

import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { createLightRecords, writeLight } from '../../src/render/lights.ts';
import { knobsFor } from '../../src/render/quality.ts';
import { assignViews } from '../../src/render/shadow-frame.ts';
import type { LightDesc } from '../../src/scene-contract/content-types.ts';

const point = (name?: string): LightDesc => ({ kind: 'point', position: [0, 0, 0], range: 5, castShadows: true, ...(name === undefined ? {} : { name }) });

function warnings(t: TestContext, tier: 'low' | 'high', casters: number, lights: LightDesc[]): string[] {
  const list = createLightRecords(lights.length, null);
  lights.forEach((light, i) => writeLight(list, i, light));
  list.count = lights.length;
  const seen: string[] = [];
  const mock = t.mock.method(console, 'warn', (message: string) => { seen.push(message); });
  assignViews({ ...knobsFor(tier), shadowCasters: casters }, list);
  mock.mock.restore();
  return seen;
}

test('lights past the caster count are reported once, by the first of them and how many follow', t => {
  assert.deepEqual(warnings(t, 'high', 2, [point('a'), point('b'), point('c'), point(), point('e')]),
    ["[zorza] light 2 'c' casts no shadow: this quality tier shadows 2 spot and point lights (2 more like it)"]);
  assert.deepEqual(warnings(t, 'high', 2, [point('a'), point('b'), point()]),
    ['[zorza] light 2 casts no shadow: this quality tier shadows 2 spot and point lights']);
  assert.deepEqual(warnings(t, 'high', 2, [point('a'), point('b')]), []);
});

test('a point light whose six views no longer fit is reported with the view budget', t => {
  // Five point lights take 30 of the 32 views; the sixth does not fit, and a spot still does.
  const lights = [0, 1, 2, 3, 4, 5].map(i => point(`p${i}`));
  lights.push({ kind: 'spot', position: [0, 0, 0], direction: [0, -1, 0], innerAngle: 0.3, outerAngle: 0.5, range: 5, castShadows: true });
  assert.deepEqual(warnings(t, 'high', 10, lights),
    ["[zorza] light 5 'p5' casts no shadow: a scene has 32 shadow views, and a point light takes 6"]);
});

test('a tier without shadow maps reports nothing: no light there casts', t => {
  assert.deepEqual(warnings(t, 'low', 0, [point('a'), point('b')]), []);
});
