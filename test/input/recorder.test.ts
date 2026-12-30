// Record → replay determinism, preludes for recordings started mid-run,
// hand-written scripts, loop and end of replay, live input ignored meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputScript, createActionMap, createGestures, createLook, createRecorder, createTouchControls, recordingBytes, type Action, type Input } from '../../src/input/index.ts';
import { Key, PAD_A } from '../../src/input/raw.ts';
import { FakeGamepad, headless, rig, type Rig } from './fake-dom.ts';

const edges = (a: Action): number => (a.pressed ? 1 : 0) | (a.released ? 2 : 0) | (a.tapped ? 4 : 0) | (a.doubleTapped ? 8 : 0) | (a.longPressed ? 16 : 0);

/** The same game setup on any input: actions, look, gestures, touch controls. */
function game(input: Input) {
  const tc = createTouchControls(input);
  tc.stick('move', { x: 0.2, y: 0.8, radius: 50 });
  const map = createActionMap(input);
  const move = map.action('move', { kind: 'axis2' });
  const jump = map.action('jump');
  const dash = map.action('dash', { interaction: 'doubleTap' });
  move.bind('2d(KeyW,KeyS,KeyA,KeyD)'); move.bind('Touch:move'); move.bind('PadLStick');
  jump.bind('Space'); jump.bind('PadA');
  dash.bind('ShiftLeft');
  const look = createLook(input);
  const g = createGestures(input);
  /** Everything the game reads, per frame. */
  const sample = (): number[] => [
    input.stateHash(), move.x, move.y, edges(jump), edges(dash), look.yaw, look.pitch,
    g.tap ? 1 : 0, g.dragging ? 1 : 0, g.dragTotalX, input.keyboard.held('KeyW') ? 1 : 0, input.time,
  ];
  return { sample };
}

function drive(r: Rig, frames: number, onFrame: (f: number) => void): void {
  const gp = new FakeGamepad(0);
  for (let f = 0; f < frames; f++) {
    switch (f) {
      case 2: r.key('keydown', 'KeyW'); break;
      case 4: r.key('keydown', 'KeyD'); r.key('keyup', 'KeyD'); break;
      case 6: r.key('keydown', 'Space'); r.key('keyup', 'Space'); break;
      case 8: r.ptr('pointerdown', 1, 200, 200); break;
      case 9: case 10: case 11: r.ptr('pointermove', 1, 200 + (f - 8) * 9, 200 - f, { buttons: 1, movementX: 9, movementY: -1 }); break;
      case 12: r.ptr('pointerup', 1, 230, 189); break;
      case 13: r.key('keydown', 'ShiftLeft', { shiftKey: true }); r.key('keyup', 'ShiftLeft'); break;
      case 15: r.key('keydown', 'ShiftLeft', { shiftKey: true }); break;
      case 16: r.key('keyup', 'ShiftLeft'); break;
      case 18:
        r.nav.pads[0] = gp; r.win.dispatch('gamepadconnected', {});
        gp.axes = [0.4, -0.9, 0, 0]; gp.press(PAD_A);
        break;
      case 20: gp.press(PAD_A, 0); break;
      case 21: r.el.dispatch('pointerdown', { pointerId: 7, pointerType: 'touch', clientX: 160, clientY: 480, buttons: 1, button: 0, timeStamp: r.t, target: r.el }); break;
      case 22: r.el.dispatch('pointermove', { pointerId: 7, pointerType: 'touch', clientX: 190, clientY: 460, buttons: 1, button: 0, timeStamp: r.t, target: r.el }); break;
      case 24: r.win.dispatch('blur', { target: r.win, timeStamp: r.t }); break;
      case 26: r.win.dispatch('focus', { target: r.win, timeStamp: r.t }); r.el.dispatch('wheel', { deltaX: 0, deltaY: 100, deltaMode: 0, timeStamp: r.t, target: r.el }); break;
    }
    r.frame(f % 3 === 0 ? 17 : 16);
    onFrame(f);
  }
}

test('record → replay: identical state hashes and identical game-visible values every frame', () => {
  const r = rig();
  const live = game(r.input);
  const rec = createRecorder(1 << 16);
  r.frame();
  r.input.record(rec);
  const expected: number[][] = [];
  drive(r, 30, () => expected.push(live.sample()));
  r.input.stopRecording();
  const bytes = recordingBytes(rec).slice();
  assert.equal(rec.full, false);
  assert.ok(bytes.byteLength < 8000, `compact: ${bytes.byteLength} bytes for 30 frames`);

  for (let run = 0; run < 2; run++) {
    const input = headless();
    const replayed = game(input);
    input.replay(bytes);
    const got: number[][] = [];
    for (let f = 0; f < 30; f++) { input.beginFrame(123456 + f); got.push(replayed.sample()); }
    assert.equal(input.stats.replayMismatches, 0);
    assert.deepEqual(got, expected, `replay ${run}`);
  }
});

