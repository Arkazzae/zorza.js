// The scripted run behind ?script=1: a hand-written input sequence (built with
// InputScript, the recorder's writer) and the checks that judge it frame by
// frame. The same sequence drives the visible page through replay and two
// headless inputs that verify record → replay determinism.

import {
  InputScript, createInput, createRecorder, recordingBytes, type Input,
} from '../../src/input/index.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { BOX_HEIGHT, createDemo, type Demo } from './demo.ts';

export interface Check {
  frame: number;
  name: string;
  test: (d: Demo) => boolean;
  /** Filled when evaluated. */
  pass?: boolean;
  measured?: string;
}

export const FRAME_MS = 1000 / 60;
const T0 = 1000;
const ft = (f: number): number => T0 + f * FRAME_MS;
const near = (a: number, b: number, eps = 1e-3): boolean => Math.abs(a - b) <= eps;

/** CSS px of a world point for the demo camera on a W × H element. */
function projector(w: number, h: number): (x: number, y: number, z: number) => [number, number] {
  const cam = createCamera((50 * Math.PI) / 180, 0.1);
  lookAt(cam, 0, 5.5, 6.5, 0, 0, 0.4);
  updateCamera(cam, w / h);
  const m = cam.viewProj;
  return (x, y, z) => {
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13], cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    return [(cx / cw * 0.5 + 0.5) * w, (0.5 - cy / cw * 0.5) * h];
  };
}

export interface Script {
  bytes: Uint8Array;
  frames: number;
  checks: Check[];
}

