// Look helper: lock lifecycle (granted, refused, unsupported options, exit and
// re-request, full screen sequencing), equal output for locked and dragged
// motion, stick rates with curve and acceleration, touch look zone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLook, type LookOptions } from '../../src/input/index.ts';
import { FakeGamepad, rig, type LockBehaviour } from './fake-dom.ts';

const near = (a: number, b: number, eps = 1e-6, msg = ''): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 1)); };

function setup(lock: LockBehaviour, options: LookOptions = {}) {
  const r = rig();
  r.el.lock = lock;
  const look = createLook(r.input, options);
  return { r, look };
}

test('lock granted on click: raw motion requested, movement turns the view, Escape exit and re-request', async () => {
  const { r, look } = setup('grant');
  r.frame();
  assert.equal(look.lockState, 'idle');
  assert.equal(look.lockAvailable, null);
  r.ptr('pointerdown', 1, 100, 100);
  assert.deepEqual(r.el.lockRequests, [{ unadjustedMovement: true }], 'requested inside the gesture');
  assert.equal(look.lockState, 'pending');
  r.ptr('pointerup', 1, 100, 100);
  await settle();
  r.frame();
  assert.equal(look.lockState, 'locked');
  assert.equal(look.lockAcquired, true);
  assert.equal(look.lockAvailable, true);
  r.ptr('pointermove', 1, 100, 100, { movementX: 40, movementY: -20 });
  r.frame();
  near(look.yawDelta, -40 * 0.0025, 1e-7, 'moving right turns right (yaw decreases)');
  near(look.pitchDelta, 20 * 0.0025, 1e-7, 'moving up looks up');
  assert.equal(look.source, 'mouse');
  // A held button while locked is not a drag.
  r.ptr('pointerdown', 1, 100, 100);
  r.ptr('pointermove', 1, 140, 100, { buttons: 1, movementX: 10 });
  r.frame();
  near(look.yawDelta, -10 * 0.0025, 1e-7);
  r.ptr('pointerup', 1, 140, 100);
  // The user presses Escape: the browser exits the lock.
  r.doc.exitPointerLock();
  r.frame();
  assert.equal(look.lockLost, true);
  assert.equal(look.lockState, 'idle');
  assert.equal(r.el.lockRequests.length, 1, 'clicks while locked do not request again');
  r.ptr('pointerdown', 1, 10, 10);
  assert.equal(r.el.lockRequests.length, 2, 'the next click asks again');
  await settle();
  r.frame();
  assert.equal(look.lockState, 'locked');
});

test('lock refused (sandboxed frame without allow-pointer-lock): permanent for the session, drag takes over', async () => {
  const { r, look } = setup('security');
  r.frame();
  r.ptr('pointerdown', 1, 100, 100);
  await settle();
  r.frame();
  assert.equal(look.lockState, 'refused');
  assert.equal(look.lockAvailable, false);
  assert.equal(r.input.lockErrorName, 'SecurityError');
  assert.match(r.input.lockErrorMessage, /allow-pointer-lock/);
  assert.equal(r.input.stats.lockErrors, 1, 'the rejection and the pointerlockerror event count once');
  // The same press drags the view.
  r.ptr('pointermove', 1, 130, 90, { buttons: 1, movementX: 30, movementY: -10 });
  r.frame();
  near(look.yawDelta, -30 * 0.0025, 1e-7);
  near(look.pitchDelta, 10 * 0.0025, 1e-7);
  assert.equal(look.source, 'drag');
  assert.equal(look.dragging, true);
  r.ptr('pointerup', 1, 130, 90);
  r.frame();
  r.ptr('pointerdown', 1, 130, 90);
  assert.equal(r.el.lockRequests.length, 1, 'no further requests once refused');
});

test('lock refused with the error event before the rejection: still one SecurityError', async () => {
  const { r, look } = setup('security-event-first');
  r.frame();
  r.ptr('pointerdown', 1, 1, 1);
  await settle();
  r.frame();
  assert.equal(look.lockState, 'refused');
  assert.equal(r.input.stats.lockErrors, 1);
  assert.equal(r.input.lockErrorName, 'SecurityError');
});

