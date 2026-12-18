// Action map: bindings, composites, modifiers, interactions, contexts,
// consumption, rebinding, conflicts, serialisation, fixed-step latching.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActionMap, type Action } from '../../src/input/index.ts';
import { CLASS_KEYBOARD, Key, PAD_A, PAD_RT, parseBinding } from '../../src/input/raw.ts';
import { FakeGamepad, rig } from './fake-dom.ts';

const bindingSpec = (a: Action, slot: number): string => { const b = a.bindings[slot]; return b === undefined ? '' : typeof b === 'string' ? b : b.s; };
const near = (a: number, b: number, eps = 1e-6, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

function setup(options = {}) {
  const r = rig(options);
  const map = createActionMap(r.input);
  return { r, map, down: (code: string, extra = {}) => r.key('keydown', code, extra), up: (code: string, extra = {}) => r.key('keyup', code, extra) };
}

test('declared bindings are defaults and an invalid declaration can be retried', () => {
  const { r, map, down } = setup({ now: () => 2048 });
  assert.throws(() => map.action('jump', { bindings: ['Space', 'KeyNope'] }), /unknown control/);
  assert.throws(() => map.get('jump'), /no action 'jump'/);
  const jump = map.action('jump', { bindings: ['Space', { s: 'PadRT', pressPoint: 0.8 }] });
  assert.deepEqual(map.save(), { v: 1, actions: {} });
  assert.equal((jump.bindings[1] as { pressPoint?: number }).pressPoint, 0.8);
  down('Space');
  r.input.beginFrame();
  assert.equal(r.input.time, 2048);
  assert.equal(jump.pressed, true);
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
  jump.bind('Space');
  jump.bind('PadA');
  r.frame();
  down('Space');
  r.frame();
  assert.equal(jump.pressed, true);
  assert.equal(jump.held, true);
  r.frame();
  assert.equal(jump.pressed, false);
  assert.equal(jump.held, true);
  up('Space');
  r.frame();
  assert.equal(jump.released, true);
  assert.equal(jump.held, false);
  down('Space'); up('Space');
  r.frame();
  assert.equal(jump.pressed, true, 'a press inside one frame is not lost');
  assert.equal(jump.held, true);
  r.frame();
  assert.equal(jump.released, true);
  assert.equal(r.input.keyPrevent[Key.Space], 1, 'bound keys have their default prevented');
});

test('composite WASD → 2D axis, normalised diagonals, largest source wins over a stick', () => {
  const { r, map, down, up } = setup();
  const move = map.action('move', { kind: 'axis2' });
  move.bind('2d(KeyW,KeyS,KeyA,KeyD)');
  move.bind('PadLStick');
  assert.throws(() => move.bind('Space'), /2D/);
  r.frame();
  down('KeyW');
  r.frame();
  near(move.x, 0); near(move.y, 1);
  down('KeyD');
  r.frame();
  near(move.x, Math.SQRT1_2); near(move.y, Math.SQRT1_2);
  down('KeyS');
  r.frame();
  near(move.x, 1); near(move.y, 0, 1e-6, 'W and S cancel');
  up('KeyW'); up('KeyS'); up('KeyD');
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  gp.axes = [0, -1, 0, 0];
  r.frame();
  near(move.y, 1, 1e-6, 'stick up is +y');
  down('KeyA');
  gp.axes = [0, -0.5, 0, 0];
  r.frame();
  near(move.x, -1, 1e-6, 'the key (length 1) beats the half-deflected stick');
  near(move.y, 0);
});

test('per-binding scale, invert and dead zone; 1d composite; trigger as button with press point', () => {
  const { r, map, down } = setup();
  const zoom = map.action('zoom', { kind: 'axis' });
  zoom.bind('1d(Minus,Equal)', { scale: 2 });
  const look = map.action('look', { kind: 'axis2' });
  look.bind('PadRStick', { invertY: true, deadZone: 0.5 });
  const fire = map.action('fire');
  fire.bind('PadRT', { pressPoint: 0.8 });
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  r.frame();
  down('Equal');
  gp.axes = [0, 0, 0, -1];
  gp.press(PAD_RT, 0.7);
  r.frame();
  near(zoom.value, 2);
  near(look.y, -1, 1e-6, 'inverted');
  assert.equal(fire.held, false, 'below the press point');
  gp.axes = [0, 0, 0.6, 0];
  gp.press(PAD_RT, 1);
  r.frame();
  const rx = (0.6 - 0.15) / 0.8;
  near(look.x, (rx - 0.5) / 0.5, 1e-5, 'binding dead zone after the pad dead zone');
  assert.equal(fire.pressed, true);
  near(fire.value, 1);
});

test('modifiers: Control+KeyS fires instead of KeyS, plain KeyS still works with other modifiers; order matters', () => {
  const { r, map, down, up } = setup();
  const save = map.action('save');
  const back = map.action('back');
  const sprint = map.action('sprint');
  save.bind('Control+KeyS');
  back.bind('KeyS');
  sprint.bind('Shift');
  r.frame();
  down('ControlLeft', { ctrlKey: true });
  down('KeyS', { ctrlKey: true });
  r.frame();
  assert.equal(save.pressed, true);
  assert.equal(back.held, false, 'the chord consumed the key');
  up('KeyS', { ctrlKey: true }); up('ControlLeft');
  r.frame();
  // Shift held while pressing S: no Shift+S binding, so S moves back and Shift sprints.
  down('ShiftLeft', { shiftKey: true });
  down('KeyS', { shiftKey: true });
  r.frame();
  assert.equal(back.held, true);
  assert.equal(sprint.held, true);
  up('KeyS', { shiftKey: true }); up('ShiftLeft');
  r.frame();
  // S first, then Control: S keeps moving back and the chord does not fire.
  down('KeyS');
  r.frame();
  down('ControlLeft', { ctrlKey: true });
  r.frame();
  assert.equal(back.held, true);
  assert.equal(save.held, false);
});

test('interactions: tap, double tap, hold and long press with timing', () => {
  const { r, map, down, up } = setup();
  const use = map.action('use', { interaction: 'tap' });
  const dash = map.action('dash', { interaction: 'doubleTap' });
  const reload = map.action('reload', { interaction: 'hold', holdTime: 0.5 });
  const ping = map.action('ping', { interaction: 'longPress', holdTime: 0.5 });
  use.bind('KeyE'); dash.bind('KeyQ'); reload.bind('KeyR'); ping.bind('KeyP');
  r.frame();
  // Tap: short press fires on release, for one frame.
  down('KeyE'); r.frame(); assert.equal(use.held, false);
  r.frame(100); up('KeyE'); r.frame();
  assert.equal(use.pressed, true);
  assert.equal(use.tapped, true);
  r.frame(); assert.equal(use.held, false); assert.equal(use.released, true);
  // Too long for a tap.
  down('KeyE'); r.frame(); r.frame(400); up('KeyE'); r.frame();
  assert.equal(use.tapped, false);
  // Double tap: second press within 0.3 s of the first tap's release.
  down('KeyQ'); r.frame(); up('KeyQ'); r.frame(50);
  assert.equal(dash.tapped, true); assert.equal(dash.held, false);
  r.frame(150); down('KeyQ'); r.frame();
  assert.equal(dash.doubleTapped, true);
  assert.equal(dash.pressed, true);
  up('KeyQ'); r.frame(); r.frame(100); down('KeyQ'); r.frame();
  assert.equal(dash.doubleTapped, false, 'a third tap does not double again');
  up('KeyQ'); r.frame(500);
  down('KeyQ'); r.frame(); up('KeyQ'); r.frame(400); down('KeyQ'); r.frame();
  assert.equal(dash.doubleTapped, false, 'gap too long');
  up('KeyQ'); r.frame();
  // Hold: active from 0.5 s while held, released on key-up.
  down('KeyR'); r.frame();
  r.frame(300); assert.equal(reload.held, false);
  near(reload.heldTime, 0.3, 1e-9);
  r.frame(250); assert.equal(reload.pressed, true); assert.equal(reload.longPressed, true);
  r.frame(); assert.equal(reload.held, true);
  up('KeyR'); r.frame(); assert.equal(reload.released, true);
  // Long press: one frame at the threshold.
  down('KeyP'); r.frame(); r.frame(600);
  assert.equal(ping.pressed, true);
  r.frame(); assert.equal(ping.held, false);
  up('KeyP'); r.frame();
  assert.equal(ping.tapped, false, 'a long press is not also a tap');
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
  pause.bind('Escape'); jump.bind('Space'); move.bind('2d(KeyW,KeyS,KeyA,KeyD)');
  close.bind('Escape'); confirm.bind('Space'); send.bind('Enter'); jump.bind('Enter');
  r.frame();
  down('KeyW');
  down('Escape');
  r.frame();
  assert.equal(pause.pressed, true);
  menu.enabled = true;                          // the game opens its menu
  r.frame();                                 // Escape still held
  assert.equal(close.held, false, 'the press that opened the menu does not close it');
  near(move.y, 0, 1e-9, 'the exclusive menu blocks movement');
  assert.equal(pause.released, true);
  up('Escape'); r.frame();
  down('Space'); r.frame();
  assert.equal(confirm.pressed, true);
  assert.equal(jump.held, false);
  up('Space');
  down('Escape'); r.frame();
  assert.equal(close.pressed, true);
  menu.enabled = false;                   // closed by Escape; it is still held next frame
  r.frame();
  assert.equal(pause.held, false, 'the key that closed the menu does not reopen it');
  near(move.y, 1, 1e-9, 'held W moves again once the menu is gone');
  up('Escape'); r.frame();
  // Chat (not exclusive, higher priority): Enter goes to chat and is consumed for gameplay.
  chat.enabled = true;
  down('Enter'); r.frame();
  assert.equal(send.pressed, true);
  assert.equal(jump.held, false, 'consumed by the higher context');
  near(move.y, 1, 1e-9, 'unrelated keys pass through');
  up('Enter'); r.frame();
  chat.enabled = false;
  down('Enter'); r.frame();
  assert.equal(jump.pressed, true);
});

test('contexts: an action without a context goes to \'default\', even when a menu context was made first', () => {
  const { r, map, down } = setup();
  const menu = map.context('menu', { priority: 10, exclusive: true, enabled: false });
  const close = map.action('close', { context: menu, bindings: ['Escape'] });
  const jump = map.action('jump', { bindings: ['Space'] });
  assert.equal(jump.context.name, 'default');
  assert.equal(jump.context.priority, 0);
  assert.equal(jump.context.enabled, true);
  assert.ok(map.action('fire', { bindings: ['KeyF'] }).context === jump.context, 'one default context for every such action');
  menu.enabled = true;
  r.frame();
  down('Space'); r.frame();
  assert.equal(jump.held, false, 'the exclusive menu stops the action in the default context');
  assert.equal(close.held, false);
  menu.enabled = false;
});

test('contexts: raising a menu above gameplay keeps the opening key disarmed', () => {
  const { r, map, down, up } = setup();
  const pause = map.action('pause', { bindings: ['Escape'] });
  const menu = map.context('menu', { enabled: false, exclusive: true });
  const back = map.action('back', { context: menu, bindings: ['Escape'] });
  down('Escape'); r.frame();
  assert.equal(pause.pressed, true);
  menu.priority = 10;
  menu.enabled = true;
  r.frame();
  assert.equal(back.pressed, false);
  assert.equal(pause.held, false);
  up('Escape'); r.frame();
  down('Escape'); r.frame();
  assert.equal(back.pressed, true);
  assert.equal(pause.pressed, false);
});

test('contexts: a binding-less context can block a device class (text entry)', () => {
  const { r, map, down } = setup();
  const play = map.context('gameplay');
  const typing = map.context('typing', { priority: 1, block: ['keyboard'], enabled: false });
  const jump = map.action('jump', { context: play });
  jump.bind('Space'); jump.bind('PadA');
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  r.frame();
  typing.enabled = true;
  void typing;
  down('Space'); r.frame();
  assert.equal(jump.held, false);
  gp.press(PAD_A); r.frame();
  assert.equal(jump.pressed, true, 'only the keyboard is blocked');
});

test('UI claims and text fields reach actions through the device layer', () => {
  const { r, map, down } = setup();
  const jump = map.action('jump');
  jump.bind('Space');
  r.frame();
  r.input.claim('keyboard');
  down('Space'); r.frame();
  assert.equal(jump.held, false);
  r.input.release('keyboard');
  r.frame();
  assert.equal(jump.held, false, 'a press that began in the UI never reaches gameplay');
});

test('rebinding: conflicts reported, reject / swap / replace policies, composite parts, reset', () => {
  const { r, map } = setup();
  const play = map.context('gameplay');
  const menu = map.context('menu', { group: 1 });
  const move = map.action('move', { kind: 'axis2', context: play });
  const jump = map.action('jump', { context: play });
  const crouch = map.action('crouch', { context: play });
  const ok = map.action('ok', { context: menu });
  move.bind('2d(KeyW,KeyS,KeyA,KeyD)');
  jump.bind('Space');
  crouch.bind('KeyC');
  ok.bind('Space');
  assert.deepEqual(map.allConflicts(), [], 'different groups never conflict');
  let res = jump.setBinding(0, 'KeyW');
  assert.equal(res.ok, true);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].action.name, 'move');
  assert.equal(map.allConflicts().length, 1);
  res = crouch.setBinding(0, 'KeyW', { policy: 'reject' });
  assert.equal(res.ok, false);
  assert.equal(bindingSpec(crouch, 0), 'KeyC');
  jump.setBinding(0, 'Space');
  // Swap: crouch takes Space, jump gets crouch's old key.
  res = crouch.setBinding(0, 'Space', { policy: 'swap' });
  assert.equal(res.ok, true);
  assert.equal(bindingSpec(crouch, 0), 'Space');
  assert.equal(bindingSpec(jump, 0), 'KeyC');
  // Composite part rebinding with swap: up becomes KeyC (jump's key), jump gets KeyW.
  res = move.setBinding(0, 'KeyC', { part: 0, policy: 'swap' });
  assert.equal(bindingSpec(move, 0), '2d(KeyC,KeyS,KeyA,KeyD)');
  assert.equal(bindingSpec(jump, 0), 'KeyW');
  // Replace: the other composite loses that part.
  res = crouch.setBinding(0, 'KeyA', { policy: 'replace' });
  assert.equal(bindingSpec(move, 0), '2d(KeyC,KeyS,None,KeyD)');
  assert.equal(move.setBinding(0, 'Space', { part: 7 }).ok, false);
  assert.equal(jump.setBinding(0, 'NoSuchKey').ok, false);
  // The rebinding works at run time.
  r.frame();
  r.key('keydown', 'KeyW'); r.frame();
  assert.equal(jump.pressed, true);
  map.resetBindings();
  assert.equal(bindingSpec(move, 0), '2d(KeyW,KeyS,KeyA,KeyD)');
  assert.equal(bindingSpec(jump, 0), 'Space');
  // Tap and hold on the same key are complementary, not a conflict.
  const use = map.action('use', { interaction: 'tap', context: play });
  const reload = map.action('reload', { interaction: 'hold', context: play });
  use.bind('KeyR'); reload.bind('KeyR');
  assert.equal(use.conflicts().length, 0);
});

