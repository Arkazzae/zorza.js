import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine2D, type Sprite2D } from '../../src/2d/index.ts';
import { listen, type SpritePointerEvent2D } from '../../src/2d/pointer-events.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';

/**
 * The events as [type, target, hit] with each sprite by name and a missing hit as 0, so that a failing comparison
 * prints names instead of whole sprites and their engine.
 */
function named(seen: readonly SpritePointerEvent2D[], sprites: Record<string, Sprite2D>, hit = true): (string | number)[][] {
  const name = (sprite: Sprite2D | null): string | number => {
    if (sprite === null) return 0;
    for (const key in sprites) if (sprites[key] === sprite) return key;
    return '?';
  };
  return seen.map(e => hit ? [e.type, name(e.target), name(e.hit)] : [e.type, name(e.target)]);
}

async function fixture(t: TestContext) {
  const { gl } = createFakeGl();
  const { canvas } = new FakeCanvas(gl, 200, 100);
  const target = new EventTarget(), captures = new Set<number>();
  Object.assign(canvas, {
    addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target),
    getBoundingClientRect: () => ({ left: 30, top: 50, width: 400, height: 200 }),
    setPointerCapture: (id: number) => captures.add(id), hasPointerCapture: (id: number) => captures.has(id),
    releasePointerCapture: (id: number) => captures.delete(id),
  });
  const engine = await createEngine2D(canvas, { backend: 'webgl2' });
  t.after(() => engine.destroy());
  const viewport = { width: 200, height: 100 };
  engine.resize(viewport.width, viewport.height, 1.5);
  const camera = engine.createCamera({ x: 8, y: 5, zoom: 2, pixelSnap: true });
  const scene = engine.createScene({ picking: true, spriteCapacity: 2, lineCapacity: 0 });
  await scene.ready;
  const texture = engine.createTexture({ width: 1, height: 1 });
  const a = scene.addSprite({ texture, x: 7, y: 4, width: 4, height: 4 });
  const b = scene.addSprite({ texture, x: 17, y: 4, width: 4, height: 4 });
  const seen: SpritePointerEvent2D[] = [];
  const send = (type: string, id: number, x: number, pointerType = 'mouse'): void => {
    target.dispatchEvent(Object.assign(new Event(type), { pointerId: id, pointerType, clientX: x, clientY: 150 }));
  };
  return { canvas, engine, scene, camera, texture, seen, send, captures, viewport, a, b };
}

test('2D pointer events use the current camera and CSS scale, retaining each drag until release or cancellation', async t => {
  const { canvas, engine, scene, camera, seen, send, captures, viewport, a, b } = await fixture(t);
  assert.throws(() => listen(canvas, engine, engine.createScene(), camera, () => {}), /picking was not declared/);
  const events = await listen(canvas, engine, scene, camera, event => seen.push(event), { viewport });
  send('pointerdown', 1, 230);
  send('pointerdown', 2, 270);
  assert.deepEqual([...captures], [1, 2]);
  assert.equal(seen[0].x, 8);
  assert.equal(seen[0].y, 5);
  send('pointermove', 1, 270);
  send('pointerup', 1, 270);
  send('lostpointercapture', 1, 270);
  send('pointercancel', 2, 270);
  assert.deepEqual(named(seen, { a, b }), [
    ['enter', 'a', 'a'], ['down', 'a', 'a'], ['enter', 'b', 'b'], ['down', 'b', 'b'],
    ['leave', 'a', 'b'], ['enter', 'b', 'b'], ['move', 'a', 'b'], ['up', 'a', 'b'], ['leave', 'b', 0], ['cancel', 'b', 0],
  ]);
  assert.equal(captures.size, 0);
  camera.setView(18, 5, 3);
  send('pointerdown', 3, 230);
  assert.ok(seen.at(-1)?.target === b);
  send('pointermove', 3, -100);
  assert.ok(seen.at(-1)?.target === b);
  assert.ok(seen.at(-1)?.hit === null);
  events.destroy();
  events.destroy();
  assert.equal(captures.size, 0);
  const count = seen.length;
  send('pointermove', 3, 230);
  assert.equal(seen.length, count);
});

