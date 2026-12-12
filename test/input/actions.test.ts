// Action map: bindings, composites, modifiers, interactions, contexts,
// consumption, rebinding, conflicts, serialisation, fixed-step latching.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLASS_KEYBOARD, Key, PAD_A, PAD_RT, createActionMap, parseBinding } from '../../src/input/index.ts';
import { FakeGamepad, rig } from './fake-dom.ts';

const near = (a: number, b: number, eps = 1e-6, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

function setup(options = {}) {
  const r = rig(options);
  const map = createActionMap(r.input);
  return { r, map, down: (code: string, extra = {}) => r.key('keydown', code, extra), up: (code: string, extra = {}) => r.key('keyup', code, extra) };
}

test('declared bindings are defaults and an invalid declaration can be retried', () => {
  const { r, map, down } = setup({ now: () => 2048 });
  assert.throws(() => map.action('jump', { bindings: ['Space', 'KeyNope'] }), /unknown control/);
  assert.equal(map.actionCount, 0);
  const jump = map.action('jump', { bindings: ['Space', { s: 'PadRT', pressPoint: 0.8 }] });
  assert.deepEqual(map.save(), { v: 1, actions: {} });
  assert.equal(map.bindingOptions(jump, 1).pressPoint, 0.8);
  down('Space');
  r.input.beginFrame();
  assert.equal(r.input.time, 2048);
  assert.equal(map.pressed(jump), true);
});

test('binding specs parse to canonical text and reject nonsense', () => {
  assert.equal(parseBinding('Ctrl+KeyS', null, null).spec, 'Control+KeyS');
  assert.equal(parseBinding('2d(KeyW, KeyS, KeyA, KeyD)', null, null).spec, '2d(KeyW,KeyS,KeyA,KeyD)');
  assert.equal(parseBinding('PadLY+', null, null).spec, 'PadLY+');
  assert.equal(parseBinding('PadLB+PadLY-', null, null).spec, 'PadLB+PadLY-');
  assert.equal(parseBinding('Mouse2', null, null).spec, 'MouseRight');
  assert.equal(parseBinding('PadA@2', null, null).spec, 'PadA@2');
  assert.equal(parseBinding('PadRStick', null, null).dims, 2);
  assert.throws(() => parseBinding('KeyNope', null, null), /unknown control/);
  assert.throws(() => parseBinding('2d(KeyW,KeyS)', null, null), /takes 4/);
  assert.throws(() => parseBinding('PadLStick+KeyA', null, null), /modifier/);
});

test('button: press, hold across frames, release; press and release inside one frame is one active frame', () => {
  const { r, map, down, up } = setup();
  const jump = map.action('jump');
  map.bind(jump, 'Space');
  map.bind(jump, 'PadA');
  r.frame();
  down('Space');
  r.frame();
  assert.equal(map.pressed(jump), true);
  assert.equal(map.active(jump), true);
  r.frame();
  assert.equal(map.pressed(jump), false);
  assert.equal(map.active(jump), true);
  up('Space');
  r.frame();
  assert.equal(map.released(jump), true);
  assert.equal(map.active(jump), false);
  down('Space'); up('Space');
  r.frame();
  assert.equal(map.pressed(jump), true, 'a press inside one frame is not lost');
  assert.equal(map.active(jump), true);
  r.frame();
  assert.equal(map.released(jump), true);
  assert.equal(r.input.keyPrevent[Key.Space], 1, 'bound keys have their default prevented');
});

test('composite WASD → 2D axis, normalised diagonals, largest source wins over a stick', () => {
  const { r, map, down, up } = setup();
  const move = map.action('move', { kind: 'axis2' });
  map.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)');
  map.bind(move, 'PadLStick');
  assert.throws(() => map.bind(move, 'Space'), /2D/);
  r.frame();
  down('KeyW');
  r.frame();
  near(map.x(move), 0); near(map.y(move), 1);
  down('KeyD');
  r.frame();
  near(map.x(move), Math.SQRT1_2); near(map.y(move), Math.SQRT1_2);
  down('KeyS');
  r.frame();
  near(map.x(move), 1); near(map.y(move), 0, 1e-6, 'W and S cancel');
  up('KeyW'); up('KeyS'); up('KeyD');
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  gp.axes = [0, -1, 0, 0];
  r.frame();
  near(map.y(move), 1, 1e-6, 'stick up is +y');
  down('KeyA');
  gp.axes = [0, -0.5, 0, 0];
  r.frame();
  near(map.x(move), -1, 1e-6, 'the key (length 1) beats the half-deflected stick');
  near(map.y(move), 0);
});