test('rebinding: replace edits by identity, so earlier removals never shift later slots', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const act = map.action('act');
  const specs = (a: Action): string[] => Array.from({ length: a.bindings.length }, (_, s) => bindingSpec(a, s));
  act.bind('KeyW'); act.bind('KeyA'); act.bind('KeyX');
  const res = move.setBinding(0, '2d(KeyW,KeyS,KeyA,KeyD)', { policy: 'replace' });
  assert.equal(res.ok, true);
  assert.deepEqual(specs(act), ['KeyX']);
  assert.deepEqual(specs(move), ['2d(KeyW,KeyS,KeyA,KeyD)']);
  assert.deepEqual(res.conflicts.map(c => [c.action.name, c.slot, c.control]), [['act', 0, 'KeyW'], ['act', 1, 'KeyA']]);
  assert.deepEqual(res.removed, res.conflicts, 'both plain bindings were deleted');
});

test('rebinding: replace can empty an action and leaves the target slot where it was', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const act = map.action('act');
  act.bind('KeyW'); act.bind('KeyA');
  move.setBinding(0, '2d(KeyW,KeyS,KeyA,KeyD)', { policy: 'replace' });
  assert.equal(act.bindings.length, 0);

  const act2 = map.action('act2');
  act2.bind('KeyW'); act2.bind('KeyX');
  const res = act2.setBinding(1, 'KeyW', { policy: 'replace' });
  assert.equal(res.ok, true);
  assert.equal(act2.bindings.length, 1, 'the removed slot below does not leave a stale write position');
  assert.equal(bindingSpec(act2, 0), 'KeyW');
  assert.equal(res.removed.length, 1);
  assert.equal(res.removed[0].spec, 'KeyW');
});