test('without capture, a release goes only to the current hit, including when there was no intervening move', async t => {
  const { canvas, engine, scene, camera, seen, send, captures, viewport, a, b } = await fixture(t);
  const events = await listen(canvas, engine, scene, camera, e => seen.push(e), { viewport, capture: false });
  t.after(() => events.destroy());
  send('pointerdown', 1, 230);
  assert.equal(captures.size, 0);
  send('pointerup', 1, 330);
  send('pointerdown', 2, 230);
  send('pointerup', 2, 270);
  send('pointerdown', 3, 230);
  send('pointercancel', 3, 230);
  assert.deepEqual(named(seen, { a, b }), [
    ['enter', 'a', 'a'], ['down', 'a', 'a'], ['leave', 'a', 0],
    ['enter', 'a', 'a'], ['down', 'a', 'a'], ['leave', 'a', 'b'], ['enter', 'b', 'b'], ['up', 'b', 'b'],
    ['enter', 'a', 'a'], ['down', 'a', 'a'], ['leave', 'a', 0], ['cancel', 'a', 0],
  ]);
});

test('removing a pressed sprite drops all of its captures and never transfers a drag to a reused slot', async t => {
  const { canvas, engine, scene, camera, texture, seen, send, captures, viewport, a, b } = await fixture(t);
  // A holder, not a let: the callback assigns it, which narrowing cannot see.
  const made: { replacement: Sprite2D | null } = { replacement: null };
  const events = await listen(canvas, engine, scene, camera, e => {
    seen.push(e);
    if (e.type === 'down' && e.pointerId === 2) {
      e.target.remove();
      made.replacement = scene.addSprite({ texture, x: 7, y: 4, width: 4, height: 4 });
    }
  }, { viewport });
  t.after(() => events.destroy());
  send('pointerdown', 1, 230);
  send('pointerdown', 3, 270);
  send('pointerdown', 2, 230);
  const replacement = made.replacement;
  assert.ok(replacement !== null && replacement !== a);
  assert.equal(a.alive, false);
  assert.deepEqual([...captures], [3]);
  seen.length = 0;
  send('pointermove', 1, 330);
  send('pointerup', 1, 330);
  send('pointerup', 2, 330);
  send('lostpointercapture', 2, 230);
  send('pointermove', 1, 230);
  send('pointerup', 3, 330);
  assert.deepEqual(named(seen, { a, b, replacement }), [
    ['enter', 'replacement', 'replacement'], ['move', 'replacement', 'replacement'], ['leave', 'b', 0], ['up', 'b', 0],
  ]);
});

test('event callbacks may remove an upcoming target or the current hit before the next callback', async t => {
  const { canvas, engine, scene, camera, seen, send, captures, viewport, a, b } = await fixture(t);
  const events = await listen(canvas, engine, scene, camera, e => {
    seen.push(e);
    if (e.type === 'leave' && e.hit) e.hit.remove();
    if (e.type === 'up') e.target.remove();
  }, { viewport });
  t.after(() => events.destroy());
  send('pointerdown', 1, 230, 'touch');
  send('pointermove', 1, 270, 'touch');
  send('pointerup', 1, 230, 'touch');
  assert.deepEqual(named(seen, { a, b }), [
    ['enter', 'a', 'a'], ['down', 'a', 'a'], ['leave', 'a', 'b'], ['move', 'a', 0], ['enter', 'a', 'a'], ['up', 'a', 'a'],
  ]);
  assert.equal(captures.size, 0);
});

