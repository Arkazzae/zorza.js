// No allocation in beginFrame() and queries: the JS heap must not grow while
// many frames run with steady input. The test enables gc itself, so plain
// `node --test` runs it (it never skips). Growth is measured without a
// collection in between, so short-lived garbage shows up too.
//
// The harness itself must not allocate either: V8 boxes a double held in a
// packed-double array or computed in a register when it is passed to a function
// that is not inlined, so frame times come from an array of tagged numbers (a
// browser hands requestAnimationFrame callbacks an already boxed timestamp).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import {
  EV_KEY_DOWN, EV_KEY_UP, EV_PTR_DOWN, EV_PTR_MOVE, EV_PTR_SAMPLE, EV_PTR_UP, EV_WHEEL, Key, MOD_KNOWN, P_BUTTONS, P_MOVE_X, P_TYPE,
  P_X, P_Y, PAD_A, POINTER_FIELDS, POINTER_TOUCH, addBox, addSphere, createActionMap, createDrag, createGestures, createHit, createHover,
  createLook, createPickList, createTouchControls, pick, rayFromPointer, type Input,
} from '../../src/input/index.ts';
import { push } from '../../src/input/queue.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { FakeGamepad, rig } from './fake-dom.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** Frame times as tagged (boxed) numbers. */
const TIMES: number[] = [{} as unknown as number];
TIMES.length = 0;
for (let i = 0; i < 230000; i++) TIMES.push(1000.25 + i * 16.67);

/** Steady input injected straight into the queue (the DOM listener path allocates event objects in any browser). */
function inject(input: Input, f: number, t: number): void {
  const q = input.queue, s = q.scratch;
  s.fill(0);
  switch (f % 8) {
    case 0: s[2] = MOD_KNOWN; push(q, EV_KEY_DOWN, Key.KeyW, t, 4); break;
    case 3: s[0] = MOD_KNOWN; push(q, EV_KEY_UP, Key.KeyW, t, 1); break;
    case 4: s[2] = MOD_KNOWN; push(q, EV_KEY_DOWN, Key.Space, t, 4); s.fill(0); s[0] = MOD_KNOWN; push(q, EV_KEY_UP, Key.Space, t, 1); break;
    case 5: s[1] = 100; push(q, EV_WHEEL, 0, t, 4); break;
  }
  // A mouse drag and a touch on the virtual stick, with coalesced samples.
  const phase = f % 60;
  s.fill(0);
  s[P_X] = 300 + (f % 40); s[P_Y] = 200; s[P_MOVE_X] = 1;
  s[P_BUTTONS] = phase < 30 ? 1 : 0;
  push(q, phase === 0 ? EV_PTR_DOWN : phase === 30 ? EV_PTR_UP : EV_PTR_MOVE, 1, t, POINTER_FIELDS);
  s.fill(0); s[0] = 150 + (f % 20); s[1] = 470; s[2] = 0.5;
  push(q, EV_PTR_SAMPLE, 7, t, 3);
  s.fill(0);
  s[P_TYPE] = POINTER_TOUCH; s[P_X] = 160 + (f % 20); s[P_Y] = 470; s[P_BUTTONS] = phase < 50 ? 1 : 0;
  push(q, phase === 0 ? EV_PTR_DOWN : phase === 50 ? EV_PTR_UP : EV_PTR_MOVE, 7, t, POINTER_FIELDS);
}

test('beginFrame, processors and queries allocate nothing per frame', t => {
  const r = rig();
  const input = r.input;
  const tc = createTouchControls(input);
  tc.stick('move', { x: 0.2, y: 0.8, radius: 50 });
  tc.button('jump', { x: 0.9, y: 0.8 });
  const map = createActionMap(input);
  const play = map.context('gameplay');
  const menu = map.context('menu', { priority: 5, exclusive: true, enabled: false });
  const move = map.action('move', { kind: 'axis2', context: play });
  const jump = map.action('jump', { context: play });
  const use = map.action('use', { context: play, interaction: 'tap' });
  const zoom = map.action('zoom', { kind: 'axis', context: play });
  const ok = map.action('ok', { context: menu });
  map.bind(move, '2d(KeyW,KeyS,KeyA,KeyD)'); map.bind(move, 'Touch:move'); map.bind(move, 'PadLStick');
  map.bind(jump, 'Space'); map.bind(jump, 'Touch:jump'); map.bind(jump, 'PadA'); map.bind(jump, 'Control+KeyJ');
  map.bind(use, 'KeyE'); map.bind(zoom, 'WheelY'); map.bind(ok, 'Enter');
  const look = createLook(input);
  const gestures = createGestures(input);
  const list = createPickList(16);
  for (let i = 0; i < 8; i++) addBox(list, i, i - 4, 0, -0.5, i - 3.5, 0.3, 0.5);
  addSphere(list, 99, 0, 1, 0, 0.5);
  const hover = createHover(input, list);
  const drag = createDrag(input, list);
  const cam = createCamera();
  lookAt(cam, 0, 4, 6, 0, 0, 0);
  updateCamera(cam, 800 / 600);
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  const rayBuf = new Float32Array(6);
  const hit = createHit();
  const sinks = new Float64Array(1);
  const frame = (f: number): void => {
    inject(input, f, TIMES[f]);
    gp.axes[0] = (f % 10) / 10; gp.buttons[PAD_A].pressed = f % 4 < 2; gp.buttons[PAD_A].value = f % 4 < 2 ? 1 : 0;
    input.beginFrame(TIMES[f + 1]);
    if (f % 100 === 0) map.enable(menu, (f / 100) % 2 === 1);
    hover.update(cam.invViewProj);
    drag.update(cam.invViewProj);
    if (rayFromPointer(rayBuf, input, input.pointers.mouse, cam.invViewProj)) sinks[0] += pick(list, rayBuf, hit);
    sinks[0] += map.x(move) + map.y(move) + (map.pressed(jump) ? 1 : 0) + (map.tapped(use) ? 1 : 0) + map.value(zoom) + map.heldTime(jump);
    sinks[0] += look.yaw + look.pitch + gestures.dragDX + gestures.zoom + input.mouse.x + input.pads.stickX(-1, 0);
    sinks[0] += (input.keyboard.held(Key.KeyW) ? 1 : 0) + (input.keyboard.pressed(Key.Space) ? 1 : 0) + input.stats.events + input.stateHash();
  };
  for (let f = 0; f < 20000; f++) frame(f + 205000);   // warm up: compile, settle the JIT
  gc(); gc();
  const before = process.memoryUsage().heapUsed;
  const frames = 200000;
  for (let f = 0; f < frames; f++) frame(f);
  const after = process.memoryUsage().heapUsed;
  const perFrame = (after - before) / frames;
  t.diagnostic(`heap growth ${after - before} B over ${frames} frames = ${perFrame.toFixed(3)} B/frame`);
  assert.ok(sinks[0] !== 0);
  // One boxed number per frame would be 12–16 B/frame; an empty loop measures about 1.5
  // (JIT and runtime noise amortised over the run), so 8 B/frame has margin both ways.
  assert.ok(perFrame < 8, `heap grew ${after - before} bytes over ${frames} frames (${perFrame.toFixed(2)} B/frame)`);
  // And nothing is retained.
  gc(); gc();
  const retained = process.memoryUsage().heapUsed - before;
  t.diagnostic(`retained after gc: ${retained} B`);
  assert.ok(retained < 256 * 1024, `retained ${retained} bytes`);
  assert.ok(input.stats.coalescedTotal > 0 && input.stats.eventsTotal > frames);
  assert.equal(input.stats.dropped, 0);
});