test('rebinding: removed lists deleted conflicts, not rewritten composite parts', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const act = map.action('act');
  move.bind('2d(KeyW,KeyS,KeyA,KeyD)');
  act.bind('KeyX');
  let res = act.setBinding(0, 'KeyA', { policy: 'replace' });
  assert.equal(res.conflicts.length, 1);
  assert.deepEqual(res.removed, [], 'the composite lost a part but was not deleted');
  assert.equal(bindingSpec(move, 0), '2d(KeyW,KeyS,None,KeyD)');
  assert.deepEqual(act.setBinding(0, 'KeyQ').removed, [], 'no conflicts, nothing removed');
  res = act.setBinding(0, 'KeyS', { policy: 'reject' });
  assert.equal(res.ok, false);
  assert.deepEqual(res.removed, [], 'a rejected rebind removes nothing');
  assert.deepEqual(act.setBinding(0, 'NoSuchKey').removed, [], 'nor does a failed parse');
});

test('rebinding: swap removes a conflicting binding that cannot take the old source', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const act = map.action('act');
  move.bind('2d(KeyI,KeyK,KeyJ,KeyL)');
  act.bind('KeyW');
  const res = move.setBinding(0, '2d(KeyW,KeyS,KeyA,KeyD)', { policy: 'swap' });
  assert.equal(res.ok, true);
  assert.equal(bindingSpec(move, 0), '2d(KeyW,KeyS,KeyA,KeyD)');
  assert.equal(act.bindings.length, 0, 'a 2D source does not fit a 1D binding, so it is deleted');
  assert.deepEqual(res.removed, res.conflicts);
  assert.equal(res.removed.length, 1);
  assert.equal(res.removed[0].action.name, 'act');
});

