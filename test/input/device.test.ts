// Device layer against the fake DOM: frame semantics, focus, pointers, wheel,
// gamepads, UI coexistence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { axialDeadZone, radialDeadZone } from '../../src/input/index.ts';
import { CONTROL_PRESSED, CONTROL_RELEASED, CTRL_POINTER, CTRL_TOUCH_BASE, CTRL_WHEEL_DOWN, CTRL_WHEEL_UP, CTRL_WHEEL_Y, Key, MOUSE_LEFT, MOUSE_RIGHT, PAD_A, PAD_LT, PAD_LX, PAD_LY, POINTER_TOUCH, keyIndex, padAxisControl, padButtonControl } from '../../src/input/raw.ts';
import { createInput } from '../../src/input/index.ts';
import { holdTouchAction } from '../../src/scene/touch-action.ts';
import { FakeControl, FakeDocument, FakeElement, FakeGamepad, FakeWindow, rig } from './fake-dom.ts';

const near = (a: number, b: number, eps = 1e-6, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

test('keyboard: pressed and released are true for exactly one frame; held persists', () => {
  const r = rig();
  const { keyboard } = r.input;
  r.frame();
  r.key('keydown', 'KeyW');
  assert.equal(keyboard.pressed('KeyW'), false, 'nothing changes between frames');
  r.frame();
  assert.equal(keyboard.pressed('KeyW'), true);
  assert.equal(keyboard.held('KeyW'), true);
  assert.equal(r.input.controls[Key.KeyW], 1);
  r.frame();
  assert.equal(keyboard.pressed('KeyW'), false, 'pressed lasts one frame');
  assert.equal(keyboard.held('KeyW'), true, 'held across frames');
  r.key('keydown', 'KeyW', { repeat: true });
  r.frame();
  assert.equal(keyboard.pressed('KeyW'), false, 'auto-repeat is not a press');
  assert.equal(keyboard.repeated('KeyW'), true);
  r.key('keyup', 'KeyW');
  r.frame();
  assert.equal(keyboard.released('KeyW'), true);
  assert.equal(keyboard.held('KeyW'), false);
  r.frame();
  assert.equal(keyboard.released('KeyW'), false, 'released lasts one frame');
});

test('keyboard: press and release inside one frame are both seen', () => {
  const r = rig();
  r.frame();
  r.key('keydown', 'Space');
  r.key('keyup', 'Space');
  r.frame();
  const k = r.input.keyboard;
  assert.equal(k.pressed('Space'), true);
  assert.equal(k.released('Space'), true);
  assert.equal(k.held('Space'), false);
  assert.equal(r.input.controls[Key.Space], 1, 'the control is active for that frame');
  r.frame();
  assert.equal(k.pressed('Space'), false);
  assert.equal(r.input.controls[Key.Space], 0);
  // Two taps in one frame still count as one frame of input with both edges.
  r.key('keydown', 'Space'); r.key('keyup', 'Space'); r.key('keydown', 'Space'); r.key('keyup', 'Space');
  r.frame();
  assert.equal(k.state.pressCount[Key.Space], 2);
  assert.equal(k.pressed('Space'), true);
});

test('keyboard: virtual modifiers, missed key-ups repaired from event flags, Meta key-up workaround', () => {
  const r = rig();
  const k = r.input.keyboard;
  r.key('keydown', 'ShiftLeft', { shiftKey: true });
  r.frame();
  assert.equal(k.held('Shift'), true);
  assert.equal(k.held('ShiftLeft'), true);
  // The key-up for Shift never arrived; the next event says Shift is up.
  r.key('keydown', 'KeyA', { shiftKey: false });
  r.frame();
  assert.equal(k.held('Shift'), false);
  assert.equal(k.released('ShiftLeft'), true);
  assert.equal(k.held('KeyA'), true);
  r.key('keyup', 'KeyA');
  // Meta + K: the K key-up is never delivered on some platforms.
  r.key('keydown', 'MetaLeft', { metaKey: true });
  r.key('keydown', 'KeyK', { metaKey: true });
  r.frame();
  assert.equal(k.held('KeyK'), true);
  r.key('keyup', 'MetaLeft', { metaKey: false });
  r.frame();
  assert.equal(k.held('KeyK'), false, 'released together with Meta');
  assert.equal(k.held('Meta'), false);
});

test('focus: blur and hidden pages release everything that is held, with edges', () => {
  const r = rig();
  const k = r.input.keyboard;
  r.frame();
  assert.equal(r.input.focused, true);
  r.key('keydown', 'KeyW');
  r.key('keydown', 'KeyD');
  r.ptr('pointerdown', 1, 10, 10);
  r.el.dispatch('pointerdown', { pointerId: 7, pointerType: 'touch', clientX: 50, clientY: 50, buttons: 1, button: 0, timeStamp: r.t, target: r.el });
  r.frame();
  assert.equal(k.held('KeyW') && k.held('KeyD'), true);
  assert.equal(r.input.mouse.held('left'), true);
  r.win.dispatch('blur', { target: r.win, timeStamp: r.t });
  r.frame();
  assert.equal(r.input.focused, false);
  assert.equal(k.held('KeyW'), false);
  assert.equal(k.released('KeyW'), true);
  assert.equal(k.released('KeyD'), true);
  assert.equal(r.input.mouse.held('left'), false);
  assert.equal(r.input.mouse.released('left'), true);
  const p = r.input.pointers;
  let touch = -1;
  for (let s = 0; s < p.capacity; s++) if (p.used[s] && p.id[s] === 7) touch = s;
  assert.ok(touch >= 0 && p.cancelled[touch] === 1 && p.ended[touch] === 1, 'touch cancelled');
  // Keys that arrive after focus returns work again; a key-down flagged repeat for a released key is a press.
  r.win.dispatch('focus', { target: r.win, timeStamp: r.t });
  r.key('keydown', 'KeyW', { repeat: true });
  r.frame();
  assert.equal(r.input.focused, true);
  assert.equal(k.pressed('KeyW'), true);
  r.doc.visibilityState = 'hidden';
  r.doc.dispatch('visibilitychange', { timeStamp: r.t });
  r.frame();
  assert.equal(r.input.visible, false);
  assert.equal(k.released('KeyW'), true);
  // Element-level blur events reaching the window listener are ignored.
  r.doc.visibilityState = 'visible';
  r.doc.dispatch('visibilitychange', { timeStamp: r.t });
  r.key('keydown', 'KeyS');
  r.win.dispatch('blur', { target: r.el, timeStamp: r.t });
  r.frame();
  assert.equal(k.held('KeyS'), true);
});

test('focus: an unfocused frame at load reports focused = false until focus arrives', () => {
  const r = rig({}, ({ doc }) => { doc.focused = false; });
  r.frame();
  assert.equal(r.input.focused, false);
  r.win.dispatch('focus', { target: r.win, timeStamp: r.t });
  r.frame();
  assert.equal(r.input.focused, true);
});

test('pointer: multi-touch tracked by id, coordinates relative to the element, NDC, cancel', () => {
  const r = rig();
  r.el.rect = { left: 100, top: 50, width: 400, height: 200 };
  r.input.refreshRect();
  r.frame();
  assert.equal(r.input.width, 400);
  const touch = (type: string, id: number, x: number, y: number, extra: Record<string, unknown> = {}) =>
    r.el.dispatch(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 11, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1, pressure: 0.5, width: 20, height: 22, timeStamp: r.t, target: r.el, ...extra });
  touch('pointerdown', 11, 200, 150);
  touch('pointerdown', 12, 500, 250);
  r.frame();
  const p = r.input.pointers;
  const slot = (id: number) => { for (let s = 0; s < p.capacity; s++) if (p.used[s] && !p.ended[s] && p.id[s] === id) return s; return -1; };
  const a = slot(11), b = slot(12);
  assert.ok(a >= 0 && b >= 0 && a !== b);
  assert.equal(p.type[a], POINTER_TOUCH);
  near(p.x[a], 100); near(p.y[a], 100);
  near(p.ndcX[a], -0.5); near(p.ndcY[a], 0);
  near(p.ndcX[b], 1); near(p.ndcY[b], -1);
  assert.equal(p.began[a], 1);
  assert.equal(p.width[a], 20);
  assert.equal(r.input.stats.touches, 2);
  assert.equal(r.el.captured.has(11), true, 'pointer captured');
  touch('pointermove', 11, 210, 160);
  touch('pointermove', 12, 480, 240);
  r.frame();
  near(p.dx[a], 10); near(p.dy[a], 10);
  near(p.dx[b], -20);
  assert.equal(p.began[a], 0);
  // A touch move reporting buttons 0 (some browsers) does not end the contact.
  touch('pointermove', 11, 212, 160, { buttons: 0 });
  r.frame();
  assert.equal(p.contact[a], 1);
  touch('pointercancel', 12, 480, 240);
  touch('pointerup', 11, 210, 160);
  r.frame();
  assert.equal(p.cancelled[b], 1);
  assert.equal(p.lifted[a], 1);
  assert.equal(p.ended[a], 1);
  r.frame();
  assert.equal(slot(11), -1);
  assert.equal(p.used[a] | p.used[b], 0, 'slots freed the frame after');
  // A new touch reusing an old id gets a fresh slot.
  touch('pointerdown', 12, 300, 100);
  r.frame();
  assert.equal(p.began[slot(12)], 1);
});

