import assert from 'node:assert/strict';
import { test } from 'node:test';
import { height, radius, validate, width, type Sample } from '../../examples/confluence-check/sequence.ts';
import { changedPixels, checkPortal, checkReflection } from './capture-confluence.ts';

function samples(): Sample[] {
  return Array.from({ length: 17 }, (_, i) => ({
    frame: i - 8,
    seconds: (112 + i) / 60,
    cameraX: (i - 8) / 20,
    portalX: i < 8 ? 0 : 8,
    canvasAge: i,
    portalAge: i < 8 ? i : i - 8,
    png: 'data:image/png;base64,' + i,
  }));
}

test('the portal resets exactly once while the main history advances on every frame', () => {
  const valid = samples();
  validate(valid);
  assert.throws(() => validate(valid.slice(1)), /Incomplete/);
  for (const [index, edit, reason] of [
    [radius, { portalAge: radius }, /Wrong histories/],
    [radius, { canvasAge: 0 }, /Wrong histories/],
    [radius + 1, { portalAge: 0 }, /Wrong histories/],
    [radius - 1, { portalX: 8 }, /Mismatched/],
    [radius + 2, { seconds: 2 }, /Mismatched/],
    [radius + 4, { cameraX: 0 }, /Mismatched/],
    [radius + 3, { png: valid[radius + 2].png }, /repeated/],
  ] as const) {
    const broken = samples();
    Object.assign(broken[index], edit);
    assert.throws(() => validate(broken), reason);
  }
});

test('motion is measured on the image and a disabled feature must alter each matched frame', () => {
  const hidden = new Uint8Array(width * height * 3);
  assert.throws(() => changedPixels(hidden, hidden), /no visible difference/);
  assert.throws(() => checkPortal(hidden, hidden, 0), /Wrong portal motion/);
  const scene = hidden.slice();
  for (let frame = -radius; frame <= radius; frame++) {
    scene.fill(0);
    const centre = 160 - 2 * frame;
    for (let x = centre - 40; x < centre + 40; x++) scene[3 * (24 * width + x) + (frame < 0 ? 0 : 2)] = 100;
    assert.equal(changedPixels(scene, hidden), 80);
    assert.equal(checkPortal(scene, hidden, frame), centre);
    assert.throws(() => checkPortal(scene, hidden, frame - 1), /Wrong portal motion/);
    // The portal itself is right, but the river shows either no reflection or the previous sky.
    assert.throws(() => checkReflection(scene, hidden, frame), /Wrong portal reflection/);
    for (let y = 80; y < 102; y++) {
      for (let x = centre - 20; x < centre + 20; x++) scene[3 * (y * width + x) + (frame < 0 ? 0 : 2)] = 80;
    }
    assert.equal(checkReflection(scene, hidden, frame), frame < 0 ? 80 : -80);
    assert.throws(() => checkReflection(scene, scene, frame), /Wrong portal reflection/);
    if (frame === -1) assert.throws(() => checkReflection(scene, hidden, 0), /Wrong portal reflection/);
    if (frame === 0) {
      // A missed cut leaves the amber sky at the correct screen position.
      const p = 3 * (24 * width + centre);
      scene[p] = 100;
      scene[p + 2] = 0;
      assert.throws(() => checkPortal(scene, hidden, frame), /Wrong portal colour/);
    }
  }
});
