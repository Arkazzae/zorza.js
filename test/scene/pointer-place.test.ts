// Pointers on a canvas that a transform or zoom scales or turns: the controls and the gizmo work in the canvas's own
// pixels, on the canvas itself and on a child of an element.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArcball, createFlight, createMapControls } from '../../src/scene/controls.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import { at, locate } from '../../src/scene/pointer-place.ts';
import { createCamera, updateCamera } from '../../src/scene-contract/camera.ts';
import { FakeCanvas } from './fake-canvas.ts';

/** How a page shows the canvas: the client position of its pixel (x, y). */
type Shown = (x: number, y: number) => [number, number];
const PLAIN: Shown = (x, y) => [x, y];
const HALF: Shown = (x, y) => [x / 2 + 40, y / 2 + 30];
/** A quarter turn, as a game held sideways on a phone is shown. */
const TURNED: Shown = (x, y) => [600 - y, x];

test('locate: an event on the element reads offsetX; one on a child is taken back through the scale', () => {
  const element = {
    clientWidth: 790, clientHeight: 590, offsetWidth: 800, offsetHeight: 600, clientLeft: 5, clientTop: 5,
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 300 }),
  };
  const event = (more: object): MouseEvent => more as MouseEvent;
  locate(event({ target: element, offsetX: 12, offsetY: 34, clientX: 999, clientY: 999 }), element);
  assert.deepEqual(at, [12, 34]);
  // Half size: client (150, 80) is 100 and 60 canvas pixels from the border's corner, 95 and 55 inside the border.
  locate(event({ target: {}, offsetX: 1, offsetY: 2, clientX: 150, clientY: 80 }), element);
  assert.deepEqual(at, [95, 55]);
});

const CONTROLS = { orbit: createOrbit, map: createMapControls, arcball: createArcball } as const;

/** What a left drag, then a pinch of two fingers, leave of the camera when the page shows the canvas as `shown` does. */
function gestures(kind: keyof typeof CONTROLS | 'flight', shown: Shown): number[] {
  const camera = createCamera({ position: [3, 8, 12], target: [0, 0, 0] });
  updateCamera(camera, 800 / 600);
  const canvas = new FakeCanvas();
  const make = kind === 'flight' ? createFlight : CONTROLS[kind];
  const control = make(camera, canvas.element) as unknown as { update(dt: number): void; dispose?(): void };
  let time = 0;
  const send = (type: string, pointerId: number, x: number, y: number, pointerType: string): void => {
    const [clientX, clientY] = shown(x, y);
    canvas.dispatch(type, { target: canvas.element, offsetX: x, offsetY: y, clientX, clientY, pointerId, pointerType, button: 0, timeStamp: (time += 16) });
  };
  send('pointerdown', 1, 300, 300, 'mouse');
  send('pointermove', 1, 360, 330, 'mouse');
  send('pointerup', 1, 360, 330, 'mouse');
  send('pointerdown', 2, 300, 300, 'touch');
  send('pointerdown', 3, 500, 300, 'touch');
  send('pointermove', 2, 280, 290, 'touch');
  send('pointermove', 3, 540, 320, 'touch');
  send('pointerup', 3, 540, 320, 'touch');
  send('pointerup', 2, 280, 290, 'touch');
  control.update(0.016);
  updateCamera(camera, 800 / 600);
  return [...camera.position, ...camera.target];
}

for (const kind of ['orbit', 'map', 'arcball', 'flight'] as const) {
  test(`${kind}: a drag and a pinch do the same on a scaled and a turned canvas as on a plain one`, () => {
    const plain = gestures(kind, PLAIN);
    for (const shown of [HALF, TURNED]) {
      gestures(kind, shown).forEach((v, i) => assert.ok(Math.abs(v - plain[i]) < 1e-6, `${v} against ${plain[i]} at ${i}`));
    }
  });
}