test('lock: unadjustedMovement unsupported falls back to plain lock; sync throws and bare error events are handled', async () => {
  {
    const { r, look } = setup('notsupported-unadjusted');
    r.frame();
    r.ptr('pointerdown', 1, 1, 1);
    await settle();
    r.frame();
    assert.deepEqual(r.el.lockRequests, [{ unadjustedMovement: true }, undefined]);
    assert.equal(look.lockState, 'locked');
    r.doc.exitPointerLock(); r.frame();
    r.ptr('pointerup', 1, 1, 1); r.ptr('pointerdown', 1, 1, 1);
    assert.deepEqual(r.el.lockRequests[2], undefined, 'raw motion is not asked for again');
  }
  {
    const { r, look } = setup('throw');
    r.frame();
    r.ptr('pointerdown', 1, 1, 1);
    r.frame();
    assert.equal(look.lockState, 'refused');
  }
  {
    const { r, look } = setup('event-only');
    r.frame();
    r.ptr('pointerdown', 1, 1, 1);
    await settle();
    r.frame();
    assert.equal(look.lockState, 'idle', 'an unexplained failure is transient');
    r.ptr('pointerup', 1, 1, 1);
    for (let i = 0; i < 2; i++) { r.ptr('pointerdown', 1, 1, 1); r.ptr('pointerup', 1, 1, 1); await settle(); r.frame(); }
    assert.equal(look.lockState, 'refused', 'three failures in a row give up');
  }
});

test('lock after a success: a later SecurityError (re-request too soon after Escape) is transient', async () => {
  const { r, look } = setup('grant');
  r.frame();
  r.ptr('pointerdown', 1, 1, 1); await settle(); r.frame();
  r.doc.exitPointerLock(); r.frame();
  r.el.lock = 'exited';
  r.ptr('pointerup', 1, 1, 1);
  r.ptr('pointerdown', 1, 1, 1); await settle(); r.frame();
  assert.equal(look.lockState, 'idle');
  assert.equal(look.lockAvailable, true);
});

test('full screen and lock are requested on separate gestures', async () => {
  const { r, look } = setup('grant');
  r.frame();
  look.fullscreenThenLock();
  r.ptr('pointerdown', 1, 1, 1);
  assert.equal(r.el.fullscreenRequests, 1);
  assert.equal(r.el.lockRequests.length, 0, 'the full screen request used up this click');
  r.ptr('pointerup', 1, 1, 1);
  r.key('keydown', 'KeyF');
  assert.equal(r.el.lockRequests.length, 1, 'the next gesture (even a key) locks');
  await settle();
  r.frame();
  assert.equal(look.lockState, 'locked');
  // A game whose own gesture hook requests full screen once: the lock waits for the following gesture.
  const h = rig();
  let fullscreenDone = false;
  h.input.onGesture(() => { if (!fullscreenDone) fullscreenDone = h.input.requestFullscreen(); });
  const look2 = createLook(h.input);
  h.frame();
  h.ptr('pointerdown', 1, 1, 1);
  assert.equal(h.el.fullscreenRequests, 1);
  assert.equal(h.el.lockRequests.length, 0, 'deferred');
  h.ptr('pointerup', 1, 1, 1);
  h.ptr('pointerdown', 1, 1, 1);
  assert.equal(h.el.lockRequests.length, 1);
  await settle();
  h.frame();
  assert.equal(look2.lockState, 'locked');
});

test('equal output for the same motion through pointer lock and drag (with and without acceleration)', async () => {
  const motion = [[12, -3], [30, 8], [-5, 0], [0, 22], [-41, -17], [3, 3]];
  for (const accel of [0, 0.8]) {
    const viaLock: number[] = [], viaDrag: number[] = [];
    {
      const { r, look } = setup('grant', { mouseAcceleration: accel });
      r.frame();
      r.ptr('pointerdown', 1, 400, 300); r.ptr('pointerup', 1, 400, 300);
      await settle(); r.frame();
      assert.equal(look.lockState, 'locked');
      for (const [dx, dy] of motion) {
        r.ptr('pointermove', 1, 400, 300, { movementX: dx, movementY: dy });
        r.frame();
        viaLock.push(look.yawDelta, look.pitchDelta);
      }
      viaLock.push(look.yaw, look.pitch);
    }
    {
      const { r, look } = setup('security', { mouseAcceleration: accel });
      r.frame();
      let x = 400, y = 300;
      r.ptr('pointerdown', 1, x, y);
      await settle(); r.frame();
      assert.equal(look.lockState, 'refused');
      for (const [dx, dy] of motion) {
        x += dx; y += dy;
        r.ptr('pointermove', 1, x, y, { buttons: 1, movementX: dx, movementY: dy });
        r.frame();
        viaDrag.push(look.yawDelta, look.pitchDelta);
      }
      viaDrag.push(look.yaw, look.pitch);
    }
    assert.deepEqual(viaDrag, viaLock, `acceleration ${accel}`);
  }
});