test('pointer: coalesced samples are kept in order; mouse buttons from the buttons mask', () => {
  const r = rig();
  r.frame();
  r.ptr('pointermove', 1, 10, 10);
  const samples = [{ clientX: 11, clientY: 10, timeStamp: 1 }, { clientX: 12, clientY: 11, timeStamp: 2 }, { clientX: 13, clientY: 12, timeStamp: 3 }];
  r.ptr('pointermove', 1, 13, 12, { getCoalescedEvents: () => samples });
  r.frame();
  const s = r.input.pointers.samples;
  assert.equal(r.input.stats.coalesced, 2);
  assert.equal(s.count, 4, 'first move + two intermediate + final');
  assert.deepEqual([...s.x.subarray(0, 4)], [10, 11, 12, 13]);
  // Right button arrives as a chorded change on pointermove (buttons bit 1 = right).
  r.ptr('pointerdown', 1, 13, 12, { buttons: 1 });
  r.ptr('pointermove', 1, 13, 12, { buttons: 3 });
  r.frame();
  const m = r.input.mouse;
  assert.equal(m.held('left'), true);
  assert.equal(m.held('right'), true);
  assert.equal(m.pressed('right'), true);
  assert.equal(r.input.controls[CTRL_POINTER], 1);
  r.ptr('pointermove', 1, 13, 12, { buttons: 1 });
  r.ptr('pointerup', 1, 13, 12);
  r.frame();
  assert.equal(m.released('right'), true);
  assert.equal(m.released('left'), true);
  assert.equal(m.held('left'), false);
  assert.equal(m.present, true, 'the mouse slot survives release');
  // Context menu: prevented by default.
  const e = r.el.dispatch('contextmenu', { timeStamp: r.t, target: r.el });
  assert.equal(e.defaultPrevented, true);
});

