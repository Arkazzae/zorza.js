// The CSS 3D experiment's arithmetic and bookkeeping (examples/css-3d-experiment). Screen places are worked out by
// hand: a camera 5 m in front of the origin with a 90 degree field of view, or orthographic 10 m high, both over
// 800 × 400, puts 40 CSS pixels on a metre at the origin's depth. What a browser does with the matrices is checked by
// the experiment's page.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cssMatrix, matrixCss, placeMatrix } from '../../examples/css-3d-experiment/css-3d-math.ts';
import { createCss3dLayer } from '../../examples/css-3d-experiment/css-3d-layer.ts';
import { createCamera, lookAt, updateCamera, type CameraProjection } from '../../src/scene-contract/camera.ts';

function camera(projection: CameraProjection) {
  const c = createCamera({ projection, fovY: Math.PI / 2, height: 10, near: 0.1, far: 100 });
  lookAt(c, 0, 0, 5, 0, 0, 0);
  updateCamera(c, 2);
  return c;
}

/** Where the browser puts element pixel (u, v, z): the matrix applied, then divided by w. */
function onScreen(m: Float64Array, u: number, v: number, z = 0): { x: number; y: number; z: number; w: number } {
  const [x, y, d, w] = [0, 1, 2, 3].map((r) => m[r] * u + m[4 + r] * v + m[8 + r] * z + m[12 + r]);
  return { x: x / w, y: y / w, z: d / w, w };
}
const near = (actual: number, expected: number, within = 1e-4): void => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);

/** A 200 × 200 element with 1 cm to the pixel: 2 m square. */
function matrix(projection: CameraProjection, position: number[], quaternion = [0, 0, 0, 1], parent: Float64Array | null = null): Float64Array {
  const place = new Float64Array(16), out = new Float64Array(16);
  placeMatrix(place, position, quaternion, parent);
  cssMatrix(out, camera(projection).viewProj, place, 200, 200, 0.01, 800, 400, 1000);
  return out;
}

test('corners land where the camera puts them, perspective and orthographic', () => {
  for (const projection of ['perspective', 'orthographic'] as const) {
    const m = matrix(projection, [0, 0, 0]);
    for (const [u, v, x, y] of [[0, 0, 360, 160], [200, 0, 440, 160], [200, 200, 440, 240], [100, 100, 400, 200]]) {
      const p = onScreen(m, u, v);
      near(p.x, x); near(p.y, y);
    }
  }
});

test('depth: a turned element goes back in perspective, and nearer points have the larger z', () => {
  const half = Math.SQRT1_2;
  // A quarter turn about +Y: the element's right edge goes to z = −1, 6 m from the camera, its left edge to 4 m.
  const m = matrix('perspective', [0, 0, 0], [0, half, 0, half]);
  near(onScreen(m, 200, 0).y, 200 - 200 / 6);
  near(onScreen(m, 0, 0).y, 200 - 200 / 4);
  near(onScreen(m, 200, 0).x, 400);
  assert.ok(onScreen(m, 0, 0).z > onScreen(m, 200, 0).z);
  // CSS +z inside the element comes out of its front, towards the camera.
  const flat = matrix('perspective', [0, 0, 0]);
  near(onScreen(flat, 200, 100, 100).x, 400 + 200 * 1 / 4);
  assert.ok(onScreen(flat, 100, 100, 100).z > onScreen(flat, 100, 100).z);
});

test('a nested place turns and moves with its parent', () => {
  const half = Math.SQRT1_2, parent = new Float64Array(16), child = new Float64Array(16);
  placeMatrix(parent, [2, 0, 0], [0, 0, half, half], null);
  placeMatrix(child, [1, 0, 0], [0, 0, half, half], parent);
  // A metre along the parent's x, which points up; the two quarter turns make a half turn.
  [child[12], child[13], child[14]].forEach((v, i) => near(v, [2, 1, 0][i], 1e-12));
  [child[0], child[1], child[2]].forEach((v, i) => near(v, [-1, 0, 0][i], 1e-12));
  // A quaternion of any length turns the same way.
  const long = new Float64Array(16);
  placeMatrix(long, [2, 0, 0], [0, 0, 3, 3], null);
  long.forEach((v, i) => near(v, parent[i], 1e-12));
});

test('a point behind the camera has w below 0, and matrix3d holds the 16 numbers column by column', () => {
  assert.ok(onScreen(matrix('perspective', [0, 0, 6]), 100, 100).w < 0);
  const m = Float64Array.from({ length: 16 }, (_, i) => i + 0.5);
  m[3] = 1e-12;
  assert.equal(matrixCss(m), 'matrix3d(0.5,1.5,2.5,0,4.5,5.5,6.5,7.5,8.5,9.5,10.5,11.5,12.5,13.5,14.5,15.5)');
});

// The layer over plain objects in place of elements.
class Fake {
  style: Record<string, unknown> & { cssText?: string; getPropertyValue?: (name: string) => string } = {};
  children: Fake[] = [];
  parentNode: Fake | null = null;
  append(child: Fake): void { child.remove(); child.parentNode = this; this.children.push(child); }
  after(child: Fake): void { this.parentNode!.append(child); }
  before(child: Fake): void { this.parentNode!.append(child); }
  remove(): void {
    if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 400 }; }
}
const globals = globalThis as unknown as Record<string, unknown>;
const before = ['document', 'getComputedStyle', 'ResizeObserver'].map((name) => [name, globals[name]] as const);
globals.document = { createElement: () => new Fake() };
globals.getComputedStyle = () => ({ getPropertyValue: () => '' });
globals.ResizeObserver = class { observe(): void {} disconnect(): void {} };
after(() => { for (const [name, value] of before) globals[name] = value; });

test('the layer writes an element only when its matrix changes, hides what is behind, and removes children', () => {
  const page = new Fake(), canvas = new Fake();
  page.append(canvas);
  const layer = createCss3dLayer(canvas as unknown as HTMLCanvasElement);
  const a = new Fake(), b = new Fake();
  const element = (f: Fake): HTMLElement => f as unknown as HTMLElement;
  const size = { width: 200, height: 200 };
  const parent = layer.add(element(a), size);
  layer.add(element(b), { ...size, parent, position: [1, 0, 0] });
  const view = camera('perspective');
  layer.update(view);
  assert.equal(layer.writes, 2);
  assert.equal(a.style.visibility, 'visible');
  assert.match(String(a.style.transform), /^matrix3d\(/);
  layer.update(view);
  assert.equal(layer.writes, 2);
  parent.position[0] = 1;
  layer.update(view);
  assert.equal(layer.writes, 4);
  parent.position[2] = 9;
  layer.update(view);
  assert.equal(a.style.visibility, 'hidden');

  assert.throws(() => layer.add(element(a), size), /in the layer already/);
  assert.throws(() => layer.add(element(new Fake()), { width: 0, height: 1 }), /positive width/);
  assert.throws(() => layer.add(element(new Fake()), { ...size, unit: 0 }), /unit/);
  assert.throws(() => layer.add(element(new Fake()), { ...size, position: [0, Number.NaN, 0] }), /position/);
  assert.throws(() => layer.add(element(new Fake()), { ...size, quaternion: [0, 0, 0, 0] }), /quaternion/);
  parent.remove();
  parent.remove();
  assert.equal(a.parentNode, null);
  assert.equal(b.parentNode, null);
  assert.throws(() => layer.add(element(new Fake()), { ...size, parent }), /parent/);
  layer.remove();
  assert.deepEqual(page.children, [canvas]);
});