test('per-binding scale, invert and dead zone; 1d composite; trigger as button with press point', () => {
  const { r, map, down } = setup();
  const zoom = map.action('zoom', { kind: 'axis' });
  map.bind(zoom, '1d(Minus,Equal)', { scale: 2 });
  const look = map.action('look', { kind: 'axis2' });
  map.bind(look, 'PadRStick', { invertY: true, deadZone: 0.5 });
  const fire = map.action('fire');
  map.bind(fire, 'PadRT', { pressPoint: 0.8 });
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  r.frame();
  down('Equal');
  gp.axes = [0, 0, 0, -1];
  gp.press(PAD_RT, 0.7);
  r.frame();
  near(map.value(zoom), 2);
  near(map.y(look), -1, 1e-6, 'inverted');
  assert.equal(map.active(fire), false, 'below the press point');
  gp.axes = [0, 0, 0.6, 0];
  gp.press(PAD_RT, 1);
  r.frame();
  const rx = (0.6 - 0.15) / 0.8;
  near(map.x(look), (rx - 0.5) / 0.5, 1e-5, 'binding dead zone after the pad dead zone');
  assert.equal(map.pressed(fire), true);
  near(map.value(fire), 1);
});

test('modifiers: Control+KeyS fires instead of KeyS, plain KeyS still works with other modifiers; order matters', () => {
  const { r, map, down, up } = setup();
  const save = map.action('save');
  const back = map.action('back');
  const sprint = map.action('sprint');
  map.bind(save, 'Control+KeyS');
  map.bind(back, 'KeyS');
  map.bind(sprint, 'Shift');
  r.frame();
  down('ControlLeft', { ctrlKey: true });
  down('KeyS', { ctrlKey: true });
  r.frame();
  assert.equal(map.pressed(save), true);
  assert.equal(map.active(back), false, 'the chord consumed the key');
  up('KeyS', { ctrlKey: true }); up('ControlLeft');
  r.frame();
  // Shift held while pressing S: no Shift+S binding, so S moves back and Shift sprints.
  down('ShiftLeft', { shiftKey: true });
  down('KeyS', { shiftKey: true });
  r.frame();
  assert.equal(map.active(back), true);
  assert.equal(map.active(sprint), true);
  up('KeyS', { shiftKey: true }); up('ShiftLeft');
  r.frame();
  // S first, then Control: S keeps moving back and the chord does not fire.
  down('KeyS');
  r.frame();
  down('ControlLeft', { ctrlKey: true });
  r.frame();
  assert.equal(map.active(back), true);
  assert.equal(map.active(save), false);
});