test('recording started mid-run restores held keys, pointers, focus and pads through the prelude', () => {
  const r = rig();
  const live = game(r.input);
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp; r.win.dispatch('gamepadconnected', {});
  gp.press(PAD_A);
  r.frame();
  r.key('keydown', 'KeyW');
  r.ptr('pointerdown', 1, 100, 100);
  r.frame(); r.frame();
  const rec = createRecorder();
  r.input.record(rec);
  const expected: number[][] = [];
  for (let f = 0; f < 6; f++) {
    if (f === 2) { r.key('keyup', 'KeyW'); gp.press(PAD_A, 0); }
    if (f === 3) r.ptr('pointermove', 1, 120, 100, { buttons: 1 });
    r.frame();
    expected.push([r.input.stateHash(), r.input.keyboard.held('KeyW') ? 1 : 0, r.input.pads.released('A', 0) ? 1 : 0, r.input.mouse.x]);
  }
  void live;
  const input = headless();
  game(input);
  input.replay(recordingBytes(rec).slice());
  const got: number[][] = [];
  for (let f = 0; f < 6; f++) {
    input.beginFrame(0);
    got.push([input.stateHash(), input.keyboard.held('KeyW') ? 1 : 0, input.pads.released('A', 0) ? 1 : 0, input.mouse.x]);
  }
  assert.equal(input.stats.replayMismatches, 0);
  assert.deepEqual(got, expected);
});

test('a mid-run replay keeps held durations, hold thresholds, double taps and suppressed bindings across loops', () => {
  function bind(input: Input) {
    const map = createActionMap(input);
    const held = map.action('held', { bindings: ['KeyW'] });
    const charge = map.action('charge', { interaction: 'hold', holdTime: 0.06, bindings: ['KeyW'] });
    const double = map.action('double', { interaction: 'doubleTap', bindings: ['KeyD'] });
    const other = createActionMap(input);
    const muted = other.context('muted', { enabled: false });
    const suppressed = other.action('suppressed', { context: muted, bindings: ['KeyW'] });
    return {
      muted,
      sample: () => [held.heldTime, held.held, edges(held), edges(charge), charge.held, edges(double), suppressed.held],
    };
  }
  const r = rig(), live = bind(r.input);
  r.frame();
  r.key('keydown', 'KeyD');
  r.key('keydown', 'KeyW');
  r.frame();
  r.key('keyup', 'KeyD');
  r.frame();
  const rec = createRecorder();
  r.input.record(rec);
  const expected = [];
  live.muted.enabled = true;
  for (let i = 0; i < 6; i++) {
    if (i === 1) r.key('keydown', 'KeyD');
    if (i === 4) r.key('keyup', 'KeyW');
    r.frame();
    expected.push(live.sample());
  }
  r.input.stopRecording();
  assert.deepEqual(expected[0], [0.032, true, 0, 0, false, 0, false]);
  assert.equal(expected[1][5], 9, 'double tap and press');
  assert.equal(expected[2][4], true, 'charge reaches its threshold');
  const input = headless(), playback = bind(input);
  playback.muted.enabled = true;
  input.replay(recordingBytes(rec), { loop: true });
  for (const frame of [...expected, ...expected]) {
    input.beginFrame();
    assert.deepEqual(playback.sample(), frame);
  }
  assert.equal(input.stats.replayMismatches, 0);
});

test('the replay prelude preserves fixed-step presses waiting for their first tick', () => {
  const r = rig({ fixedStep: true });
  const bind = (i: Input) => createActionMap(i).action('go', { bindings: ['KeyW'] });
  bind(r.input);
  r.frame();
  r.key('keydown', 'KeyW');
  r.frame();
  const rec = createRecorder();
  r.input.record(rec);
  r.frame();
  r.input.stopRecording();
  const input = headless({ fixedStep: true }), go = bind(input);
  input.replay(recordingBytes(rec), { loop: true });
  for (let run = 0; run < 2; run++) {
    input.beginFrame();
    assert.equal(go.pressedThisFrame, false);
    input.beginTick();
    assert.equal(go.pressed, true);
    assert.equal(input.keyboard.pressed('KeyW'), true);
    input.beginTick();
    assert.equal(go.pressed, false);
    assert.equal(input.keyboard.pressed('KeyW'), false);
  }
  assert.equal(input.stats.replayMismatches, 0);
});

test('a surviving touch stays in its original slot with its press time and position', () => {
  const r = rig();
  const touch = { pointerType: 'touch' };
  r.frame();
  r.ptr('pointerdown', 7, 100, 100, touch);
  r.ptr('pointerdown', 8, 200, 300, { ...touch, isPrimary: false });
  r.frame();
  r.ptr('pointerup', 7, 100, 100, touch);
  r.ptr('pointermove', 8, 260, 310, { ...touch, buttons: 1, isPrimary: false });
  r.frame();
  r.frame();
  const rec = createRecorder();
  r.input.record(rec);
  r.frame();
  r.ptr('pointerdown', 9, 400, 200, touch);
  r.frame();
  r.input.stopRecording();
  const input = headless(), p = input.pointers;
  input.replay(recordingBytes(rec));
  input.beginFrame();
  assert.equal(p.id.indexOf(8), 1);
  assert.deepEqual([p.x[1], p.y[1], p.downX[1], p.downY[1], p.downTime[1]], [260, 310, 200, 300, r.input.pointers.downTime[1]]);
  input.beginFrame();
  assert.equal(p.id.indexOf(9), 0);
  assert.equal(input.stats.replayMismatches, 0);
});

