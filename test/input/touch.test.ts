// Touch controls and gestures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActionMap, createGestures, createLook, createTouchControls } from '../../src/input/index.ts';
import { rig, type Rig } from './fake-dom.ts';

const near = (a: number, b: number, eps = 1e-5, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

function touch(r: Rig, type: string, id: number, x: number, y: number, extra: Record<string, unknown> = {}) {
  return r.el.dispatch(type, {
    pointerId: id, pointerType: 'touch', isPrimary: false, clientX: x, clientY: y,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1, button: 0, pressure: 0.5, timeStamp: r.t, target: r.el, ...extra,
  });
}

test('virtual stick and button: layout in the safe area, claiming, values (y up), actions bound to them', () => {
  const r = rig();
  const tc = createTouchControls(r.input, { safeArea: [20, 0, 40, 30] });
  const move = tc.stick('move', { x: 0.2, y: 0.75, radius: 50 });
  const jump = tc.button('jump', { x: 0.85, y: 0.8, radius: 30, label: 'A' });
  const map = createActionMap(r.input);
  const aMove = map.action('move', { kind: 'axis2' });
  const aJump = map.action('jump');
  aMove.bind('Touch:move');
  aMove.bind('2d(KeyW,KeyS,KeyA,KeyD)');
  aJump.bind('Touch:jump');
  r.frame();
  // 800 × 600 element: safe area x 30..800, y 20..560.
  near(tc.centerX[move], 30 + 0.2 * 770);
  near(tc.centerY[move], 20 + 0.75 * 540);
  const cx = tc.centerX[move], cy = tc.centerY[move];
  touch(r, 'pointerdown', 1, cx + 10, cy);
  r.frame();
  assert.equal(tc.held[move], 1);
  assert.equal(r.input.pointers.owner[0], 1, 'owned by the touch controls');
  touch(r, 'pointermove', 1, cx + 25, cy - 25);
  r.frame();
  const m = Math.hypot(25, 25) / 50, k = (m - 0.1) / 0.9 / m;
  near(tc.valueX[move], 0.5 * k);
  near(tc.valueY[move], 0.5 * k, 1e-5, 'finger up = +y');
  near(aMove.x, tc.valueX[move]);
  near(aMove.y, tc.valueY[move]);
  touch(r, 'pointermove', 1, cx + 500, cy);
  r.frame();
  near(tc.valueX[move], 1, 1e-5, 'clamped at the radius');
  near(tc.knobX[move], cx + 50);
  // Second finger on the button while the stick is held.
  touch(r, 'pointerdown', 2, tc.centerX[jump] + 5, tc.centerY[jump] - 5);
  r.frame();
  assert.equal(aJump.pressed, true);
  touch(r, 'pointerup', 2, tc.centerX[jump], tc.centerY[jump]);
  r.frame();
  assert.equal(aJump.released, true);
  touch(r, 'pointerup', 1, cx, cy);
  r.frame();
  assert.equal(tc.held[move], 0);
  near(aMove.x, 0);
  near(tc.knobX[move], cx, 1e-9, 'the knob is back at the centre'); near(tc.knobY[move], cy);
  near(tc.originX[move], cx); near(tc.originY[move], cy);
  // A touch outside every control is left alone.
  touch(r, 'pointerdown', 3, 400, 100);
  r.frame();
  assert.equal(tc.held[move] + tc.held[jump], 0);
  assert.equal(tc.visible, true, 'auto visibility after touch input');
  r.key('keydown', 'KeyW');
  r.frame();
  assert.equal(tc.visible, false, 'hidden after keyboard input');
});

test('floating stick re-centres in its zone; touch controls take priority over the look zone and gestures', () => {
  const r = rig();
  const tc = createTouchControls(r.input, { pointerTypes: ['touch', 'mouse'] });
  const s = tc.stick('move', { x: 0.25, y: 0.5, radius: 40, floating: true, zone: [0, 0, 0.5, 1] });
  const look = createLook(r.input, { touchZone: [0, 0, 1, 1] });
  const g = createGestures(r.input);
  r.frame();
  touch(r, 'pointerdown', 1, 100, 500);
  r.frame();
  near(tc.originX[s], 100); near(tc.originY[s], 500);
  touch(r, 'pointermove', 1, 140, 500);
  r.frame();
  near(tc.valueX[s], 1);
  near(look.yawDelta, 0, 1e-9, 'the look zone ignores the stick touch');
  assert.equal(g.dragging, false);
  touch(r, 'pointerdown', 2, 600, 300);
  r.frame();
  touch(r, 'pointermove', 2, 650, 300);
  r.frame();
  assert.ok(look.yawDelta < 0, 'the other half still looks');
  // Released, the floating stick goes back to where it was laid out: origin and knob.
  touch(r, 'pointerup', 1, 140, 500);
  r.frame();
  assert.equal(tc.held[s], 0);
  near(tc.originX[s], tc.centerX[s], 1e-9, 'the origin is back at the centre'); near(tc.originY[s], tc.centerY[s]);
  near(tc.knobX[s], tc.centerX[s]); near(tc.knobY[s], tc.centerY[s]);
  assert.ok(Math.abs(tc.centerX[s] - 100) > 1, 'the centre is not where the finger went down');
});

test('gestures: tap, double tap, long press with thresholds in CSS px and seconds', () => {
  const r = rig();
  const g = createGestures(r.input);
  r.frame();
  touch(r, 'pointerdown', 1, 100, 100); r.frame();
  touch(r, 'pointermove', 1, 105, 103); r.frame(50);
  touch(r, 'pointerup', 1, 105, 103); r.frame();
  assert.equal(g.tap, true); assert.equal(g.doubleTap, false);
  near(g.x, 105);
  r.frame(100);
  // Second tap close by, quickly: double tap. Press and release inside one frame.
  touch(r, 'pointerdown', 2, 110, 100); touch(r, 'pointerup', 2, 110, 100); r.frame();
  assert.equal(g.tap, true); assert.equal(g.doubleTap, true);
  // Moved too far: no tap.
  touch(r, 'pointerdown', 3, 100, 100); r.frame();
  touch(r, 'pointermove', 3, 100, 100); touch(r, 'pointerup', 3, 108, 108); r.frame();
  assert.equal(g.tap, false, 'beyond the 10 px slop');
  // Long press.
  touch(r, 'pointerdown', 4, 300, 300); r.frame();
  r.frame(300); assert.equal(g.longPress, false);
  r.frame(250); assert.equal(g.longPress, true);
  touch(r, 'pointerup', 4, 300, 300); r.frame();
  assert.equal(g.tap, false, 'a long press is not a tap');
});

test('gestures: drag past the threshold, cancel on pointercancel; mouse drags with the left button', () => {
  const r = rig();
  const g = createGestures(r.input);
  r.frame();
  touch(r, 'pointerdown', 1, 100, 100); r.frame();
  touch(r, 'pointermove', 1, 106, 100); r.frame();
  assert.equal(g.dragging, false, 'under 10 px');
  touch(r, 'pointermove', 1, 115, 100); r.frame();
  assert.equal(g.dragStart, true);
  near(g.dragTotalX, 15);
  touch(r, 'pointermove', 1, 135, 110); r.frame();
  near(g.dragDX, 20); near(g.dragDY, 10);
  touch(r, 'pointercancel', 1, 135, 110); r.frame();
  assert.equal(g.dragEnd, true); assert.equal(g.dragCancelled, true);
  r.frame();
  r.ptr('pointerdown', 9, 10, 10); r.frame();
  r.ptr('pointermove', 9, 40, 10, { buttons: 1 }); r.frame();
  assert.equal(g.dragStart, true);
  r.ptr('pointerup', 9, 40, 10); r.frame();
  assert.equal(g.dragEnd, true); assert.equal(g.dragCancelled, false);
});

test('gestures: two-finger pinch scale, rotation and pan; Ctrl+wheel zoom', () => {
  const r = rig();
  const g = createGestures(r.input);
  r.frame();
  touch(r, 'pointerdown', 1, 300, 300);
  touch(r, 'pointerdown', 2, 400, 300);
  r.frame();
  assert.equal(g.pinchStart, true);
  touch(r, 'pointermove', 2, 500, 300);
  r.frame();
  near(g.scale, 2); near(g.scaleDelta, 2); near(g.zoom, 2);
  near(g.panX, 50);
  // Rotate the second finger 90° counter-clockwise on screen around the first.
  touch(r, 'pointermove', 2, 300, 100);
  r.frame();
  near(g.rotation, Math.PI / 2, 1e-6);
  near(g.scale, 2);
  touch(r, 'pointerup', 2, 300, 100);
  r.frame();
  assert.equal(g.pinchEnd, true);
  touch(r, 'pointerup', 1, 300, 300);
  r.frame();
  assert.equal(g.tap, false, 'lifting the last finger of a pinch is not a tap');
  r.el.dispatch('wheel', { deltaX: 0, deltaY: -20, deltaMode: 0, ctrlKey: true, timeStamp: r.t, target: r.el });
  r.frame();
  near(g.zoom, Math.exp(0.2), 1e-6);
});