test('interactions: tap, double tap, hold and long press with timing', () => {
  const { r, map, down, up } = setup();
  const use = map.action('use', { interaction: 'tap' });
  const dash = map.action('dash', { interaction: 'doubleTap', context: 0 });
  const reload = map.action('reload', { interaction: 'hold', holdTime: 0.5 });
  const ping = map.action('ping', { interaction: 'longPress', holdTime: 0.5 });
  map.bind(use, 'KeyE'); map.bind(dash, 'KeyQ'); map.bind(reload, 'KeyR'); map.bind(ping, 'KeyP');
  r.frame();
  // Tap: short press fires on release, for one frame.
  down('KeyE'); r.frame(); assert.equal(map.active(use), false);
  r.frame(100); up('KeyE'); r.frame();
  assert.equal(map.pressed(use), true);
  assert.equal(map.tapped(use), true);
  r.frame(); assert.equal(map.active(use), false); assert.equal(map.released(use), true);
  // Too long for a tap.
  down('KeyE'); r.frame(); r.frame(400); up('KeyE'); r.frame();
  assert.equal(map.tapped(use), false);
  // Double tap: second press within 0.3 s of the first tap's release.
  down('KeyQ'); r.frame(); up('KeyQ'); r.frame(50);
  assert.equal(map.tapped(dash), true); assert.equal(map.active(dash), false);
  r.frame(150); down('KeyQ'); r.frame();
  assert.equal(map.doubleTapped(dash), true);
  assert.equal(map.pressed(dash), true);
  up('KeyQ'); r.frame(); r.frame(100); down('KeyQ'); r.frame();
  assert.equal(map.doubleTapped(dash), false, 'a third tap does not double again');
  up('KeyQ'); r.frame(500);
  down('KeyQ'); r.frame(); up('KeyQ'); r.frame(400); down('KeyQ'); r.frame();
  assert.equal(map.doubleTapped(dash), false, 'gap too long');
  up('KeyQ'); r.frame();
  // Hold: active from 0.5 s while held, released on key-up.
  down('KeyR'); r.frame();
  r.frame(300); assert.equal(map.active(reload), false);
  near(map.heldTime(reload), 0.3, 1e-9);
  r.frame(250); assert.equal(map.pressed(reload), true); assert.equal(map.longPressed(reload), true);
  r.frame(); assert.equal(map.active(reload), true);
  up('KeyR'); r.frame(); assert.equal(map.released(reload), true);
  // Long press: one frame at the threshold.
  down('KeyP'); r.frame(); r.frame(600);
  assert.equal(map.pressed(ping), true);
  r.frame(); assert.equal(map.active(ping), false);
  up('KeyP'); r.frame();
  assert.equal(map.tapped(ping), false, 'a long press is not also a tap');
});

test('contexts: layering, consumption, exclusive blocking, the opening key does not trigger the new context', () => {
  const { r, map, down, up } = setup();
  const play = map.context('gameplay');
  const menu = map.context('menu', { priority: 10, exclusive: true, enabled: false });
  const chat = map.context('chat', { priority: 5, enabled: false });
  const pause = map.action('pause', { context: play });
  const jump = map.action('jump', { context: play });
  const move = map.action('move', { context: play, kind: 'axis2' });
  const close = map.action('close', { context: menu });
  const confirm = map.action('confirm', { context: menu });
  const send = map.action('send', { context: chat });
  map.bind(pause, 'Escape'); map.bind(jump, 'Space'); map.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)');
  map.bind(close, 'Escape'); map.bind(confirm, 'Space'); map.bind(send, 'Enter'); map.bind(jump, 'Enter');
  r.frame();
  down('KeyW');
  down('Escape');
  r.frame();
  assert.equal(map.pressed(pause), true);
  map.enable(menu);                          // the game opens its menu
  r.frame();                                 // Escape still held
  assert.equal(map.active(close), false, 'the press that opened the menu does not close it');
  near(map.y(move), 0, 1e-9, 'the exclusive menu blocks movement');
  assert.equal(map.released(pause), true);
  up('Escape'); r.frame();
  down('Space'); r.frame();
  assert.equal(map.pressed(confirm), true);
  assert.equal(map.active(jump), false);
  up('Space');
  down('Escape'); r.frame();
  assert.equal(map.pressed(close), true);
  map.enable(menu, false);                   // closed by Escape; it is still held next frame
  r.frame();
  assert.equal(map.active(pause), false, 'the key that closed the menu does not reopen it');
  near(map.y(move), 1, 1e-9, 'held W moves again once the menu is gone');
  up('Escape'); r.frame();
  // Chat (not exclusive, higher priority): Enter goes to chat and is consumed for gameplay.
  map.enable(chat);
  down('Enter'); r.frame();
  assert.equal(map.pressed(send), true);
  assert.equal(map.active(jump), false, 'consumed by the higher context');
  near(map.y(move), 1, 1e-9, 'unrelated keys pass through');
  up('Enter'); r.frame();
  map.enable(chat, false);
  down('Enter'); r.frame();
  assert.equal(map.pressed(jump), true);
});