test('version 1 checks its device hash, version 2 detects divergent action output', () => {
  const r = rig(), rec = createRecorder();
  // Before the first frame there is no history or pointer slot data. Both versions use this layout.
  r.input.record(rec);
  r.key('keydown', 'KeyW');
  r.frame();
  r.input.stopRecording();
  const bytes = recordingBytes(rec).slice();
  for (const version of [1, 2]) {
    new DataView(bytes.buffer).setUint32(4, version, true);
    const input = headless();
    const go = createActionMap(input).action('go', { bindings: ['KeyW'] });
    input.replay(bytes);
    input.beginFrame();
    assert.equal(go.pressed, true);
    assert.equal(input.stats.replayMismatches, version === 1 ? 0 : 1);
  }
});

test('hand-written scripts replay; live events are ignored meanwhile; loop and end', () => {
  const s = new InputScript();
  s.frame(1000).focus().resize(800, 600).keyDown('KeyW');
  s.frame(1016);
  s.frame(1033).keyTap('Space').pointerDown(3, 50, 60, { type: 'touch' });
  s.frame(1050).pointerMove(3, 70, 60, { type: 'touch', buttons: 1 }).pad(0, [0, 0, 0, 0], [1]);
  s.frame(1066).keyUp('KeyW').pointerUp(3, 70, 60, { type: 'touch' }).pad(0, [0, 0, 0, 0], [0]);
  const bytes = s.finish();
  const r = rig();
  const input = r.input;
  const map = createActionMap(input);
  const jump = map.action('jump');
  jump.bind('Space'); jump.bind('PadA');
  let ended = 0;
  input.replay(bytes, { onEnd: () => ended++ });
  const log: string[] = [];
  for (let f = 0; f < 5; f++) {
    r.key('keydown', 'KeyZ'); // live input, ignored
    r.frame();
    log.push(`${input.time} W${+input.keyboard.held('KeyW')} J${+jump.held} T${input.stats.touches}`);
  }
  // Space tapped at 1033, pad A held at 1050: one continuous activation of jump.
  assert.deepEqual(log, ['1000 W1 J0 T0', '1016 W1 J0 T0', '1033 W1 J1 T1', '1050 W1 J1 T1', '1066 W0 J0 T0']);
  assert.ok(input.stats.ignored >= 5);
  assert.equal(input.keyboard.rawHeld('KeyZ'), false);
  r.frame();
  assert.equal(ended, 1);
  assert.equal(input.replaying, false);
  // Looping replays repeat the same frames.
  const loop = headless();
  loop.replay(bytes, { loop: true });
  const times: number[] = [];
  for (let f = 0; f < 7; f++) { loop.beginFrame(0); times.push(loop.time); }
  assert.deepEqual(times, [1000, 1016, 1033, 1050, 1066, 1000, 1016]);
});

test('a full recorder stops cleanly and says so', () => {
  const r = rig();
  const rec = createRecorder(256);
  r.input.record(rec);
  for (let f = 0; f < 50; f++) { r.ptr('pointermove', 1, f, f); r.frame(); }
  assert.equal(rec.full, true);
  assert.equal(r.input.stats.recordFull, true);
  const input = headless();
  input.replay(recordingBytes(rec).slice());
  for (let f = 0; f < 60; f++) input.beginFrame(0);
  assert.equal(input.stats.replayMismatches, 0, 'what was recorded replays');
});

test('mid-run replay derives the first delta from the prelude on fresh, live and looped input', () => {
  const live = headless(), rec = createRecorder();
  live.beginFrame(400);
  live.record(rec);
  live.beginFrame(416);
  live.beginFrame(440);
  live.stopRecording();
  for (const prior of [false, true]) {
    const play = headless();
    if (prior) play.beginFrame(8000);
    play.replay(recordingBytes(rec).slice(), { loop: true });
    for (const dt of [0.016, 0.024, 0.016, 0.024]) {
      play.beginFrame(9999);
      assert.equal(play.dt, dt);
    }
  }
});

test('replay distinguishes a first frame at zero from the absence of a previous frame', () => {
  for (const started of [false, true]) {
    const input = headless(), rec = createRecorder();
    if (started) input.beginFrame(0);
    input.record(rec);
    input.beginFrame(20);
    const dt = input.dt;
    assert.equal(dt, started ? 0.02 : 0);
    input.stopRecording();
    input.beginFrame(1000);
    input.replay(recordingBytes(rec).slice(), { loop: true });
    for (let i = 0; i < 2; i++) {
      input.beginFrame(0);
      assert.equal(input.dt, dt);
    }
  }
});