test('wheel: pixel, line and page modes normalise to notches; ctrl+wheel is zoom', () => {
  const r = rig();
  r.el.rect.height = 600;
  r.frame();
  const w = (deltaY: number, deltaMode: number, extra: Record<string, unknown> = {}) =>
    r.el.dispatch('wheel', { deltaX: 0, deltaY, deltaZ: 0, deltaMode, timeStamp: r.t, target: r.el, cancelable: true, ...extra });
  const e = w(100, 0);
  assert.equal(e.defaultPrevented, true, 'page does not scroll');
  r.frame();
  near(r.input.mouse.stepsY, 1);
  near(r.input.controls[CTRL_WHEEL_Y], -1, 1e-6, 'controls: +y is up');
  near(r.input.controls[CTRL_WHEEL_DOWN], 1);
  assert.equal(r.input.controls[CTRL_WHEEL_UP], 0);
  w(-3, 1);
  r.frame();
  near(r.input.mouse.stepsY, -1, 1e-6, 'three lines = one notch');
  near(r.input.controls[CTRL_WHEEL_UP], 1);
  w(1, 2);
  r.frame();
  near(r.input.mouse.scrollY, 600, 1e-6, 'one page = element height');
  w(-50, 0, { ctrlKey: true });
  r.frame();
  near(r.input.mouse.zoom, 0.5);
  near(r.input.mouse.stepsY, 0, 1e-9, 'pinch does not scroll');
  r.frame();
  near(r.input.mouse.stepsY, 0);
});

