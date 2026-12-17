// No allocation per frame: alloc-probe.ts runs the full frame, the guide's loop and the gamepad reads in processes of their own, under each
// inlining flag set, and samples every allocation site (test/allocations/exact-heap.ts). This file adds that nothing
// is retained: after many frames and a collection the heap is back where it was.
//
// The harness itself must not allocate either: V8 boxes a double held in a
// packed-double array or computed in a register when it is passed to a function
// that is not inlined, so frame times come from an array of tagged numbers (a
// browser hands requestAnimationFrame callbacks an already boxed timestamp).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { addBox, addSphere, createActionMap, createDrag, createGestures, createHit, createHover, createLook, createPickList, createTouchControls, pick, rayFromPointer, type Input } from '../../src/input/index.ts';
import { EV_KEY_DOWN, EV_KEY_UP, EV_PTR_DOWN, EV_PTR_MOVE, EV_PTR_SAMPLE, EV_PTR_UP, EV_WHEEL, Key, MOD_KNOWN, P_BUTTONS, P_MOVE_X, P_TYPE, P_X, P_Y, PAD_A, POINTER_FIELDS, POINTER_TOUCH } from '../../src/input/raw.ts';
import { push } from '../../src/input/queue.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { FakeGamepad, rig } from './fake-dom.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** Frame times as tagged (boxed) numbers. */
const TIMES: number[] = [{} as unknown as number];
TIMES.length = 0;
for (let i = 0; i < 70000; i++) TIMES.push(1000.25 + i * 16.67);

/** Steady input injected straight into the queue, every branch once in 16 frames as in alloc-probe.ts. */
function inject(input: Input, f: number, t: number): void {
  const q = input.queue, s = q.scratch, p = f % 16;
  s.fill(0);
  switch (p) {
    case 0: s[2] = MOD_KNOWN; push(q, EV_KEY_DOWN, Key.KeyW, t, 4); break;
    case 3: s[0] = MOD_KNOWN; push(q, EV_KEY_UP, Key.KeyW, t, 1); break;
    case 4: s[2] = MOD_KNOWN; push(q, EV_KEY_DOWN, Key.Space, t, 4); s.fill(0); s[0] = MOD_KNOWN; push(q, EV_KEY_UP, Key.Space, t, 1); break;
    case 5: s[1] = 100; push(q, EV_WHEEL, 0, t, 4); break;
  }
  s.fill(0);
  s[P_X] = 300 + p; s[P_Y] = 200; s[P_MOVE_X] = 1;
  s[P_BUTTONS] = p < 8 ? 1 : 0;
  push(q, p === 0 ? EV_PTR_DOWN : p === 8 ? EV_PTR_UP : EV_PTR_MOVE, 1, t, POINTER_FIELDS);
  s.fill(0); s[0] = 150 + p; s[1] = 470; s[2] = 0.5;
  push(q, EV_PTR_SAMPLE, 7, t, 3);
  s.fill(0);
  s[P_TYPE] = POINTER_TOUCH; s[P_X] = 160 + p; s[P_Y] = 470; s[P_BUTTONS] = p < 12 ? 1 : 0;
  push(q, p === 0 ? EV_PTR_DOWN : p === 12 ? EV_PTR_UP : EV_PTR_MOVE, 7, t, POINTER_FIELDS);
}

test('beginFrame, the processors and the reads allocate nothing per frame, under each inlining flag set', async () => {
  const outputs = await checkAllocationProbe(new URL('./alloc-probe.ts', import.meta.url));
  outputs.forEach((output, i) => {
    const names = ['the guide loop after maps of other shapes', 'the full frame after maps and looks of other shapes'];
    if (i === 0) names.push('the gamepad reads, one gamepad and any gamepad'); // default inlining: the reads run
    for (const name of names) assert.match(output, new RegExp(`"name":"${name}","sampledBytes":0,`));
  });
});

test('nothing is retained after many frames of the full loop', t => {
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
  move.bind('2d(KeyW,KeyS,KeyA,KeyD)'); move.bind('Touch:move'); move.bind('PadLStick');
  jump.bind('Space'); jump.bind('Touch:jump'); jump.bind('PadA'); jump.bind('Control+KeyJ');
  use.bind('KeyE'); zoom.bind('WheelY'); ok.bind('Enter');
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
    const p = f % 16;
    gp.axes[0] = p / 16; gp.buttons[PAD_A].pressed = p < 8; gp.buttons[PAD_A].value = p < 8 ? 1 : 0;
    input.beginFrame(TIMES[f + 1]);
    if (p === 6) menu.enabled = true;
    else if (p === 10) menu.enabled = false;
    hover.update(cam.invViewProj);
    drag.update(cam.invViewProj);
    if (rayFromPointer(rayBuf, input, input.pointers.mouse, cam.invViewProj)) sinks[0] += pick(list, rayBuf, hit);
    sinks[0] += move.x + move.y + (jump.pressed ? 1 : 0) + (use.tapped ? 1 : 0) + zoom.value + jump.heldTime;
    sinks[0] += look.yaw + look.pitch + gestures.dragDX + gestures.zoom + input.mouse.x + input.pads.stickX('left');
    sinks[0] += (input.keyboard.held('KeyW') ? 1 : 0) + (input.keyboard.pressed('Space') ? 1 : 0) + input.stats.events + input.stateHash();
  };
  for (let f = 0; f < 5000; f++) frame(f + 60000);   // warm up: compile, settle the JIT
  gc(); gc();
  const before = process.memoryUsage().heapUsed;
  const frames = 50000;
  for (let f = 0; f < frames; f++) frame(f);
  assert.ok(sinks[0] !== 0);
  // And nothing is retained.
  gc(); gc();
  const retained = process.memoryUsage().heapUsed - before;
  t.diagnostic(`retained after gc: ${retained} B`);
  assert.ok(retained < 256 * 1024, `retained ${retained} bytes`);
  assert.ok(input.stats.coalescedTotal > 0 && input.stats.eventsTotal > frames);
  assert.equal(input.stats.dropped, 0);
});

