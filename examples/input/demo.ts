// The sample setup the input page shows: a mapping with several contexts,
// the look helper, touch controls, gestures and a small picking scene. The
// page builds it on the live input; the scripted checks build the same setup
// on headless inputs to verify record → replay determinism.

import {
  addBox, addPlane, addSphere, createActionMap, createDrag, createGestures, createHover, createLook,
  createPickList, createTouchControls, setBox, type Action, type ActionContext, type ActionMap, type Drag, type Gestures, type Hover,
  type Input, type Look, type PickList, type TouchControls,
} from '../../src/input/index.ts';
import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';

export interface Demo {
  input: Input;
  map: ActionMap;
  look: Look;
  touch: TouchControls;
  gestures: Gestures;
  list: PickList;
  hover: Hover;
  drag: Drag;
  camera: Camera;
  /** Box centres on the ground (x, z) and their size, for drawing and dragging. */
  boxes: Float32Array;
  play: ActionContext;
  menu: ActionContext;
  a: {
    move: Action; jump: Action; fire: Action; interact: Action; reload: Action; dash: Action; zoom: Action; save: Action;
    pause: Action; confirm: Action; back: Action;
  };
  /** Cumulative edge counters (polling from outside cannot see one-frame states). */
  counts: Record<string, number>;
  /** Runs after input.beginFrame(): picking, dragging, context switching, counters. */
  update(): void;
  /** Everything a run is judged on, for record → replay comparisons. */
  sample(): number[];
}

export const BOX_HALF = 0.35, BOX_HEIGHT = 0.08;
const DRAG_STATES: readonly Drag['state'][] = ['idle', 'pressed', 'dragging'];

