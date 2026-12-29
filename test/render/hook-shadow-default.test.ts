// Which hooks cast shadows without saying so (HookDesc.castShadows, from 0.9.0): one without `fn vertex` moves nothing,
// so its meshes cast as they would without it; one that moves vertices casts only when it says so, and the development
// build warns once when a material that could cast uses such a hook. examples/hook-shadow-check holds the pictures.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { resolveMaterial } from '../../src/render/content-defaults.ts';
import { checkHookDesc, engineModuleNames, type HookDef, type HookDesc } from '../../src/render/hooks.ts';
import { checkHookTextureBudget } from '../../src/render/hook-streams.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const SURFACE = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }';
const VERTEX = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position, v.normal, v.tangent); }';
const def = (d: Omit<HookDesc, 'name'>, id = 1, name = 'h'): HookDef => ({ id, ...checkHookDesc({ name, ...d }, NAMES) });

test('a hook that moves nothing casts by default, one that moves vertices only when it says so', () => {
  const casts = (d: Omit<HookDesc, 'name'>) => { const out = def(d); return [out.castShadows, out.quiet === true]; };
  assert.deepEqual(casts({ wgsl: SURFACE }), [true, false]);
  assert.deepEqual(casts({ wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color; }' }), [true, false]);
  assert.deepEqual(casts({ wgsl: SURFACE, castShadows: false }), [false, false]);
  assert.deepEqual(casts({ wgsl: VERTEX, maxDisplacement: 0 }), [false, true]);
  assert.deepEqual(casts({ wgsl: VERTEX, maxDisplacement: 0, castShadows: false }), [false, false]);
  assert.deepEqual(casts({ wgsl: `${VERTEX}\n${SURFACE}`, maxDisplacement: 0, castShadows: true }), [true, false]);
});

test('the development build warns once about a vertex hook that says nothing, when a material that could cast names it', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const hooks = [null, def({ wgsl: VERTEX, maxDisplacement: 0 }, 1, 'sway'), def({ wgsl: SURFACE }, 2, 'paint'), def({ wgsl: VERTEX, maxDisplacement: 0, castShadows: false }, 3, 'still')];
  const check = (names: [string, number, ('blend' | 'additive')?][], first?: number) => checkHookTextureBudget(
    names.map(([name, , alphaMode], i) => resolveMaterial({ name, ...(alphaMode ? { alphaMode } : {}) }, i)), names.map((n) => n[1]), hooks, 16, () => 0, first);
  check([['glass pane', 1, 'blend'], ['glow', 1, 'additive'], ['wall', 2], ['flag', 3], ['plain', 0]]);
  assert.equal(warn.mock.callCount(), 0);
  // An edit's materials are checked the same way (first: the material's place in the scene).
  check([['grass', 1]], 4);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /hook 'sway' moves vertices and has no castShadows, so the meshes of material grass cast no shadow/);
  check([['reeds', 1]], 5);
  check([['grass', 1]]);
  assert.equal(warn.mock.callCount(), 1);
});
