// Positions and sizes are in the element's own CSS pixels, inside its border, however a transform or zoom scales it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig } from './fake-dom.ts';

const W = 800, H = 450, LEFT = 100, TOP = 50;

/** A rig on an element of W by H inside a border, scaled by the page, as the browser reports it. */
function placed(scale: number, border: number, padding = 0) {
  const r = rig();
  const width = W + 2 * border, height = H + 2 * border;
  r.el.rect = { left: LEFT, top: TOP, width: width * scale, height: height * scale };
  Object.assign(r.el, { clientWidth: W + 2 * padding, clientHeight: H + 2 * padding, offsetWidth: width + 2 * padding,
    offsetHeight: height + 2 * padding, clientLeft: border, clientTop: border });
  r.el.rect.width += 2 * padding * scale;
  r.el.rect.height += 2 * padding * scale;
  r.win.dispatch('resize');
  r.frame();
  /** The place in the page of the element's own pixel (x, y). */
  const page = (x: number, y: number) => ({ clientX: LEFT + (border + x) * scale, clientY: TOP + (border + y) * scale });
  return { ...r, frame: () => r.frame(), page };
}

const near = (a: number, b: number, what: string): void => assert.ok(Math.abs(a - b) < 1e-3, `${what}: ${a}, not ${b}`);

for (const [scale, border] of [[0.5, 0], [1.5, 0], [1, 1], [1, 10], [0.5, 10], [1.5, 1]]) {
  test(`mouse, touch and coalesced samples at scale ${scale} with a border of ${border} px`, () => {
    const r = placed(scale, border);
    assert.equal(r.input.width, W);
    assert.equal(r.input.height, H);
    const at = (x: number, y: number, pointerType: string) => ({ pointerType, ...r.page(x, y) });
    r.ptr('pointermove', 1, 0, 0, at(200, 100, 'mouse'));
    r.ptr('pointerdown', 7, 0, 0, at(400, 225, 'touch'));
    r.frame();
    near(r.input.mouse.x, 200, 'mouse x');
    near(r.input.mouse.y, 100, 'mouse y');
    near(r.input.mouse.ndcX, 200 / W * 2 - 1, 'ndc x');
    const p = r.input.pointers;
    const touch = p.id.indexOf(7);
    near(p.x[touch], 400, 'touch x');
    near(p.y[touch], 225, 'touch y');
    const coalesced = [r.page(410, 230), r.page(420, 240)].map(sample => ({ ...sample, timeStamp: 1 }));
    r.ptr('pointermove', 7, 0, 0, { ...at(420, 240, 'touch'), buttons: 1, getCoalescedEvents: () => coalesced });
    r.frame();
    near(p.samples.x[0], 410, 'sample x');
    near(p.samples.y[0], 230, 'sample y');
    near(p.x[touch], 420, 'touch x after');
  });
}

test('an element that is not scaled keeps the fraction of its rectangle, less the border', () => {
  const r = rig();
  r.el.rect = { left: 0, top: 0, width: 802.4, height: 452 };
  Object.assign(r.el, { clientWidth: 800, clientHeight: 450, offsetWidth: 802, offsetHeight: 452, clientLeft: 1, clientTop: 1 });
  r.win.dispatch('resize');
  r.frame();
  near(r.input.width, 800.4, 'width');
  r.ptr('pointermove', 1, 11, 21);
  r.frame();
  near(r.input.mouse.x, 10, 'mouse x');
  near(r.input.mouse.y, 20, 'mouse y');
});

test('padding counts as part of the element, and a hidden element has no size', () => {
  const r = placed(0.5, 1, 8);
  assert.equal(r.input.width, W + 16);
  r.el.rect = { left: 0, top: 0, width: 0, height: 0 };
  Object.assign(r.el, { clientWidth: 0, clientHeight: 0, offsetWidth: 0, offsetHeight: 0, clientLeft: 0, clientTop: 0 });
  r.win.dispatch('resize');
  r.frame();
  assert.equal(r.input.width, 0);
  assert.equal(r.input.height, 0);
});
