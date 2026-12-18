// The cases where an action or context object, or a name, could be silently wrong. Each case has a mutation in
// mutations.sh that takes its check out and must make the case fail.
//
// Cases that do not apply to input, and why: actions and contexts are never removed, so there is no removed object,
// reused slot, wrapped generation or listener after a reuse; `input.detach()` only removes the DOM listeners, and the
// map keeps reading replays and injected records after it, so there is no destroyed state to refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActionMap } from '../../src/input/index.ts';
import { Key } from '../../src/input/raw.ts';
import { rig } from './fake-dom.ts';

test('storage grew: an action made first still reads its own state after 50 more replace the arrays', () => {
  const r = rig();
  const map = createActionMap(r.input);
  const jump = map.action('jump', { bindings: ['Space'] });
  r.frame();
  // Read once before the growth, as a game does on its first frame.
  assert.equal(jump.pressed, false); assert.equal(jump.held, false); assert.equal(jump.value, 0);
  for (let i = 0; i < 50; i++) map.action(`extra${i}`, { bindings: ['KeyQ'] });
  const fire = map.action('fire', { kind: 'axis', bindings: ['1d(KeyA,KeyD)'] });
  r.key('keydown', 'Space'); r.key('keydown', 'KeyD');
  r.frame();
  assert.equal(jump.pressed, true, 'pressed after growth');
  assert.equal(jump.held, true, 'held after growth');
  assert.equal(jump.value, 1, 'value after growth');
  assert.equal(fire.value, 1);
  r.key('keyup', 'Space');
  r.frame();
  assert.equal(jump.released, true, 'released after growth');
  assert.equal(jump.held, false);
});

test('fixed step: an edge reaches the first tick only, through the object', () => {
  const r = rig({ fixedStep: true });
  const map = createActionMap(r.input);
  const jump = map.action('jump', { bindings: ['Space'] });
  r.key('keydown', 'Space');
  r.frame();
  const seen: boolean[] = [];
  for (let t = 0; t < 3; t++) { r.input.beginTick(); seen.push(jump.pressed); }
  assert.deepEqual(seen, [true, false, false]);
});

test('another map: a context of one map is refused by another map', () => {
  const r = rig();
  const a = createActionMap(r.input), b = createActionMap(r.input);
  a.context('first');
  const menu = a.context('menu', { enabled: false });
  b.context('play');
  assert.throws(() => b.action('ok', { context: menu, bindings: ['Enter'] }), /belongs to another action map/);
});

test('another writer: load(), a swap from another action and resetBindings() are seen by the objects', () => {
  const r = rig();
  const map = createActionMap(r.input);
  const jump = map.action('jump', { bindings: ['Space'] });
  const crouch = map.action('crouch', { bindings: ['KeyC'] });
  assert.deepEqual(jump.bindings, ['Space']);
  map.load({ v: 1, actions: { jump: ['KeyJ'] } });
  assert.deepEqual(jump.bindings, ['KeyJ'], 'load rebinds the object');
  r.key('keydown', 'KeyJ'); r.frame();
  assert.equal(jump.pressed, true);
  r.key('keyup', 'KeyJ'); r.frame();
  const res = crouch.setBinding(0, 'KeyJ', { policy: 'swap' });
  assert.equal(res.ok, true);
  assert.ok(res.conflicts[0].action === jump, 'the conflict names the object');
  assert.deepEqual(jump.bindings, ['KeyC'], 'the swap rewrote the other action');
  map.resetBindings();
  assert.deepEqual(jump.bindings, ['Space']);
  assert.deepEqual(crouch.bindings, ['KeyC']);
});

test('context object: enabling it prevents its keys, and a new priority reorders evaluation', () => {
  const r = rig();
  const map = createActionMap(r.input);
  const play = map.context('play');
  const menu = map.context('menu', { enabled: false });
  const ok = map.action('ok', { context: menu, bindings: ['Enter'] });
  const go = map.action('go', { context: play, bindings: ['Enter'] });
  r.frame();
  menu.enabled = true;
  assert.equal(menu.enabled, true);
  map.get('go').context.enabled = false;
  assert.equal(play.enabled, false);
  assert.equal(r.input.keyPrevent[Key.Enter], 1, 'the enabled menu prevents its key');
  menu.enabled = false;
  assert.equal(r.input.keyPrevent[Key.Enter], 0, 'no enabled context binds Enter');
  menu.enabled = true; play.enabled = true;
  // Equal priority: play (made first) consumes Enter. Raised priority: menu takes it.
  r.key('keydown', 'Enter'); r.frame();
  assert.equal(go.pressed, true); assert.equal(ok.pressed, false);
  r.key('keyup', 'Enter'); r.frame();
  menu.priority = 5;
  r.key('keydown', 'Enter'); r.frame();
  assert.equal(ok.pressed, true, 'the raised context runs first'); assert.equal(go.pressed, false);
});

test('names: an unknown key, button, pad control or claim throws instead of reading false', () => {
  const r = rig();
  r.frame();
  assert.throws(() => r.input.keyboard.held('KeyQQ' as never), /unknown key 'KeyQQ'/);
  assert.throws(() => r.input.keyboard.pressed('keyw' as never), /unknown key 'keyw'/);
  assert.throws(() => r.input.mouse.held('Left' as never), /unknown mouse button 'Left'/);
  assert.throws(() => r.input.pads.held('Z' as never), /unknown pad button 'Z'/);
  assert.throws(() => r.input.claim('mouse' as never), /unknown claim 'mouse'/);
  assert.equal(r.input.keyboard.held('KeyW'), false);
  assert.equal(r.input.mouse.held('left'), false);
});