export function buildScript(w: number, h: number): Script {
  const s = new InputScript();
  const checks: Check[] = [];
  const at = (frame: number, name: string, test: (d: Demo) => boolean): void => { checks.push({ frame, name, test }); };
  let f = 0;
  const frame = (n: number): InputScript => {
    while (f < n) { f++; s.frame(ft(f)); }
    return s;
  };
  const project = projector(w, h);
  s.frame(ft(0)).focus().resize(w, h, 1);

  // Keyboard: held, a tap inside one frame, press + release inside one frame.
  frame(2).keyDown('KeyW');
  at(3, 'held key moves forward', d => near(d.a.move.y, 1) && d.input.keyboard.held('KeyW'));
  frame(5).keyTap('KeyD');
  at(5, 'press + release in one frame: both edges, one active frame', d =>
    d.input.keyboard.pressed('KeyD') && d.input.keyboard.released('KeyD') && near(d.a.move.x, Math.SQRT1_2) && near(d.a.move.y, Math.SQRT1_2));
  at(6, 'the tapped key is gone the next frame', d => near(d.a.move.x, 0) && near(d.a.move.y, 1));
  frame(8).keyUp('KeyW');
  frame(10).keyTap('Space');
  at(10, 'jump pressed exactly once by a one-frame tap', d => d.a.jump.pressed && d.counts.jumpPressed === 1);
  at(11, 'jump released the frame after', d => d.a.jump.released && !d.a.jump.held);

  // Interactions.
  frame(13).keyDown('KeyE');
  frame(15).keyUp('KeyE');
  at(15, 'tap interaction fires on a short release', d => d.a.interact.pressed && d.a.interact.tapped);
  frame(18).keyDown('KeyR');
  at(40, 'hold: not yet at 0.37 s', d => !d.a.reload.held);
  at(50, 'hold: active after 0.5 s', d => d.a.reload.held && d.counts.reloadPressed === 1);
  frame(52).keyUp('KeyR');
  at(52, 'hold released with the key', d => d.a.reload.released);
  frame(55).keyDown('ShiftLeft');
  frame(56).keyUp('ShiftLeft');
  frame(60).keyDown('ShiftLeft');
  at(60, 'double tap within 0.3 s', d => d.a.dash.doubleTapped && d.a.dash.pressed);
  frame(61).keyUp('ShiftLeft');

  // Modifier chord: Control+S saves and does not walk backwards.
  frame(64).keyDown('ControlLeft');
  frame(65).keyDown('KeyS');
  at(65, 'Control+S fires the chord and consumes S', d => d.a.save.pressed && near(d.a.move.y, 0));
  frame(67).keyUp('KeyS').keyUp('ControlLeft');

  // Wheel: one notch down is −1 on the +up axis.
  frame(70).wheel(0, 100);
  at(70, 'wheel notch as an axis', d => near(d.a.zoom.value, -1));
  at(71, 'wheel is per frame', d => near(d.a.zoom.value, 0));

  // Contexts: Escape opens the menu; the same held key does not close it; the menu blocks gameplay.
  frame(74).keyDown('Escape');
  at(74, 'pause opens the menu', d => d.a.pause.pressed);
  at(75, 'held Escape does not trigger the menu\'s back', d => d.menu.enabled && !d.a.back.held);
  frame(77).keyUp('Escape');
  frame(78).keyDown('KeyW');
  at(78, 'the exclusive menu blocks movement', d => near(d.a.move.y, 0));
  frame(79).keyUp('KeyW');
  frame(80).keyDown('Enter');
  at(80, 'confirm in the menu closes it', d => d.a.confirm.pressed);
  at(81, 'menu closed, gameplay back', d => !d.menu.enabled);
  frame(82).keyUp('Enter');

  // Picking: hover, press, drag on the ground plane, drop.
  const [bx, by] = project(-1.4, BOX_HEIGHT, 0);
  const target = [-0.4, BOX_HEIGHT, 0.5];
  const [tx, ty] = project(target[0], target[1], target[2]);
  frame(85).pointerMove(1, bx, by);
  at(85, 'hover finds the box under the mouse', d => d.hover.id === 10);
  frame(87).pointerDown(1, bx, by, { buttons: 1 });
  at(87, 'press on a box', d => d.drag.state === 'pressed' && d.drag.id === 10);
  frame(88).pointerMove(1, bx + 2, by, { buttons: 1 });
  at(88, 'below the drag threshold', d => d.drag.state === 'pressed');
  frame(90).pointerMove(1, tx, ty, { buttons: 1 });
  at(90, 'drag follows the ground plane', d => d.drag.started && near(d.drag.position[0], target[0], 2e-3) && near(d.drag.position[1], target[1], 1e-4) && near(d.drag.position[2], target[2], 2e-3));
  frame(92).pointerUp(1, tx, ty);
  at(92, 'drop moves the box by the drag offset', d => d.drag.dropped && near(d.boxes[0] - (-1.4), target[0] - d.drag.grab[0], 1e-4));

  // Look: lock refused → right-button drag; then a granted lock; same motion, same angles.
  const lx = w * 0.55, ly = h * 0.2;
  let yawDrag = 0;
  frame(95).lockError('blocked');
  at(95, 'lock refused: unavailable for the session', d => d.look.lockState === 'refused' && d.look.lockAvailable === false);
  frame(96).pointerDown(1, lx, ly, { buttons: 2, button: 2 });
  at(96, 'the press frame is left to picking', d => { yawDrag = d.look.yaw; return !d.look.dragging; });
  at(97, 'drag look starts the frame after the press', d => d.look.dragging);
  frame(97).pointerMove(1, lx + 10, ly + 4, { buttons: 2 });
  frame(98).pointerMove(1, lx + 20, ly + 8, { buttons: 2 });
  frame(99).pointerMove(1, lx + 30, ly + 12, { buttons: 2 });
  at(99, 'drag turns the view', d => { yawDrag = d.look.yaw - yawDrag; return near(yawDrag, -30 * 0.0025, 1e-6); });
  frame(100).pointerUp(1, lx + 30, ly + 12, { button: 2 });
  let yawLock = 0;
  frame(102).lockChange(true);
  at(102, 'lock granted', d => { yawLock = d.look.yaw; return d.look.lockState === 'locked' && d.look.lockAcquired; });
  frame(103).pointerMove(1, lx + 30, ly + 12, { movementX: 10, movementY: 4 });
  frame(104).pointerMove(1, lx + 30, ly + 12, { movementX: 10, movementY: 4 });
  frame(105).pointerMove(1, lx + 30, ly + 12, { movementX: 10, movementY: 4 });
  at(105, 'locked motion gives the same angles as the drag', d => { yawLock = d.look.yaw - yawLock; return near(yawLock, yawDrag, 1e-9); });
  frame(106).lockChange(false);
  at(106, 'lock lost (Escape)', d => d.look.lockLost && d.look.lockState === 'idle');

  // Touch controls: stick and button feed the same actions.
  const sx = 0.12 * w, sy = 0.82 * h;
  frame(110).pointerDown(5, sx + 10, sy, { type: 'touch' });
  at(110, 'stick takes the touch', d => d.touch.held[0] === 1);
  frame(112).pointerMove(5, sx + 28, sy - 28, { type: 'touch', buttons: 1 });
  at(112, 'stick drives move (finger up = +y)', d => d.a.move.y > 0.45 && near(d.a.move.x, d.touch.valueX[0], 1e-6) && near(d.a.move.y, d.touch.valueY[0], 1e-6));
  frame(114).pointerUp(5, sx + 28, sy - 28, { type: 'touch' });
  at(114, 'stick released', d => near(d.a.move.x, 0));
  const jx = 0.9 * w, jy = 0.84 * h;
  frame(116).pointerDown(6, jx, jy, { type: 'touch' });
  at(116, 'touch button presses jump', d => d.a.jump.pressed);
  frame(118).pointerUp(6, jx, jy, { type: 'touch' });

  // Two-finger pinch outside the controls and the look zone.
  const px = 0.8 * w, py = 0.3 * h;
  frame(120).pointerDown(7, px, py, { type: 'touch' }).pointerDown(8, px + 60, py, { type: 'touch' });
  at(120, 'pinch starts', d => d.gestures.pinchStart);
  frame(122).pointerMove(8, px + 120, py, { type: 'touch', buttons: 1 });
  at(122, 'pinch scale', d => near(d.gestures.scale, 2, 1e-5));
  frame(124).pointerMove(8, px, py - 120, { type: 'touch', buttons: 1 });
  at(124, 'two-finger rotation', d => near(d.gestures.rotation, Math.PI / 2, 1e-5));
  frame(125).pointerUp(7, px, py, { type: 'touch' }).pointerUp(8, px, py - 120, { type: 'touch' });

  // Gamepad.
  frame(128).pad(0, [0, -1, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  at(128, 'pad stick up moves forward', d => near(d.a.move.y, 1));
  frame(130).pad(0, [0, 0, 0, 0], [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  at(130, 'pad A jumps', d => d.a.jump.pressed);
  frame(132).pad(0, [0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

  // Focus loss releases held keys; a focused text field blocks gameplay keys.
  frame(135).keyDown('KeyW');
  frame(137).blur();
  at(137, 'blur releases the held key', d => d.input.keyboard.released('KeyW') && near(d.a.move.y, 0) && !d.input.focused);
  frame(139).focus();
  frame(142).textFocus(true);
  frame(143).keyDown('KeyA', { ui: true });
  at(143, 'typing in a text field does not move', d => d.input.textFocused && near(d.a.move.x, 0) && d.input.keyboard.rawHeld('KeyA'));
  frame(145).textFocus(false);
  frame(146).keyUp('KeyA');

  // A mouse tap on empty ground is a tap gesture, not a drag.
  const [ex, ey] = project(0, 0, -1.6);
  frame(150).pointerDown(1, ex, ey, { buttons: 1 }).pointerUp(1, ex, ey);
  at(150, 'mouse tap gesture', d => d.gestures.tap && d.counts.tap === 1);

  // Rebinding: B starts a capture for jump's first binding, K is the next key.
  frame(152).keyTap('KeyB');
  frame(154).keyTap('KeyK');
  at(154, 'rebind: K replaces Space as jump\'s first binding', d => d.map.captureState === 'done' && d.a.jump.bindings[0] === 'KeyK' && !d.a.jump.pressed);
  frame(157).keyTap('KeyK');
  at(157, 'the rebound key jumps', d => d.a.jump.pressed);
  frame(160);
  return { bytes: s.finish(), frames: f + 1, checks };
}

export interface ScriptResult {
  checks: Check[];
  passed: number;
  failed: number;
  /** Determinism: a recording of the replay, replayed again, matches every frame. */
  deterministic: boolean;
  replayMismatches: number;
  recordingBytes: number;
  scriptBytes: number;
  framesCompared: number;
}

function headlessInput(w: number, h: number): Input {
  return createInput({ element: null, window: null, document: null, navigator: null, resizeObserver: null, width: w, height: h, timing: false });
}

/** Runs the script on headless inputs: checks, then record → replay comparison. */
export function runHeadless(script: Script, w: number, h: number): ScriptResult {
  const input = headlessInput(w, h);
  const demo = createDemo(input);
  const rec = createRecorder(1 << 20);
  input.replay(script.bytes);
  input.record(rec);
  const samples: number[][] = [];
  const checks = script.checks.map(c => ({ ...c }));
  for (let f = 0; f < script.frames; f++) {
    input.beginFrame(0);
    demo.update();
    samples.push(demo.sample());
    for (const c of checks) if (c.frame === f) evaluate(c, demo);
  }
  input.stopRecording();
  const recorded = recordingBytes(rec).slice();
  const again = headlessInput(w, h);
  const demo2 = createDemo(again);
  again.replay(recorded);
  let same = true, compared = 0;
  for (let f = 0; f < script.frames; f++) {
    again.beginFrame(0);
    demo2.update();
    const a = samples[f], b = demo2.sample();
    compared++;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) { same = false; break; }
  }
  const passed = checks.filter(c => c.pass).length;
  return {
    checks, passed, failed: checks.length - passed, deterministic: same && again.stats.replayMismatches === 0,
    replayMismatches: again.stats.replayMismatches, recordingBytes: recorded.byteLength, scriptBytes: script.bytes.byteLength, framesCompared: compared,
  };
}

export function evaluate(c: Check, d: Demo): void {
  try {
    c.pass = c.test(d);
    if (!c.pass) c.measured = `move ${d.a.move.x.toFixed(3)},${d.a.move.y.toFixed(3)} look ${d.look.yaw.toFixed(4)} ${d.look.lockState} drag ${d.drag.state} hover ${d.hover.id}`;
  } catch (e) {
    c.pass = false;
    c.measured = String((e as Error).message);
  }
}
