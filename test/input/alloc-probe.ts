// Run by alloc.test.ts in processes of its own, under each inlining flag set (test/allocations/flag-sets.ts): a frame
// of input allocates nothing. beginFrame() and the processors (touch controls, the action map with its contexts, look,
// gestures, hover, drag and pick) run under every set. The reads of actions and devices run under default inlining
// only, unless `--reads-all` is given: a getter that returns a fraction and is not inlined returns a boxed number,
// which is V8's rule for any call, and the 0.7.2 form `map.x(move)` had it too.
//
// The harness must not box either: frame times are whole milliseconds (small integers, which V8 never boxes), and the
// injected clock returns one, so beginFrame() reads no platform clock (Node's performance.now() allocates its result).
import { createActionMap, createDrag, createGestures, createHit, createHover, createInput, createLook, createPickList, createTouchControls, addBox, addSphere, pick, rayFromPointer, type Input } from '../../src/input/index.ts';
import { EV_KEY_DOWN, EV_KEY_UP, EV_PTR_DOWN, EV_PTR_MOVE, EV_PTR_SAMPLE, EV_PTR_UP, EV_WHEEL, Key, MOD_KNOWN, P_BUTTONS, P_MOVE_X, P_TYPE, P_X, P_Y, PAD_A, POINTER_FIELDS, POINTER_TOUCH } from '../../src/input/raw.ts';
import { push } from '../../src/input/queue.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { FakeGamepad, rig } from './fake-dom.ts';

// `--sites` skips the global heap check and goes straight to sampling, which names the allocation sites.
const observer = process.argv.includes('--sites') ? null : 0.01;
// Frames a window: the full frame takes some 5 µs, so 100,000 fit several windows in the 3 s the loop has to settle,
// while the 656 B each window measures of the measuring itself stay under the limit of 0.01 B a frame.
const FRAMES = 100_000;
const reads = process.argv.includes('--reads-all') || !process.execArgv.some(a => a.startsWith('--max-inlined-bytecode-size'));

/**
 * Steady input straight into the queue (the DOM listener path allocates event objects in any browser). Every branch
 * comes round once in 16 frames, key down and up, wheel, pointer down, move, sample and up, so V8 sees all of them
 * early and the loop settles: a branch first taken after thousands of frames brings V8 back to the code late. With
 * periods of 8 to 100 frames, applyEvents was charged 2,904 B in 13 objects of 16 to 960 B over 200,000 frames and
 * 0 B over the next 400,000 in the same process: V8 made them once, not a frame.
 */