test('serialisation: only overrides are saved, round-trips through JSON, bad entries are reported', () => {
  const { map } = setup();
  const move = map.action('move', { kind: 'axis2' });
  const jump = map.action('jump');
  const look = map.action('look', { kind: 'axis2' });
  move.bind('2d(KeyW,KeyS,KeyA,KeyD)');
  jump.bind('Space');
  look.bind('PadRStick');
  assert.deepEqual(map.save(), { v: 1, actions: {} });
  move.setBinding(0, 'ArrowUp', { part: 0 });
  jump.setBinding(1, 'PadA');
  look.setBinding(0, 'PadRStick', { binding: { invertY: true, scale: 1.5 } });
  const saved = JSON.parse(JSON.stringify(map.save()));
  assert.deepEqual(saved, {
    v: 1,
    actions: { move: ['2d(ArrowUp,KeyS,KeyA,KeyD)'], jump: ['Space', 'PadA'], look: [{ s: 'PadRStick', scale: 1.5, invertY: true }] },
  });
  assert.ok(JSON.stringify(saved).length < 200);
  map.resetBindings();
  const problems = map.load({ ...saved, actions: { ...saved.actions, gone: ['KeyX'], jump: ['Space', 'PadA', 'Bogus', 'Space'] } });
  assert.equal(bindingSpec(move, 0), '2d(ArrowUp,KeyS,KeyA,KeyD)');
  assert.equal(jump.bindings.length, 3);
  { const { s: _spec, ...options } = look.bindings[0] as { s: string }; assert.deepEqual(options, { scale: 1.5, invertY: true }); }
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
  jump.bind('Space');
  move.bind('2d(KeyW,KeyS,KeyA,KeyD)');
  r.frame();
  jump.capture(0);
  down('KeyJ'); r.frame();
  assert.equal(map.captureState, 'done');
  assert.equal(bindingSpec(jump, 0), 'KeyJ');
  assert.equal(jump.held, false, 'the capturing press is swallowed');
  up('KeyJ'); r.frame();
  down('KeyJ'); r.frame();
  assert.equal(jump.pressed, true);
  up('KeyJ'); r.frame();
  jump.capture(1);
  down('ShiftLeft', { shiftKey: true }); r.frame();
  assert.equal(map.captureState, 'listening');
  down('KeyK', { shiftKey: true }); r.frame();
  assert.equal(bindingSpec(jump, 1), 'Shift+KeyK');
  up('KeyK', { shiftKey: true }); up('ShiftLeft'); r.frame();
  move.capture(0, { part: 2 });
  down('ArrowLeft'); r.frame();
  assert.equal(bindingSpec(move, 0), '2d(KeyW,KeyS,ArrowLeft,KeyD)');
  up('ArrowLeft'); r.frame();
  jump.capture(0);
  down('Escape'); r.frame();
  assert.equal(map.captureState, 'cancelled');
  assert.equal(bindingSpec(jump, 0), 'KeyJ');
});

