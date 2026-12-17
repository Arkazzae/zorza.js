import { test } from 'node:test';
import { createJoint } from '../../src/physics/joints.ts';
import assert from 'node:assert/strict';
import { World, H, S, obj, ground, run, pos } from './helpers.ts';
import { EVENT_CONTACT_BEGIN, EVENT_CONTACT_END, EVENT_CONTACT_PERSIST, EVENT_SENSOR_ENTER, EVENT_SENSOR_EXIT } from '../../src/physics/events.ts';

function collect(w: World, steps: number): { type: number; a: number; b: number; impulse: number; speed: number }[] {
  const out: { type: number; a: number; b: number; impulse: number; speed: number }[] = [];
  for (let i = 0; i < steps; i++) {
    w.step(1 / 60);
    const e = w.events;
    for (let k = 0; k < e.count; k++) out.push({ type: e.type[k], a: e.bodyA[k], b: e.bodyB[k], impulse: e.impulse[k], speed: e.speed[k] });
  }
  return out;
}

test('contact begin carries the approach speed; the impact impulse follows within a step', () => {
  const w = new World({ persistEvents: true });
  const g = ground(w);
  const ball = w._createBody({ shape: S.sphereShape(0.1), position: [0, 1.1, 0], restitution: 0 });
  const ev = collect(w, 60);
  const bi = ev.findIndex(e => e.type === EVENT_CONTACT_BEGIN);
  assert.ok(bi >= 0);
  assert.equal(ev.filter(e => e.type === EVENT_CONTACT_BEGIN).length, 1);
  const m = H(w).getMass(ball), v = Math.sqrt(2 * 9.81 * 1);
  assert.ok(Math.abs(ev[bi].speed - v) / v < 0.05, `approach speed ${ev[bi].speed} vs ${v}`);
  // A speculative contact can stop the body across two fixed steps.
  const impact = ev[bi].impulse + ev[bi + 1].impulse;
  assert.ok(impact > 0.9 * m * v && impact < 1.2 * m * v, `impact impulse ${impact} vs momentum ${m * v}`);
  assert.ok([ev[bi].a, ev[bi].b].includes(g));
  H(w).applyImpulse(ball, 0, 3 * m, 0);
  const later = collect(w, 30);
  assert.equal(later.filter(e => e.type === EVENT_CONTACT_END).length, 1);
});

test('persist events report the supporting impulse each step', () => {
  const w = new World({ persistEvents: true, enableSleep: false });
  ground(w);
  const box = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 0.2, 0] });
  collect(w, 30);
  const ev = collect(w, 10).filter(e => e.type === EVENT_CONTACT_PERSIST);
  assert.equal(ev.length, 10);
  const weight = H(w).getMass(box) * 9.81 / 60;
  for (const e of ev) assert.ok(Math.abs(e.impulse - weight) / weight < 0.02, `step impulse ${e.impulse} vs weight·dt ${weight}`);
});

test('sensors report enter and exit and never push', () => {
  const w = new World();
  const zone = w._createBody({ type: 'static', shape: S.boxShape(2, 1, 2), position: [0, 2, 0], sensor: true });
  const ball = w._createBody({ shape: S.sphereShape(0.1), position: [0, 3.5, 0] });
  const ev = collect(w, 90);
  const enter = ev.filter(e => e.type === EVENT_SENSOR_ENTER), exit = ev.filter(e => e.type === EVENT_SENSOR_EXIT);
  assert.equal(enter.length, 1);
  assert.equal(exit.length, 1);
  assert.ok([enter[0].a, enter[0].b].includes(zone));
  // Free fall was not disturbed: after 1.5 s it fell ½ g t².
  const y = pos(w, ball)[1];
  assert.ok(Math.abs((3.5 - y) - 0.5 * 9.81 * 1.5 * 1.5) < 0.05, `fell ${3.5 - y}`);
});

test('a sensor reports exit when a body is moved to just outside it', () => {
  const w = new World({ gravity: [0, 0, 0] });
  w._createBody({ type: 'static', shape: S.boxShape(1, 1, 1), sensor: true });
  const box = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0.3, 0, 0] });
  let enter = 0, exit = 0;
  for (let i = 0; i < 60; i++) {
    // Moved out in one jump to 1 cm outside the sensor: still inside the broad-phase margin.
    if (i === 20) H(w).setTransform(box, [0.61, 0, 0], [0, 0, 0, 1]);
    w.step(1 / 60);
    const E = w.events;
    for (let k = 0; k < E.count; k++) {
      if (E.type[k] === EVENT_SENSOR_ENTER) enter++;
      if (E.type[k] === EVENT_SENSOR_EXIT) exit++;
    }
  }
  assert.equal(enter, 1);
  assert.equal(exit, 1);
});

test('filters: category masks and groups decide what collides', () => {
  const w = new World();
  ground(w);
  // Mask excludes the ground's category (1): falls through.
  const ghost = w._createBody({ shape: S.sphereShape(0.1), position: [-1, 1, 0], mask: 0xfffffffe });
  // Same negative group never collides; same positive group always does (even with masks off).
  const a = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0, 0.1, 0], group: -5 });
  const b = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [0, 0.35, 0], group: -5 });
  // c and d only accept the ground (mask 1), so their masks reject each other; the shared positive group overrides.
  const c = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [1, 0.1, 0], group: 7, category: 2, mask: 1 });
  const d = w._createBody({ shape: S.boxShape(0.2, 0.2, 0.2), position: [1, 0.35, 0], group: 7, category: 2, mask: 1 });
  run(w, 90);
  assert.ok(pos(w, ghost)[1] < -1, 'masked sphere falls through the ground');
  assert.ok(pos(w, b)[1] < 0.2, 'same negative group passes through');
  assert.ok(pos(w, d)[1] > 0.25, 'same positive group stacks');
  void a; void c;
});

test('joints disable collision between their bodies unless asked', () => {
  const w = new World();
  ground(w);
  const a = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 0.2, 0] });
  const b = w._createBody({ shape: S.boxShape(0.4, 0.4, 0.4), position: [0, 0.5, 0] });
  createJoint(w, { type: 'ball', bodyA: obj(w, a), bodyB: obj(w, b), anchor: [0, 0.35, 0] });
  run(w, 5);
  let touching = false;
  const sa = w.slotOf(a), sb = w.slotOf(b);
  for (let k = 0; k < w.contacts.high; k++) if (w.contacts.live[k] && ((w.contacts.bodyA[k] === sa && w.contacts.bodyB[k] === sb) || (w.contacts.bodyA[k] === sb && w.contacts.bodyB[k] === sa))) touching = true;
  assert.ok(!touching, 'no contact between jointed bodies');
});
