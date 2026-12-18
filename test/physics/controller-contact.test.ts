import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CharacterController, World, boxShape, sphereShape } from '../../src/physics/index.ts';

function touching(timestep: number) {
  const w = new World({ gravity: [0, 0, 0], timestep, maxStepsPerCall: 4 });
  const hero = new CharacterController(w, { position: [0, 0, 0], radius: 0.3, halfHeight: 0.6 });
  const ball = w.createBody({ shape: sphereShape(0.5), position: [-0.75, 0, 0], mass: 1 });
  return { w, hero, ball };
}

test('removing a character during contact and throwing leaves its replacement live and collidable', () => {
  const h = 1 / 64;
  const { w, hero, ball } = touching(h);
  const calls: string[] = [];
  const walls: typeof hero.body[] = [];
  ball.on('contact', hit => {
    assert.ok(hit.other === hero.body);
    assert.ok(hero.body.remove());
    const wall = w.createBody({ type: 'static', shape: boxShape(1, 6, 6), position: [2, 0, 0] });
    assert.equal(wall.slot, hero.body.slot);
    walls.push(wall);
    wall.on('contact', () => calls.push('replacement'));
  });
  ball.on('contact', hit => {
    assert.ok(hit.other === null);
    calls.push('removed');
    throw new Error('stop batch');
  });
  assert.throws(() => w.step(2.25 * h), /stop batch/);
  assert.equal(w.stepCount, 1);
  assert.equal(hero.body.alive, false);
  hero.move(4, 0, 0, h);
  assert.ok(hero.position.x > 1.1 && hero.position.x < 1.21);
  w.step(0);
  assert.equal(w.stepCount, 2);
  assert.equal(w.alpha, 0.25);
  assert.equal(walls[0].position.x, 2);
  assert.deepEqual(calls, ['removed']);
});

test('step(0) spends every retained tick at 100 Hz after a contact throws', () => {
  const { w, ball } = touching(0.01);
  ball.on('contact', () => { throw new Error('stop batch'); });
  assert.throws(() => w.step(1), /stop batch/);
  assert.equal(w.stepCount, 1);
  w.step(0);
  assert.equal(w.stepCount, 4);
  assert.equal(w.stats.steps, 3);
  assert.ok(Math.abs(w.alpha) < 1e-12);
});

test('a survivor hears contactEnd when its listener removes the character', () => {
  const h = 1 / 64;
  const { w, hero, ball } = touching(h);
  const calls: string[] = [];
  ball.on('contact', () => { calls.push('begin'); assert.ok(hero.body.remove()); });
  ball.on('contactEnd', hit => { assert.ok(hit.other === null); calls.push('end'); });
  w.step(h);
  assert.equal(w.events.count, 2);
  assert.deepEqual(calls, ['begin', 'end']);
  w.step(h);
  assert.deepEqual(calls, ['begin', 'end']);
});
