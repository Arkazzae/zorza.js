import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D, createPointerEvents2D, type SpritePointerEvent2D } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

test('2D pointer events use the current camera and CSS scale, retaining each drag until release or cancellation', async () => {
  const { gl } = createFakeGl();
  const { canvas } = new FakeCanvas(gl, 200, 100);
  const target = new EventTarget(), captures = new Set<number>();
  Object.assign(canvas, {
    addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target),
    getBoundingClientRect: () => ({ left: 30, top: 50, width: 400, height: 200 }),
    setPointerCapture: (id: number) => captures.add(id), hasPointerCapture: (id: number) => captures.has(id),
    releasePointerCapture: (id: number) => captures.delete(id),
  });
  const engine = await createEngine2D(canvas, { backend: 'webgl2', picking: true });
  const viewport = { width: 200, height: 100 };
  engine.resize(viewport.width, viewport.height, 1.5);
  const camera = engine.createCamera({ x: 8, y: 5, zoom: 2, pixelSnap: true });
  const scene = engine.createScene({ picking: true });
  const texture = engine.createTexture({ width: 1, height: 1 });
  const a = scene.addSprite({ texture, x: 7, y: 4, width: 4, height: 4 });
  const b = scene.addSprite({ texture, x: 17, y: 4, width: 4, height: 4 });
  const seen: SpritePointerEvent2D[] = [];
  const send = (type: string, id: number, x: number): void => {
    target.dispatchEvent(Object.assign(new Event(type), { pointerId: id, clientX: x, clientY: 150 }));
  };
  await assert.rejects(createPointerEvents2D(canvas, engine, engine.createScene(), camera, () => {}), /picking was not declared/);
  const events = await createPointerEvents2D(canvas, engine, scene, camera, event => seen.push(event), { viewport });
  send('pointerdown', 1, 230);
  send('pointerdown', 2, 270);
  assert.deepEqual([...captures], [1, 2]);
  assert.equal(seen[0].x, 8);
  assert.equal(seen[0].y, 5);
  send('pointermove', 1, 270);
  send('pointerup', 1, 270);
  send('lostpointercapture', 1, 270);
  send('pointercancel', 2, 270);
  assert.deepEqual(seen.map(e => [e.type, e.target, e.hit]), [
    ['enter', a, a], ['down', a, a], ['enter', b, b], ['down', b, b],
    ['leave', a, b], ['enter', b, b], ['move', a, b], ['up', a, b], ['leave', b, 0], ['cancel', b, 0],
  ]);
  assert.equal(captures.size, 0);
  camera.setView(18, 5, 3);
  send('pointerdown', 3, 230);
  assert.equal(seen.at(-1)?.target, b);
  send('pointermove', 3, -100);
  assert.equal(seen.at(-1)?.target, b);
  assert.equal(seen.at(-1)?.hit, 0);
  events.destroy();
  events.destroy();
  assert.equal(captures.size, 0);
  const count = seen.length;
  send('pointermove', 3, 230);
  assert.equal(seen.length, count);
  engine.destroy();
});