test('contexts: a binding-less context can block a device class (text entry)', () => {
  const { r, map, down } = setup();
  const play = map.context('gameplay');
  const typing = map.context('typing', { priority: 1, block: CLASS_KEYBOARD, enabled: false });
  const jump = map.action('jump', { context: play });
  map.bind(jump, 'Space'); map.bind(jump, 'PadA');
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  r.frame();
  map.enable(typing);
  void typing;
  down('Space'); r.frame();
  assert.equal(map.active(jump), false);
  gp.press(PAD_A); r.frame();
  assert.equal(map.pressed(jump), true, 'only the keyboard is blocked');
});

test('UI claims and text fields reach actions through the device layer', () => {
  const { r, map, down } = setup();
  const jump = map.action('jump');
  map.bind(jump, 'Space');
  r.frame();
  r.input.claim(1);
  down('Space'); r.frame();
  assert.equal(map.active(jump), false);
  r.input.release(1);
  r.frame();
  assert.equal(map.active(jump), false, 'a press that began in the UI never reaches gameplay');
});

test('rebinding: conflicts reported, reject / swap / replace policies, composite parts, reset', () => {
  const { r, map } = setup();
  const play = map.context('gameplay');
  const menu = map.context('menu', { group: 1 });
  const move = map.action('move', { kind: 'axis2', context: play });
  const jump = map.action('jump', { context: play });
  const crouch = map.action('crouch', { context: play });
  const ok = map.action('ok', { context: menu });
  map.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)');
  map.bind(jump, 'Space');
  map.bind(crouch, 'KeyC');
  map.bind(ok, 'Space');
  assert.deepEqual(map.allConflicts(), [], 'different groups never conflict');
  let res = map.setBinding(jump, 0, 'KeyW');
  assert.equal(res.ok, true);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].actionName, 'move');
  assert.equal(map.allConflicts().length, 1);
  res = map.setBinding(crouch, 0, 'KeyW', { policy: 'reject' });
  assert.equal(res.ok, false);
  assert.equal(map.bindingSpec(crouch, 0), 'KeyC');
  map.setBinding(jump, 0, 'Space');
  // Swap: crouch takes Space, jump gets crouch's old key.
  res = map.setBinding(crouch, 0, 'Space', { policy: 'swap' });
  assert.equal(res.ok, true);
  assert.equal(map.bindingSpec(crouch, 0), 'Space');
  assert.equal(map.bindingSpec(jump, 0), 'KeyC');
  // Composite part rebinding with swap: up becomes KeyC (jump's key), jump gets KeyW.
  res = map.setBinding(move, 0, 'KeyC', { part: 0, policy: 'swap' });
  assert.equal(map.bindingSpec(move, 0), '2d(KeyC,KeyS,KeyA,KeyD)');
  assert.equal(map.bindingSpec(jump, 0), 'KeyW');
  // Replace: the other composite loses that part.
  res = map.setBinding(crouch, 0, 'KeyA', { policy: 'replace' });
  assert.equal(map.bindingSpec(move, 0), '2d(KeyC,KeyS,None,KeyD)');
  assert.equal(map.setBinding(move, 0, 'Space', { part: 7 }).ok, false);
  assert.equal(map.setBinding(jump, 0, 'NoSuchKey').ok, false);
  // The rebinding works at run time.
  r.frame();
  r.key('keydown', 'KeyW'); r.frame();
  assert.equal(map.pressed(jump), true);
  map.resetBindings();
  assert.equal(map.bindingSpec(move, 0), '2d(KeyW,KeyS,KeyA,KeyD)');
  assert.equal(map.bindingSpec(jump, 0), 'Space');
  // Tap and hold on the same key are complementary, not a conflict.
  const use = map.action('use', { interaction: 'tap', context: play });
  const reload = map.action('reload', { interaction: 'hold', context: play });
  map.bind(use, 'KeyR'); map.bind(reload, 'KeyR');
  assert.equal(map.conflicts(use).length, 0);
});