test('stick: rate × dt with response curve, turn acceleration at full deflection, pitch clamp', () => {
  const r = rig();
  const look = createLook(r.input, { stickYawRate: 2, stickPitchRate: 1, stickExponent: 2, stickAccelDelay: 0.1, stickAccelTime: 0.2, stickAccelMultiplier: 2, pitchMax: 0.5 });
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  r.frame();
  gp.axes = [0, 0, 0.55, 0]; // right stick half right: (0.55 − 0.15) / 0.8 = 0.5 after the dead zone
  r.frame(20);
  near(look.yawDelta, -(0.5 * 0.5) * 2 * 0.02, 1e-6, 'curve: 0.5² × rate × dt');
  assert.equal(look.source, 'stick');
  gp.axes = [0, 0, 1, 0];
  r.frame(20);                         // full deflection, 0.02 s
  near(look.yawDelta, -2 * 0.02, 1e-6, 'no acceleration before the delay');
  for (let i = 0; i < 20; i++) r.frame(20);
  near(look.yawDelta, -2 * 2 * 0.02, 1e-6, 'ramped to the multiplier');
  gp.axes = [0, 0, 0, -1];
  for (let i = 0; i < 100; i++) r.frame(20);
  near(look.pitch, 0.5, 1e-6, 'clamped');
  near(look.pitchDelta, 0, 1e-9);
  const f = look.forward(new Float32Array(3));
  near(Math.hypot(f[0], f[1], f[2]), 1, 1e-6);
});

test('touch look zone: a drag that starts in the zone turns the view; one outside does not', () => {
  const r = rig();
  const look = createLook(r.input, { touchSensitivity: 0.01 });
  r.frame();
  const touch = (type: string, id: number, x: number, y: number) =>
    r.el.dispatch(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, buttons: type === 'pointerup' ? 0 : 1, button: 0, timeStamp: r.t, target: r.el });
  touch('pointerdown', 5, 600, 300); // right half
  touch('pointerdown', 6, 100, 300); // left half
  r.frame();
  touch('pointermove', 5, 620, 290);
  touch('pointermove', 6, 150, 250);
  r.frame();
  near(look.yawDelta, -20 * 0.01, 1e-7);
  near(look.pitchDelta, 10 * 0.01, 1e-7);
  assert.equal(look.source, 'touch');
});

test('source: the last source that moved the view in this frame, and empty in a frame nothing moved it', () => {
  const r = rig();
  const look = createLook(r.input, { touchSensitivity: 0.01 });
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  r.frame();
  assert.equal(look.source, '');
  const touch = (type: string, x: number, y: number) =>
    r.el.dispatch(type, { pointerId: 5, pointerType: 'touch', clientX: x, clientY: y, buttons: type === 'pointerup' ? 0 : 1, button: 0, timeStamp: r.t, target: r.el });
  touch('pointerdown', 600, 300);
  r.frame();
  // Touch and stick both turn the view in one frame: the stick is read after the touch zone.
  touch('pointermove', 620, 290);
  gp.axes = [0, 0, 0.55, 0];
  r.frame();
  assert.equal(look.source, 'stick');
  gp.axes = [0, 0, 0, 0];
  touch('pointermove', 640, 290);
  r.frame();
  assert.equal(look.source, 'touch');
  r.frame();
  assert.equal(look.source, '', 'nothing moved the view');
});

