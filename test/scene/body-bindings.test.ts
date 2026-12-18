// createBodyBindings (src/scene/body-bindings.ts) on a scene under the fake WebGPU of test/render/fakes.ts: a recycled
// body and a recycled instance each drop the binding that named the old handle, and neither moves the slot's new
// occupant; rebinding, unbinding, clearing, growth and validation.

import { test } from 'node:test';
import type { Instance } from '../../src/scene/instance.ts';
import assert from 'node:assert/strict';
import { createBodyBindings } from '../../src/scene/body-bindings.ts';
import { World, boxShape, type Body } from '../../src/physics/index.ts';
import { transformOf, withEngine } from './scene-rig.ts';

test('a recycled body drops its binding and never moves the instance', async () => {
  await withEngine((engine, scene, camera) => {
    const world = new World({ gravity: [0, 0, 0] });
    const bindings = createBodyBindings();
    const body = world.createBody({ shape: boxShape(1, 1, 1), position: [1, 2, 3] });
    const crate = scene.add('crate');
    bindings.bind(crate, body);
    assert.equal(bindings.sync(scene, world), 1);
    assert.deepEqual(transformOf(scene, crate), [1, 2, 3, 1, 0, 0, 0, 1]);
    engine.frame(scene, camera, 0);

    // The body's slot goes to another body at once.
    const slot = world.slotOf(body.id);
    assert.ok(body.remove());
    const other = world.createBody({ shape: boxShape(1, 1, 1), position: [9, 9, 9] });
    assert.equal(world.slotOf(other.id), slot);
    assert.equal(world.slotOf(body.id), -1);
    assert.equal(bindings.sync(scene, world), 0);
    assert.equal(bindings.count, 0);
    assert.equal(bindings.bodyOf(crate), 0);
    assert.deepEqual(transformOf(scene, crate), [1, 2, 3, 1, 0, 0, 0, 1], 'the crate stayed where its body last was');

    bindings.bind(crate, other);
    assert.equal(bindings.sync(scene, world), 1);
    assert.deepEqual(transformOf(scene, crate), [9, 9, 9, 1, 0, 0, 0, 1]);
  });
});

test('a recycled instance drops its binding and the slot\'s new instance never moves', async () => {
  await withEngine((engine, scene, camera) => {
    const world = new World({ gravity: [0, 0, 0] });
    const bindings = createBodyBindings();
    const body = world.createBody({ shape: boxShape(1, 1, 1), position: [4, 5, 6] });
    const first = scene.add('crate');
    const slot = first.slot;
    bindings.bind(first, body);
    bindings.sync(scene, world);
    // Despawned, then a frame frees the slot, then a new instance takes it.
    first.remove();
    engine.frame(scene, camera, 0);
    const next = scene.add('crate', { position: [-1, -2, -3] });
    assert.equal(next.slot, slot);
    assert.equal(bindings.sync(scene, world), 0);
    assert.equal(bindings.count, 0);
    assert.equal(bindings.bodyOf(first), 0);
    assert.deepEqual(transformOf(scene, next), [-1, -2, -3, 1, 0, 0, 0, 1], 'the new crate stayed where it was spawned');

    bindings.bind(next, body.id);
    assert.equal(bindings.sync(scene, world), 1);
    assert.deepEqual(transformOf(scene, next), [4, 5, 6, 1, 0, 0, 0, 1]);
  });
});

test('bindings rebind, unbind, clear and grow', async () => {
  await withEngine((_engine, scene) => {
    const world = new World({ gravity: [0, 0, 0] });
    const bindings = createBodyBindings(2);
    const bodies: Body[] = [], crates: Instance[] = [];
    for (let i = 0; i < 20; i++) {
      bodies.push(world.createBody({ shape: boxShape(1, 1, 1), position: [i, 0, 0] }));
      crates.push(scene.add('crate'));
      bindings.bind(crates[i], bodies[i]);
    }
    assert.equal(bindings.count, 20);
    // Rebinding replaces the body.
    bindings.bind(crates[0], bodies[19]);
    assert.equal(bindings.count, 20);
    assert.equal(bindings.bodyOf(crates[0]), bodies[19].id);
    assert.equal(bindings.unbind(crates[5]), true);
    assert.equal(bindings.unbind(crates[5]), false);
    assert.equal(bindings.sync(scene, world), 19);
    for (let i = 0; i < 20; i++) {
      if (i === 5) assert.deepEqual(transformOf(scene, crates[i]), [0, 0, 0, 1, 0, 0, 0, 1]);
      else assert.equal(transformOf(scene, crates[i])[0], i === 0 ? 19 : i, `crate ${i}`);
    }
    bindings.clear();
    assert.equal(bindings.count, 0);
    assert.equal(bindings.sync(scene, world), 0);
    assert.equal(bindings.bodyOf(crates[1]), 0);
    const fails = (f: () => unknown, re: RegExp): void => { assert.throws(f, (e: Error) => e.name === 'EngineError' && re.test(e.message), re.source); };
    // @ts-expect-error Old numeric instance handles must also fail at runtime.
    fails(() => bindings.bind(0, bodies[0]), /^bind: expected an instance of scene.add/);
    fails(() => bindings.bind(crates[0], 1.5), /^bind: body is 1.5, not a handle/);
    fails(() => createBodyBindings(0), /^createBodyBindings: capacity is 0/);
  });
});