export function createDemo(input: Input, options: { lockOnClick?: boolean } = {}): Demo {
  const touch = createTouchControls(input);
  touch.stick('move', { x: 0.12, y: 0.82, radius: 56 });
  touch.button('jump', { x: 0.9, y: 0.84, radius: 38, label: 'Jump' });

  const map = createActionMap(input);
  const play = map.context('play');
  const menu = map.context('menu', { priority: 10, exclusive: true, enabled: false });
  const a = {
    move: map.action('move', { kind: 'axis2', context: play }),
    jump: map.action('jump', { context: play }),
    fire: map.action('fire', { context: play }),
    interact: map.action('interact', { context: play, interaction: 'tap' }),
    reload: map.action('reload', { context: play, interaction: 'hold', holdTime: 0.5 }),
    dash: map.action('dash', { context: play, interaction: 'doubleTap' }),
    zoom: map.action('zoom', { kind: 'axis', context: play }),
    save: map.action('save', { context: play }),
    pause: map.action('pause', { context: play }),
    confirm: map.action('confirm', { context: menu }),
    back: map.action('back', { context: menu }),
  };
  a.move.bind('2d(KeyW,KeyS,KeyA,KeyD)');
  a.move.bind('2d(ArrowUp,ArrowDown,ArrowLeft,ArrowRight)');
  a.move.bind('PadLStick');
  a.move.bind('Touch:move');
  a.jump.bind('Space'); a.jump.bind('PadA'); a.jump.bind('Touch:jump');
  a.fire.bind('KeyF'); a.fire.bind('PadRT');
  a.interact.bind('KeyE'); a.interact.bind('PadX');
  a.reload.bind('KeyR'); a.reload.bind('PadY');
  a.dash.bind('ShiftLeft');
  a.zoom.bind('WheelY'); a.zoom.bind('1d(Minus,Equal)');
  a.save.bind('Control+KeyS');
  a.pause.bind('Escape'); a.pause.bind('PadStart');
  a.confirm.bind('Enter'); a.confirm.bind('Space'); a.confirm.bind('PadA');
  a.back.bind('Escape'); a.back.bind('PadB');

  // Right-button drag (or a lock) turns the view; the left button picks and drags.
  const look = createLook(input, { lockOnClick: options.lockOnClick ?? false, dragButtons: ['right'], touchZone: [0.35, 0, 0.75, 0.7] });
  const gestures = createGestures(input, { pointerTypes: ['mouse', 'pen', 'touch'] });

  const list = createPickList(16);
  addPlane(list, 0, 0, 1, 0, 0, 2);                     // the ground, layer 2 (hover only)
  const boxes = new Float32Array([-1.4, 0, 0, 0.2, 1.4, -0.3]);
  for (let i = 0; i < 3; i++) {
    const x = boxes[i * 2], z = boxes[i * 2 + 1];
    addBox(list, 10 + i, x - BOX_HALF, 0, z - BOX_HALF * 1.4, x + BOX_HALF, BOX_HEIGHT, z + BOX_HALF * 1.4, 1);
  }
  addSphere(list, 20, -0.6, 0.25, 1.2, 0.25, 1);
  addSphere(list, 21, 0.8, 0.25, 1.3, 0.25, 1);
  const hover = createHover(input, list);
  const drag = createDrag(input, list);
  const camera = createCamera((50 * Math.PI) / 180, 0.1);
  lookAt(camera, 0, 5.5, 6.5, 0, 0, 0.4);

  const counts: Record<string, number> = {};
  const names = Object.keys(a) as (keyof typeof a)[];
  for (const n of names) { counts[n + 'Pressed'] = 0; counts[n + 'Released'] = 0; }
  counts.tap = 0; counts.doubleTap = 0; counts.longPress = 0; counts.dragStart = 0; counts.pinchStart = 0;
  counts.dropped = 0; counts.clicked = 0; counts.cancelled = 0; counts.keyPresses = 0; counts.lockLost = 0;
  let grabX = 0, grabZ = 0, prevState: Drag['state'] = 'idle';

  const demo: Demo = {
    input, map, look, touch, gestures, list, hover, drag, camera, boxes, play, menu, a, counts,
    update() {
      updateCamera(camera, input.width > 0 && input.height > 0 ? input.width / input.height : 1);
      hover.update(camera.invViewProj, 1);
      drag.update(camera.invViewProj, 1);
      const b = drag.id - 10;
      if (b >= 0 && b < 3) {
        // Remember where the box was when it was grabbed; the drag reports offsets from there.
        if (prevState === 'idle' && drag.state !== 'idle') { grabX = boxes[b * 2]; grabZ = boxes[b * 2 + 1]; }
        if (drag.moved || drag.cancelled) {
          const x = grabX + drag.offset[0], z = grabZ + drag.offset[2];
          boxes[b * 2] = x; boxes[b * 2 + 1] = z;
          setBox(list, 1 + b, x - BOX_HALF, 0, z - BOX_HALF * 1.4, x + BOX_HALF, BOX_HEIGHT, z + BOX_HALF * 1.4);
        }
      }
      prevState = drag.state;
      // B rebinds jump's first binding to the next key, as the Rebind button does.
      if (input.keyboard.pressed('KeyB')) a.jump.capture(0, { policy: 'swap' });
      // The game opens and closes its menu.
      if (a.pause.pressed) menu.enabled = true;
      else if (a.back.pressed || a.confirm.pressed) menu.enabled = false;
      for (const n of names) {
        if (a[n].pressed) counts[n + 'Pressed']++;
        if (a[n].released) counts[n + 'Released']++;
      }
      if (gestures.tap) counts.tap++;
      if (gestures.doubleTap) counts.doubleTap++;
      if (gestures.longPress) counts.longPress++;
      if (gestures.dragStart) counts.dragStart++;
      if (gestures.pinchStart) counts.pinchStart++;
      if (drag.dropped) counts.dropped++;
      if (drag.clicked) counts.clicked++;
      if (drag.cancelled) counts.cancelled++;
      if (look.lockLost) counts.lockLost++;
      counts.keyPresses += input.keyboard.state.presses;
    },
    sample() {
      const out = [input.stateHash(), look.yaw, look.pitch, gestures.scale, gestures.rotation, hover.id, DRAG_STATES.indexOf(drag.state), drag.position[0], drag.position[2]];
      for (const n of names) { const e = a[n]; out.push(e.x, e.y, (e.pressed ? 1 : 0) | (e.released ? 2 : 0) | (e.tapped ? 4 : 0) | (e.doubleTapped ? 8 : 0) | (e.longPressed ? 16 : 0)); }
      for (let i = 0; i < boxes.length; i++) out.push(boxes[i]);
      return out;
    },
  };
  return demo;
}
