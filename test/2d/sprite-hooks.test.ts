import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spriteHookGlsl } from '../../src/2d/sprite-hook-glsl.ts';
import { createSpriteHookRecord } from '../../src/2d/sprite-hook-record.ts';
import { checkSpriteHooks } from '../../src/2d/sprite-hooks.ts';
import type { Texture2D, TextureRecord } from '../../src/2d/scene.ts';

const body = 'fn sprite(i: SpriteHookIn) -> vec4f { return vec4f(i.uv, 0.0, 1.0); }';

test('sprite hooks use the portable shader subset and validate entry points at registration', () => {
  const definition = checkSpriteHooks([{ name: 'plain', wgsl: body }]).get('plain')!;
  assert.match(spriteHookGlsl(definition).code, /vec4 sprite\(SpriteHookIn i\)/);
  assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: 'fn sprite() -> f32 { return 1.0; }' }]), /expected fn sprite/);
  assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: 'fn sprite(i: SpriteHookIn) -> vec4f { discard; }' }]), /discard/);
  assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: body }, { name: 'plain', wgsl: body }]), /duplicate name/);
  assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: body, textures: {
    a: 'rgba8', b: 'r8', c: 'r16uint', d: 'rg8',
  } }]), /at most four textures/);
  assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: body, params: {
    a: 'vec3f', b: 'vec3f', c: 'vec3f', d: 'vec3f', e: 'vec3f',
  } }]), /64-byte block/);
  // Names a game gives: none may be a word WGSL or GLSL reserves.
  for (const name of ['loop', 'input', 'gl_x']) {
    assert.throws(() => checkSpriteHooks([{ name, wgsl: body }]), new RegExp(`2D sprite hook: invalid name '${name}'`));
    assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: body, params: { [name]: 'f32' } }]), new RegExp(`2D sprite hook: invalid name '${name}'`));
    assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: body, textures: { [name]: 'r8' } }]), new RegExp(`2D sprite hook: invalid name '${name}'`));
  }
  // The SDR bloom path's second output in every WebGL 2 sprite program.
  assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: body, textures: { bloomEmission: 'r8' } }]), /reserved texture name 'bloomEmission'/);
  assert.throws(() => checkSpriteHooks([{ name: 'plain', wgsl: `fn bloomEmission() -> f32 { return 1.0; }\n${body}` }]),
    /reserved declaration 'bloomEmission'/);
});

test('sprite hook bindings hold the declared texture formats and pack uniforms within vec4 words', () => {
  const definitions = checkSpriteHooks([{ name: 'water', wgsl: body, sourceFormat: 'r32float', textures: { ramp: 'rgba8' },
    params: { gain: 'f32', dark: 'vec3f', light: 'vec3f' } }]);
  const pressure: TextureRecord = { width: 4, height: 4, format: 'r32float', users: 0 };
  const ramp: TextureRecord = { width: 4, height: 1, format: 'rgba8', users: 0 };
  const textures = new Map<Texture2D, TextureRecord>([[ramp, ramp]]);
  const binding = createSpriteHookRecord({ name: 'water', params: { gain: 5, dark: [0, 0, 1] }, textures: { ramp } },
    pressure, definitions, textures);
  assert.deepEqual([...binding.words], [5, 0, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual(binding.textures, [pressure, ramp]);
  assert.throws(() => createSpriteHookRecord({ name: 'missing' }, pressure, definitions, textures), /unknown hook/);
  assert.throws(() => createSpriteHookRecord({ name: 'water' }, ramp, definitions, textures), /source texture/);
  assert.throws(() => createSpriteHookRecord({ name: 'water' }, pressure, definitions, textures), /incompatible texture/);
  assert.throws(() => createSpriteHookRecord({ name: 'water', params: { dark: 1 }, textures: { ramp } }, pressure, definitions, textures), /invalid parameter/);
});