test('rebinding: replace edits by identity, so earlier removals never shift later slots', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const act = map.action('act');
  const specs = (a: number): string[] => Array.from({ length: map.bindingCount(a) }, (_, s) => map.bindingSpec(a, s));
  map.bind(act, 'KeyW'); map.bind(act, 'KeyA'); map.bind(act, 'KeyX');
  const res = map.setBinding(move, 0, '2d(KeyW,KeyS,KeyA,KeyD)', { policy: 'replace' });
  assert.equal(res.ok, true);
  assert.deepEqual(specs(act), ['KeyX']);
  assert.deepEqual(specs(move), ['2d(KeyW,KeyS,KeyA,KeyD)']);
  assert.deepEqual(res.conflicts.map(c => [c.actionName, c.slot, c.control]), [['act', 0, 'KeyW'], ['act', 1, 'KeyA']]);
  assert.deepEqual(res.removed, res.conflicts, 'both plain bindings were deleted');
});

test('rebinding: replace can empty an action and leaves the target slot where it was', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const act = map.action('act');
  map.bind(act, 'KeyW'); map.bind(act, 'KeyA');
  map.setBinding(move, 0, '2d(KeyW,KeyS,KeyA,KeyD)', { policy: 'replace' });
  assert.equal(map.bindingCount(act), 0);

  const act2 = map.action('act2');
  map.bind(act2, 'KeyW'); map.bind(act2, 'KeyX');
  const res = map.setBinding(act2, 1, 'KeyW', { policy: 'replace' });
  assert.equal(res.ok, true);
  assert.equal(map.bindingCount(act2), 1, 'the removed slot below does not leave a stale write position');
  assert.equal(map.bindingSpec(act2, 0), 'KeyW');
  assert.equal(res.removed.length, 1);
  assert.equal(res.removed[0].spec, 'KeyW');
});

test('rebinding: removed lists deleted conflicts, not rewritten composite parts', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const act = map.action('act');
  map.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)');
  map.bind(act, 'KeyX');
  let res = map.setBinding(act, 0, 'KeyA', { policy: 'replace' });
  assert.equal(res.conflicts.length, 1);
  assert.deepEqual(res.removed, [], 'the composite lost a part but was not deleted');
  assert.equal(map.bindingSpec(move, 0), '2d(KeyW,KeyS,None,KeyD)');
  assert.deepEqual(map.setBinding(act, 0, 'KeyQ').removed, [], 'no conflicts, nothing removed');
  res = map.setBinding(act, 0, 'KeyS', { policy: 'reject' });
  assert.equal(res.ok, false);
  assert.deepEqual(res.removed, [], 'a rejected rebind removes nothing');
  assert.deepEqual(map.setBinding(act, 0, 'NoSuchKey').removed, [], 'nor does a failed parse');
});

test('rebinding: swap removes a conflicting binding that cannot take the old source', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const act = map.action('act');
  map.bind(move, '2d(KeyI,KeyK,KeyJ,KeyL)');
  map.bind(act, 'KeyW');
  const res = map.setBinding(move, 0, '2d(KeyW,KeyS,KeyA,KeyD)', { policy: 'swap' });
  assert.equal(res.ok, true);
  assert.equal(map.bindingSpec(move, 0), '2d(KeyW,KeyS,KeyA,KeyD)');
  assert.equal(map.bindingCount(act), 0, 'a 2D source does not fit a 1D binding, so it is deleted');
  assert.deepEqual(res.removed, res.conflicts);
  assert.equal(res.removed.length, 1);
  assert.equal(res.removed[0].actionName, 'act');
});