test('removal during enter suppresses the press, and removal between events ends a captured drag', async t => {
  const { canvas, engine, scene, camera, seen, send, captures, viewport, a, b } = await fixture(t);
  const events = await listen(canvas, engine, scene, camera, e => {
    seen.push(e);
    if (e.type === 'enter' && e.target === a) a.remove();
  }, { viewport });
  t.after(() => events.destroy());
  send('pointerdown', 1, 230);
  send('pointerdown', 2, 270);
  assert.deepEqual([...captures], [2]);
  b.remove();
  send('pointermove', 2, 270);
  send('pointerup', 2, 270);
  assert.deepEqual(named(seen, { a, b }, false), [['enter', 'a'], ['enter', 'b'], ['down', 'b']]);
  assert.equal(captures.size, 0);
});

test('sprite.on stops dispatch on removal and a replacement cannot inherit the press', async t => {
  const { engine, scene, camera, texture, send, a, captures } = await fixture(t);
  const calls: string[] = [];
  a.on('pointerdown', () => {
    calls.push('down');
    a.remove();
    const next = scene.addSprite({ texture, x: 7, y: 4, width: 4, height: 4 });
    next.on('click', () => { calls.push('click'); });
  });
  a.on('pointerdown', () => { calls.push('stale'); });
  await scene.ready;
  engine.render(scene, camera);
  send('pointerdown', 1, 230, 'touch');
  assert.equal(captures.size, 0);
  send('pointerup', 1, 230, 'touch');
  assert.deepEqual(calls, ['down']);
  send('pointerdown', 2, 230, 'touch');
  send('pointerup', 2, 230, 'touch');
  assert.deepEqual(calls, ['down', 'click']);
});

test('sprite.on queues the first press, checks the release target and supports off', async t => {
  const { engine, camera, texture, send } = await fixture(t);
  const scene = engine.createScene();
  const sprite = scene.addSprite({ texture, x: 7, y: 4, width: 4, height: 4 });
  const received: string[] = [];
  const clicked = (): void => { received.push('click'); };
  sprite.on('pointerdown', e => {
    assert.ok(e.object === sprite);
    assert.deepEqual([e.x, e.y, e.pointerId], [8, 5, 1]);
    received.push('down');
  });
  sprite.on('click', clicked);
  send('pointerdown', 1, 230);
  send('pointerup', 1, 230);
  await scene.ready;
  engine.render(scene, camera);
  assert.deepEqual(received, ['down', 'click']);
  send('pointerdown', 1, 230);
  send('pointerup', 1, 270);
  sprite.off('click', clicked);
  send('pointerdown', 1, 230);
  send('pointerup', 1, 230);
  assert.deepEqual(received, ['down', 'click', 'down', 'down']);
});

test('pointer events count inside the canvas border, in its own pixels whatever scales it', async t => {
  const { canvas, engine, scene, camera, seen, send, viewport } = await fixture(t);
  await listen(canvas, engine, scene, camera, event => seen.push(event), { viewport });
  // The picture is 200 by 100 px of the canvas, scaled by 2 in the page from (30, 50). A click off the centre, where
  // a border counted as picture would show.
  const click = (id: number): number[] => {
    seen.length = 0;
    send('pointerdown', id, 270);
    send('pointerup', id, 270);
    return [seen[0].x, seen[0].y];
  };
  const [x, y] = click(1);
  for (const border of [1, 10]) {
    Object.assign(canvas, {
      clientWidth: 200, clientHeight: 100, offsetWidth: 200 + 2 * border, offsetHeight: 100 + 2 * border, clientLeft: border, clientTop: border,
      getBoundingClientRect: () => ({ left: 30 - 2 * border, top: 50 - 2 * border, width: 400 + 4 * border, height: 200 + 4 * border }),
    });
    const [bx, by] = click(border + 1);
    assert.ok(Math.abs(bx - x) < 1e-9 && Math.abs(by - y) < 1e-9, `${border} px: ${bx}, ${by}, not ${x}, ${y}`);
  }
});