test('dead zones: radial for sticks, axial for axes, rescaled', () => {
  const out = new Float32Array(2);
  radialDeadZone(out, 0, 0.1, 0.1, 0.2, 1);
  assert.deepEqual([...out], [0, 0]);
  radialDeadZone(out, 0, 0.6, 0, 0.2, 1);
  near(out[0], 0.5); near(out[1], 0);
  // Direction is kept; a diagonal just outside the inner radius stays diagonal.
  radialDeadZone(out, 0, 0.3, 0.4, 0.2, 1);
  near(out[0] / out[1], 0.75);
  near(Math.hypot(out[0], out[1]), (0.5 - 0.2) / 0.8, 1e-6);
  radialDeadZone(out, 0, 1, 1, 0.2, 0.9);
  near(Math.hypot(out[0], out[1]), 1, 1e-6, 'clamped at the outer radius');
  near(axialDeadZone(0.1, 0.15), 0);
  near(axialDeadZone(-0.575, 0.15), -0.5);
  near(axialDeadZone(1, 0.15), 1);
});

test('gamepad: polling after connect, standard mapping, stick y up, trigger threshold, edges, disconnect', () => {
  const r = rig();
  r.frame();
  assert.equal(r.nav.calls, 1, 'one probe at attach, none while no pad is known');
  r.frame();
  assert.equal(r.nav.calls, 1);
  for (let i = 0; i < 60; i++) r.frame();
  assert.equal(r.nav.calls, 2, 'a slow probe while no pad is known, in case gamepadconnected never fires');
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', { gamepad: gp });
  gp.axes = [0.05, -0.6, 0, 0];
  gp.press(PAD_A);
  r.frame();
  const pads = r.input.pads;
  assert.equal(pads.connectedNow(0), true);
  assert.equal(pads.count, 1);
  // Radial: the stick is outside the dead zone, so both components scale by the same factor.
  const m = Math.hypot(0.05, 0.6), k = (m - 0.15) / 0.8 / m;
  near(pads.axis('LX', 0), 0.05 * k, 1e-6);
  near(pads.stickY('left', 0), 0.6 * k, 1e-5, 'stick up reads +y');
  near(r.input.controls[padAxisControl(0, PAD_LY)], pads.stickY('left', 0), 1e-6);
  near(r.input.controls[padAxisControl(-1, PAD_LY)], pads.stickY('left', 0), 1e-6, 'any-pad control');
  assert.equal(pads.pressed('A', 0), true);
  assert.equal(pads.pressed('A'), true);
  assert.equal(r.input.controlEdges[padButtonControl(0, PAD_A)] & CONTROL_PRESSED, CONTROL_PRESSED);
  gp.press(PAD_LT, 0.3);
  r.frame();
  assert.equal(pads.pressed('A', 0), false);
  assert.equal(pads.held('A', 0), true);
  assert.equal(pads.held('LT', 0), false, 'below the threshold');
  near(pads.button('LT', 0), (0.3 - 0.04) / 0.96, 1e-5);
  gp.press(PAD_LT, 0.6);
  r.frame();
  assert.equal(pads.pressed('LT', 0), true);
  gp.press(PAD_LT, 0.49); // 0.469 after the trigger dead zone, above 0.5 − 0.05
  r.frame();
  assert.equal(pads.held('LT', 0), true, 'hysteresis keeps it held just below');
  assert.equal(pads.rumble(1, 0.5, 200, 0), true);
  assert.equal(gp.effects[0].type, 'dual-rumble');
  assert.equal(gp.effects[0].params.weakMagnitude, 0.5);
  r.nav.pads[0] = null;
  r.frame();
  assert.equal(pads.disconnectedNow(0), true);
  assert.equal(pads.released('A', 0), true);
  assert.equal(pads.count, 0);
});