test('bound keys have their browser default prevented; unbound and Meta chords do not', () => {
  const { r, map, down } = setup();
  const jump = map.action('jump');
  jump.bind('Space');
  r.frame();
  assert.equal(down('Space').defaultPrevented, true);
  assert.equal(down('KeyZ').defaultPrevented, false);
  assert.equal(down('Space', { metaKey: true }).defaultPrevented, false);
});

test('fixed step: edges reach exactly one tick, carry over when a frame runs none; held is the same in every tick', () => {
  const { r, map, down, up } = setup({ fixedStep: true });
  const jump = map.action('jump');
  jump.bind('Space');
  const k = r.input.keyboard;
  r.frame();
  down('Space'); up('Space');
  r.frame();                       // a frame with zero ticks
  r.frame();                       // the next frame runs three ticks
  const seen: boolean[] = [], devSeen: boolean[] = [];
  for (let t = 0; t < 3; t++) { r.input.beginTick(); seen.push(jump.pressed); devSeen.push(k.pressed('Space')); }
  assert.deepEqual(seen, [true, false, false]);
  assert.deepEqual(devSeen, [true, false, false], 'device edges latch the same way');
  down('KeyW');
  r.frame();
  const held: boolean[] = [], pressed: boolean[] = [];
  for (let t = 0; t < 2; t++) { r.input.beginTick(); held.push(k.held('KeyW')); pressed.push(r.input.keyboard.pressed('KeyW')); }
  assert.deepEqual(held, [true, true]);
  assert.deepEqual(pressed, [true, false]);
});

test('indexed positive pad axes work standalone, with modifiers and in composites', () => {
  for (const spec of ['PadLY+@0', 'PadLB+PadLY+@0', 'PadAxis5+@1', 'PadLX+@0+PadA@0', '1d(PadLY-@1,PadLY+@1)']) {
    assert.equal(parseBinding(spec, null, null).spec, spec);
  }
  const pos = parseBinding('PadLY+@0', null, null).parts[0];
  assert.equal(pos.ctrl, parseBinding('PadLY-@0', null, null).parts[0].ctrl);
  assert.equal(pos.read, parseBinding('PadLY+', null, null).parts[0].read);
  for (const spec of ['PadLY+@', 'PadLY+@99', 'PadLY+@x', 'PadA+@1', 'Ctrl++KeyS']) {
    assert.throws(() => parseBinding(spec, null, null), spec);
  }
});