test('serialisation: only overrides are saved, round-trips through JSON, bad entries are reported', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const jump = map.action('jump');
  const look = map.action('look', { kind: 'axis2' });
  map.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)');
  map.bind(jump, 'Space');
  map.bind(look, 'PadRStick');
  assert.deepEqual(map.save(), { v: 1, actions: {} });
  map.setBinding(move, 0, 'ArrowUp', { part: 0 });
  map.setBinding(jump, 1, 'PadA');
  map.setBinding(look, 0, 'PadRStick', { binding: { invertY: true, scale: 1.5 } });
  const saved = JSON.parse(JSON.stringify(map.save()));
  assert.deepEqual(saved, {
    v: 1,
    actions: { move: ['2d(ArrowUp,KeyS,KeyA,KeyD)'], jump: ['Space', 'PadA'], look: [{ s: 'PadRStick', scale: 1.5, invertY: true }] },
  });
  assert.ok(JSON.stringify(saved).length < 200);
  map.resetBindings();
  const problems = map.load({ ...saved, actions: { ...saved.actions, gone: ['KeyX'], jump: ['Space', 'PadA', 'Bogus', 'Space'] } });
  assert.equal(map.bindingSpec(move, 0), '2d(ArrowUp,KeyS,KeyA,KeyD)');
  assert.equal(map.bindingCount(jump), 3);
  assert.deepEqual(map.bindingOptions(look, 0), { scale: 1.5, invertY: true });
  assert.equal(problems.length, 2);
  assert.ok(problems.some(p => /unknown action 'gone'/.test(p)));
  assert.ok(problems.some(p => /Bogus/.test(p)));
  assert.deepEqual(map.load({ v: 9 }), ['bindings: unsupported version 9']);
  assert.deepEqual(map.load(null), ['bindings: not an object']);
});

test('capture: next key (with modifier) is bound, Escape cancels, the captured press does not fire the action', () => {
  const { r, map, down, up } = setup();
  const jump = map.action('jump');
  const move = map.action('move', { kind: 'axis2' });
  map.bind(jump, 'Space');
  map.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)');
  r.frame();
  map.capture(jump, 0);
  down('KeyJ'); r.frame();
  assert.equal(map.captureState, 'done');
  assert.equal(map.bindingSpec(jump, 0), 'KeyJ');
  assert.equal(map.active(jump), false, 'the capturing press is swallowed');
  up('KeyJ'); r.frame();
  down('KeyJ'); r.frame();
  assert.equal(map.pressed(jump), true);
  up('KeyJ'); r.frame();
  map.capture(jump, 1);
  down('ShiftLeft', { shiftKey: true }); r.frame();
  assert.equal(map.captureState, 'listening');
  down('KeyK', { shiftKey: true }); r.frame();
  assert.equal(map.bindingSpec(jump, 1), 'Shift+KeyK');
  up('KeyK', { shiftKey: true }); up('ShiftLeft'); r.frame();
  map.capture(move, 0, { part: 2 });
  down('ArrowLeft'); r.frame();
  assert.equal(map.bindingSpec(move, 0), '2d(KeyW,KeyS,ArrowLeft,KeyD)');
  up('ArrowLeft'); r.frame();
  map.capture(jump, 0);
  down('Escape'); r.frame();
  assert.equal(map.captureState, 'cancelled');
  assert.equal(map.bindingSpec(jump, 0), 'KeyJ');
});

test('bound keys have their browser default prevented; unbound and Meta chords do not', () => {
  const { r, map, down } = setup();
  const jump = map.action('jump');
  map.bind(jump, 'Space');
  r.frame();
  assert.equal(down('Space').defaultPrevented, true);
  assert.equal(down('KeyZ').defaultPrevented, false);
  assert.equal(down('Space', { metaKey: true }).defaultPrevented, false);
});

test('fixed step: edges reach exactly one tick, carry over when a frame runs none; held is the same in every tick', () => {
  const { r, map, down, up } = setup({ fixedStep: true });
  const jump = map.action('jump');
  map.bind(jump, 'Space');
  const k = r.input.keyboard;
  r.frame();
  down('Space'); up('Space');
  r.frame();                       // a frame with zero ticks
  r.frame();                       // the next frame runs three ticks
  const seen: boolean[] = [], devSeen: boolean[] = [];
  for (let t = 0; t < 3; t++) { r.input.beginTick(); seen.push(map.pressed(jump)); devSeen.push(k.pressed(Key.Space)); }
  assert.deepEqual(seen, [true, false, false]);
  assert.deepEqual(devSeen, [true, false, false], 'device edges latch the same way');
  down('KeyW');
  r.frame();
  const held: boolean[] = [], pressed: boolean[] = [];
  for (let t = 0; t < 2; t++) { r.input.beginTick(); held.push(k.held(Key.KeyW)); pressed.push(r.input.keyboard.pressed(Key.KeyW)); }
  assert.deepEqual(held, [true, true]);
  assert.deepEqual(pressed, [true, false]);
});