test('gamepad: pressed and released only read a real pad block or the any-pad block', () => {
  const r = rig();
  const input = r.input as any;
  const pads = r.input.pads;
  r.input.beginFrame();
  input.controlEdges[CTRL_TOUCH_BASE] |= CONTROL_PRESSED | CONTROL_RELEASED;
  assert.equal(pads.pressed('A', 5), false, 'pad 5 is not the touch block');
  assert.equal(pads.released('A', 5), false);
  input.controlEdges[CTRL_TOUCH_BASE] = 0;
  input.controlEdges[padButtonControl(-1, 0)] |= CONTROL_PRESSED | CONTROL_RELEASED;
  assert.equal(pads.pressed('A', 4), false, 'pad 4 is not the any-pad block');
  assert.equal(pads.released('A', 4), false);
  assert.equal(pads.pressed('A'), true);
  assert.equal(pads.released('A'), true);
  input.controlEdges[padButtonControl(-1, 0)] = 0;
  input.controlEdges[padButtonControl(0, 0)] |= CONTROL_PRESSED;
  for (const i of [NaN, 1.5, 8, 100]) {
    assert.equal(pads.pressed('A', i), false, `pressed('A', ${i})`);
    assert.equal(pads.released('A', i), false, `released('A', ${i})`);
  }
  input.controlEdges[padButtonControl(0, 0)] = 0;
  input.controlEdges[padButtonControl(2, 3)] |= CONTROL_PRESSED;
  input.controlEdges[padButtonControl(3, 1)] |= CONTROL_RELEASED;
  assert.equal(pads.pressed('Y', 2), true, 'a real pad keeps its own edge');
  assert.equal(pads.released('B', 3), true);
  assert.equal(pads.pressed('X', 2), false);
});

test('gamepad: named sticks read the pad\'s own axes; unknown names throw', () => {
  const r = rig();
  const a = new FakeGamepad(0), b = new FakeGamepad(1);
  a.axes = [0, 0, 0, 0, 0.9, -0.8, 0.7, -0.6];
  b.axes = [0.9, -0.9, 0.9, -0.9];
  r.nav.pads[0] = a; r.nav.pads[1] = b;
  r.win.dispatch('gamepadconnected', { gamepad: a });
  r.win.dispatch('gamepadconnected', { gamepad: b });
  r.frame();
  const pads = r.input.pads;
  assert.notEqual(pads.stickX('left', 1), 0);
  assert.notEqual(pads.stickY('right', 1), 0);
  // Axes past the four named ones (sticks 2 and 3 of a non-standard pad) are read raw, from pads.state.axes.
  assert.throws(() => pads.stickX('third' as never, 0), /unknown stick 'third'/);
  assert.throws(() => pads.axis('LZ' as never, 0), /unknown pad axis 'LZ'/);
  assert.notEqual(pads.state.axes[6], 0, 'the extra axes are still sampled');
});

test('gamepad: without a pad number, held, pressed, axis, stickX and rumble answer for the second pad in use', () => {
  const r = rig();
  const a = new FakeGamepad(0), b = new FakeGamepad(1);
  r.nav.pads[0] = a; r.nav.pads[1] = b;
  r.win.dispatch('gamepadconnected', { gamepad: a });
  r.win.dispatch('gamepadconnected', { gamepad: b });
  r.frame();
  b.axes = [0.9, -0.5, 0, 0];
  b.press(PAD_A);
  r.frame();
  const pads = r.input.pads;
  assert.equal(pads.held('A'), true);
  assert.equal(pads.pressed('A'), true);
  assert.equal(pads.held('A', 0), false);
  assert.equal(pads.held('A', 1), true);
  assert.ok(pads.axis('LX') > 0.8, `axis('LX') ${pads.axis('LX')}`);
  near(pads.axis('LX'), pads.axis('LX', 1), 0);
  near(pads.axis('LY'), pads.axis('LY', 1), 0, 'the Gamepad API sign, as for one pad');
  assert.ok(pads.axis('LY') < 0);
  near(pads.stickX('left'), pads.stickX('left', 1), 0);
  assert.ok(pads.stickX('left') > 0.8);
  assert.equal(pads.axis('LX', 0), 0);
  assert.equal(pads.held('A', 7), false, 'a pad number past the last reads false');
  assert.equal(pads.axis('LX', 7), 0);
  assert.equal(pads.rumble(1, 0.5, 100), true, 'every connected pad');
  assert.equal(a.effects.length, 1);
  assert.equal(b.effects.length, 1);
  r.input.claim('gamepad');
  r.frame();
  assert.equal(pads.held('A'), false, 'claimed');
  assert.equal(pads.axis('LX'), 0, 'claimed');
  assert.equal(pads.axis('LX', 1), 0);
  assert.equal(pads.button('A', 1), 0);
  assert.equal(pads.stickX('left'), 0);
  assert.equal(pads.stickY('left', 1), 0);
  r.input.release('gamepad');
  r.frame();
  assert.ok(pads.stickX('left', 1) > 0.8);
  assert.ok(pads.button('A', 1) > 0);
});

