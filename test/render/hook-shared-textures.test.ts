// SceneOptions.hookShared: textures every hook of a scene shares. The scene's copies of the hooks carry them, its
// materials are filled with them, and a material that gives its own is refused.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { checkHookDesc, engineModuleNames, type HookDef } from '../../src/render/hooks.ts';
import { fillSharedTextures, shareHooks } from '../../src/render/hook-streams.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const def = (name: string, textures: string[], id: number): HookDef => ({
  id, ...checkHookDesc({ name, textures, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' }, NAMES),
});
const HOOKS = () => new Map([['floor', def('floor', ['table', 'wear'], 1)], ['plain', def('plain', ['wear'], 2)], ['bare', def('bare', [], 3)]]);
interface Named { name: string; hook?: string; hookTextures?: Record<string, number> }
const content = (materials: Named[]): { materials: Named[]; textures: object[] } => ({ materials, textures: [{}, {}, {}] });

test('materials take the shared textures of their hook, and the registry record is untouched', () => {
  const hooks = HOOKS();
  const out = shareHooks(hooks, content([{ name: 'a', hook: 'floor', hookTextures: { wear: 1 } }, { name: 'b', hook: 'plain' }, { name: 'c' }]), { textures: { table: 2 } });
  assert.deepEqual(out.content.materials.map(m => m.hookTextures), [{ wear: 1, table: 2 }, undefined, undefined]);
  assert.deepEqual(out.hooks.get('floor')!.sharedTextures, { table: 2 });
  assert.equal(out.hooks.get('plain'), hooks.get('plain'));
  assert.equal(hooks.get('floor')!.sharedTextures, undefined);
  // A material an edit adds is filled the same way.
  assert.deepEqual(fillSharedTextures(out.hooks, { name: 'd', hook: 'floor' } as MaterialDesc).hookTextures, { table: 2 });
  assert.throws(() => fillSharedTextures(out.hooks, { name: 'e', hook: 'floor', hookTextures: { table: 2 } }), /from SceneOptions.hookShared/);
});

test('a scene without hookShared keeps its hooks and content', () => {
  const hooks = HOOKS(), given = content([{ name: 'a', hook: 'floor' }]);
  const out = shareHooks(hooks, given, undefined);
  assert.equal(out.hooks, hooks);
  assert.equal(out.content, given);
});

test('a name no hook declares and an index that is no texture are refused', () => {
  const share = (textures: object) => () => shareHooks(HOOKS(), content([]), { textures });
  assert.throws(share({ lamps: 0 }), /no hook of the scene declares a texture 'lamps'/);
  assert.throws(share({ wear: 3 }), /is not a texture of the scene/);
  assert.throws(() => shareHooks(HOOKS(), content([]), 4), /hookShared: expected/);
});