test('drag look: motion in the press frame is kept and applied once the pointer is free', async () => {
  const { r, look } = setup('security');
  r.frame();
  r.ptr('pointerdown', 1, 100, 100);
  await settle();
  r.frame();                                     // refused; the press is over
  r.ptr('pointerup', 1, 100, 100);
  r.frame();
  r.ptr('pointerdown', 1, 100, 100);
  r.ptr('pointermove', 1, 130, 100, { buttons: 1 });
  r.frame();
  near(look.yawDelta, 0, 1e-12, 'the press frame waits');
  assert.equal(look.dragging, false);
  r.ptr('pointermove', 1, 150, 100, { buttons: 1 });
  r.frame();
  near(look.yawDelta, -50 * 0.0025, 1e-7, '30 px from the press frame + 20 px now');
});

test('lock: a SecurityError that does not name a block (Escape during the first request) is transient', async () => {
  const { r, look } = setup('exited');
  r.frame();
  r.ptr('pointerdown', 1, 1, 1); await settle(); r.frame();
  assert.equal(look.lockState, 'idle');
  assert.equal(look.lockAvailable, null);
  r.el.lock = 'grant';
  r.ptr('pointerup', 1, 1, 1); r.ptr('pointerdown', 1, 1, 1); await settle(); r.frame();
  assert.equal(look.lockState, 'locked', 'the next click locks');
  // Three unexplained refusals in a row with no success at all give up.
  const g = setup('exited');
  g.r.frame();
  for (let i = 0; i < 3; i++) { g.r.ptr('pointerdown', 1, 1, 1); g.r.ptr('pointerup', 1, 1, 1); await settle(); g.r.frame(); }
  assert.equal(g.look.lockState, 'refused');
});

for (const mode of ['disabled', 'blocked']) test('drag ownership ends when look is ' + mode, () => {
  const { r, look } = setup('grant', { pointerLock: false });
  r.frame();
  r.ptr('pointerdown', 1, 10, 20);
  r.frame();
  r.ptr('pointermove', 1, 15, 20, { buttons: 1 });
  r.frame();
  const pointers = r.input.pointers, slot = pointers.mouse;
  assert.ok(look.dragging && pointers.owner[slot] !== 0);
  if (mode === 'disabled') look.enabled = false;
  else r.input.claim('pointer');
  r.frame();
  assert.equal(look.dragging, false);
  assert.equal(pointers.owner[slot], 0);
  r.ptr('pointerup', 1, 15, 20);
  r.frame();
  if (mode === 'blocked') r.input.release('pointer');
  look.enabled = true;
  r.ptr('pointerdown', 1, 2, 4);
  r.frame();
  assert.equal(pointers.owner[slot], 0, 'next press is free for picking');
});

test('a second look cannot take over or free the first look’s drag', () => {
  const { r, look } = setup('grant', { pointerLock: false });
  const other = createLook(r.input, { pointerLock: false });
  other.enabled = false;
  r.frame();
  r.ptr('pointerdown', 1, 10, 20);
  r.frame();
  r.ptr('pointermove', 1, 15, 20, { buttons: 1 });
  r.frame();
  const p = r.input.pointers, slot = p.mouse;
  assert.ok(look.dragging && p.owner[slot] !== 0);
  other.enabled = true;
  r.ptr('pointermove', 1, 25, 20, { buttons: 1 });
  r.frame();
  assert.ok(look.dragging && look.yawDelta !== 0);
  assert.equal(other.dragging, false);
  assert.equal(other.yawDelta, 0);
  look.enabled = false;
  r.frame();
  assert.ok(other.dragging && p.owner[slot] !== 0);
});

test('blocking look discards pending press motion without releasing another owner', () => {
  const { r, look } = setup('grant', { pointerLock: false });
  r.frame();
  r.ptr('pointerdown', 1, 10, 20);
  r.ptr('pointermove', 1, 30, 20, { buttons: 1 });
  r.frame();
  const pointers = r.input.pointers, slot = pointers.mouse;
  pointers.owner[slot] = 77;
  look.enabled = false;
  r.frame();
  assert.equal(pointers.owner[slot], 77);
  pointers.owner[slot] = 0;
  look.enabled = true;
  r.frame();
  assert.equal(look.yawDelta, 0);
});