test('UI coexistence: text fields own the keyboard; claims block devices; UI presses never reach gameplay', () => {
  const r = rig();
  const k = r.input.keyboard;
  const field = new FakeControl();
  r.frame();
  // Holding W, the player clicks into a text field.
  r.key('keydown', 'KeyW');
  r.frame();
  assert.equal(k.held('KeyW'), true);
  r.doc.dispatch('focusin', { target: field, timeStamp: r.t });
  r.doc.activeElement = field;
  r.frame();
  assert.equal(r.input.textFocused, true);
  assert.equal(k.held('KeyW'), false, 'blocked while the field has focus');
  assert.equal(r.input.controls[Key.KeyW], 0);
  const e = r.key('keydown', 'KeyA', { target: field });
  r.frame();
  assert.equal(e.defaultPrevented, false, 'typing is never prevented');
  assert.equal(k.pressed('KeyA'), false);
  assert.equal(k.rawHeld('KeyA'), true);
  assert.equal(k.state.textCount, 0, 'UI-owned presses add no game text');
  // Focus leaves the field while A is still held: A stays UI-owned until released.
  r.doc.dispatch('focusout', { target: field, relatedTarget: r.el, timeStamp: r.t });
  r.doc.activeElement = r.el;
  r.frame();
  assert.equal(r.input.textFocused, false);
  assert.equal(k.held('KeyA'), false);
  assert.equal(k.held('KeyW'), true, 'W was pressed by the game and is visible again');
  r.key('keyup', 'KeyA', { target: r.el });
  r.key('keydown', 'KeyA', { target: r.el });
  r.frame();
  assert.equal(k.pressed('KeyA'), true);
  assert.equal(k.state.text[0], 'a'.charCodeAt(0));
  // Claims.
  r.input.claim('keyboard'); r.input.claim('pointer');
  r.input.claim('keyboard');
  r.ptr('pointerdown', 1, 5, 5);
  r.frame();
  assert.equal(r.input.keyboardBlocked && r.input.pointerBlocked, true);
  assert.equal(k.held('KeyW'), false);
  assert.equal(r.input.mouse.held('left'), false);
  r.input.release('keyboard');
  r.frame();
  assert.equal(r.input.keyboardBlocked, true, 'reference counted');
  r.input.release('keyboard'); r.input.release('pointer');
  r.frame();
  assert.equal(k.held('KeyW'), true);
  // A pointer down on a UI child of the element is not game input.
  const button = new FakeControl();
  r.el.dispatch('pointerdown', { pointerId: 3, pointerType: 'touch', clientX: 1, clientY: 1, buttons: 1, button: 0, timeStamp: r.t, target: button });
  r.frame();
  assert.equal(r.input.stats.touches, 0);
});

test('keyIndex resolves codes; unknown codes are registered once', () => {
  assert.equal(keyIndex('KeyW'), Key.KeyW);
  assert.equal(keyIndex('NoSuchKey'), -1);
  const r = rig();
  r.key('keydown', 'SomeFutureKey');
  r.frame();
  const k = keyIndex('SomeFutureKey');
  assert.ok(k > 0);
  assert.equal(r.input.keyboard.held('SomeFutureKey' as never), true);
  assert.throws(() => r.input.keyboard.held('NeverSeenKey' as never), /unknown key 'NeverSeenKey'/);
});

test('touch-action stays none under a live input when a control on the canvas is removed, and comes back after both', () => {
  const element = new FakeElement();
  const style = element.style as unknown as { touchAction: string };
  style.touchAction = 'auto';
  const control = holdTouchAction(element as unknown as HTMLElement);
  const input = createInput({ element, window: new FakeWindow(), document: new FakeDocument(), navigator: null, resizeObserver: null });
  control();
  assert.equal(style.touchAction, 'none');
  input.detach();
  input.detach();
  assert.equal(style.touchAction, 'auto');
});