function inject(input: Input, f: number, t: number): void {
  const q = input.queue, s = q.scratch, p = f % 16;
  s.fill(0);
  switch (p) {
    case 0: s[2] = MOD_KNOWN; push(q, EV_KEY_DOWN, Key.KeyW, t, 4); break;
    case 3: s[0] = MOD_KNOWN; push(q, EV_KEY_UP, Key.KeyW, t, 1); break;
    case 4: s[2] = MOD_KNOWN; push(q, EV_KEY_DOWN, Key.Space, t, 4); s.fill(0); s[0] = MOD_KNOWN; push(q, EV_KEY_UP, Key.Space, t, 1); break;
    case 5: s[1] = 100; push(q, EV_WHEEL, 0, t, 4); break;
  }
  // A mouse drag and a touch on the virtual stick, with coalesced samples.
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

/** The full frame of a game: touch controls, contexts, look, gestures, hover, drag and pick. */
function fullFrame(): (n: number) => void {
  const r = rig({ timing: false });
  const input = r.input;
  const tc = createTouchControls(input);
  tc.stick('move', { x: 0.2, y: 0.8, radius: 50 });
  tc.button('jump', { x: 0.9, y: 0.8 });
  const map = createActionMap(input);
  const play = map.context('gameplay');
  const menu = map.context('menu', { priority: 5, exclusive: true, enabled: false });
  const move = map.action('move', { kind: 'axis2', context: play, bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', 'Touch:move', 'PadLStick'] });
  const jump = map.action('jump', { context: play, bindings: ['Space', 'Touch:jump', 'PadA', 'Control+KeyJ'] });
  const use = map.action('use', { context: play, interaction: 'tap', bindings: ['KeyE'] });
  const zoom = map.action('zoom', { kind: 'axis', context: play, bindings: ['WheelY'] });
  map.action('ok', { context: menu, bindings: ['Enter'] });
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
  let f = 0;
  return n => {
    for (let k = 0; k < n; k++, f++) {
      const t = 1000 + f * 17;
      inject(input, f, t);
      const p = f % 16;
      gp.axes[0] = p / 16; gp.buttons[PAD_A].pressed = p < 8; gp.buttons[PAD_A].value = p < 8 ? 1 : 0;
      input.beginFrame(t + 17);
      if (p === 6) menu.enabled = true;
      else if (p === 10) menu.enabled = false;
      hover.update(cam.invViewProj);
      drag.update(cam.invViewProj);
      if (rayFromPointer(rayBuf, input, input.pointers.mouse, cam.invViewProj)) sinks[0] += pick(list, rayBuf, hit);
      if (reads) game();
    }
  };
  // The game's own update, a function of its own as in a game: inlined into the loop above, the plumbing would use up
  // V8's inlining budget before the reads and leave a read such as stickX a call that returns a boxed fraction.
  function game(): void {
    sinks[0] += move.x + move.y + (jump.pressed ? 1 : 0) + (use.tapped ? 1 : 0) + zoom.value + jump.heldTime;
    sinks[0] += look.yaw + look.pitch + gestures.dragDX + gestures.zoom + input.mouse.x + input.pads.stickX('left');
    sinks[0] += (input.keyboard.held('KeyW') ? 1 : 0) + (input.keyboard.pressed('Space') ? 1 : 0) + input.stats.events + input.stateHash();
  }
}

/** The guide's first program: beginFrame() reads its clock, the game reads two actions. */
function guideLoop(input: Input, clock: { t: number }): (n: number) => void {
  const map = createActionMap(input);
  const move = map.action('move', { kind: 'axis2', bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', '2d(ArrowUp,ArrowDown,ArrowLeft,ArrowRight)', 'PadLStick'] });
  const jump = map.action('jump', { bindings: ['Space', 'PadA'] });
  const pos = new Float64Array(2);
  const q = input.queue;
  let f = 0;
  return n => {
    for (let k = 0; k < n; k++, f++) {
      const s = q.scratch;
      s.fill(0);
      const p = f % 16;
      if (p === 0 || p === 4) { s[2] = MOD_KNOWN; push(q, EV_KEY_DOWN, p === 0 ? Key.KeyW : Key.Space, clock.t, 4); }
      else if (p === 8 || p === 12) { s[0] = MOD_KNOWN; push(q, EV_KEY_UP, p === 8 ? Key.KeyW : Key.Space, clock.t, 1); }
      clock.t += 17;
      input.beginFrame();
      if (reads) {
        pos[0] += move.x * 4 * input.dt;
        pos[1] -= move.y * 4 * input.dt;
        if (jump.pressed) pos[0] += 1;
      }
    }
  };
}

/**
 * The gamepad readers that are functions and return fractions, with one gamepad named and with any gamepad: stickX,
 * stickY, axis and button. They run under default inlining only (a call V8 does not inline boxes a fraction). Look and
 * Gestures hand their fractions (yaw, pitch, dragDX, scale, rotation) out as plain fields, with no call to box them.
 */
function padReads(): (n: number) => void {
  const r = rig({ timing: false });
  const input = r.input, pads = input.pads;
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  const sinks = new Float64Array(1);
  let f = 0;
  return n => {
    for (let k = 0; k < n; k++, f++) {
      const p = f % 16;
      gp.axes[0] = p / 16; gp.axes[1] = -p / 16; gp.axes[2] = (15 - p) / 16; gp.axes[3] = p / 8 - 1;
      gp.buttons[7].value = p / 16; gp.buttons[7].pressed = p > 8;
      input.beginFrame(1000 + f * 17);
      read();
    }
  };
  function read(): void {
    sinks[0] += pads.stickX('left') + pads.stickY('left') + pads.stickX('right', 0) + pads.stickY('right', 0);
    sinks[0] += pads.axis('LX') + pads.axis('RY', 0) + pads.button('RT') + pads.button('RT', 0);
  }
}

const headless = (clock: { t: number }): Input =>
  createInput({ element: null, window: null, document: null, navigator: null, resizeObserver: null, width: 800, height: 600, now: () => clock.t });

if (reads) await checkExactHeap('the gamepad reads, one gamepad and any gamepad', padReads(), FRAMES, observer);

// Maps of other shapes through the same code first: no bindings, one binding, each kind, with and without contexts.
// The action objects and the map's code are shared by every map, so what V8 learnt from them is what this loop gets.
{
  const c = { t: 1000 };
  const input = headless(c);
  const empty = createActionMap(input);
  empty.action('nothing');
  const one = createActionMap(input);
  one.action('fire', { bindings: ['MouseLeft'] });
  const kinds = createActionMap(input);
  kinds.action('steer', { kind: 'axis', bindings: ['1d(KeyA,KeyD)', 'PadLX'] });
  kinds.action('walk', { kind: 'axis2', bindings: ['PadRStick'] });
  kinds.action('shoot', { bindings: ['PadRT'] });
  const layered = createActionMap(input);
  const ui = layered.context('ui', { priority: 3, block: ['keyboard'] });
  const world = layered.context('world');
  layered.action('select', { context: ui, bindings: ['Enter'] });
  layered.action('run', { context: world, kind: 'axis', bindings: [{ s: 'PadLY', invert: true, deadZone: 0.2 }] });
  layered.action('crouch', { bindings: ['KeyC'] });
  guideLoop(input, c)(4_000);
}
// Looks of other options and on inputs of other shapes through the same code first, with a mouse drag, a touch and a
// stick moving.
{
  const r = rig({ timing: false });
  const gp = new FakeGamepad(0);
  r.nav.pads[0] = gp;
  r.win.dispatch('gamepadconnected', {});
  const looks = [
    createLook(r.input, { stick: null }), createLook(r.input, { drag: false, invertY: true }),
    createLook(r.input, { pointerLock: false, mouseSensitivity: 1, touchSensitivity: 2 }),
    createLook(r.input, { mouseSensitivity: 0.003, mouseAcceleration: 0.5, invertX: true }),
    createLook(r.input, { stick: 'left', pad: 0, touchZone: null, stickYawRate: 2, stickExponent: 1 }),
  ];
  // Inputs of other shapes too: without a page, and with a fixed step and CPU timing.
  const c = { t: 1000 };
  const others = [headless(c), rig({ fixedStep: true }).input];
  for (const input of others) looks.push(createLook(input, { mouseSensitivity: 2 }), createLook(input));
  for (let f = 0; f < 4_000; f++) {
    inject(r.input, f, 1000 + f * 17);
    gp.axes[2] = (f % 16) / 16; gp.axes[0] = (15 - f % 16) / 16;
    r.input.beginFrame(1000 + (f + 1) * 17);
    for (const input of others) { inject(input, f, c.t); c.t += 17; input.beginFrame(c.t); }
  }
  if (looks[0].yaw === looks[1].yaw && looks[2].yaw === looks[3].yaw) throw new Error('the looks did not turn');
}
const clock2 = { t: 1000 };
await checkExactHeap('the guide loop after maps of other shapes', guideLoop(headless(clock2), clock2), FRAMES, observer);
// With inlining disabled, V8 tiers up secondTouch in frames 400,001–500,000.
// Start this loop two windows earlier so even a runner that fits only the four
// mandatory windows can observe two clean windows after that compilation.
const runFullFrame = fullFrame();
runFullFrame(2 * FRAMES);
await checkExactHeap('the full frame after maps and looks of other shapes', runFullFrame, FRAMES, observer);
