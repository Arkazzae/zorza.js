// What an entry hands out with a remove() works when the game keeps only the function.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArcball } from '../../src/scene/arcball.ts';
import { createFlight } from '../../src/scene/flight.ts';
import { createMapControls } from '../../src/scene/map-controls.ts';
import { createOrbit } from '../../src/scene/orbit.ts';
import { createCamera } from '../../src/scene-contract/camera.ts';

test('the camera controls detach through a remove() on its own', () => {
  for (const make of [createOrbit, createMapControls, createFlight, createArcball]) {
    const { remove } = make(createCamera(), null);
    remove();
    remove();
    assert.equal(typeof remove, 'function', make.name);
  }
});
