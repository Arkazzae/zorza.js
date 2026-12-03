import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOOK_PARITY_FRAMES } from '../../bench/quality/look-parity.ts';
import { judgeShadowFrame } from '../../bench/quality/shadows.ts';
import type { Picture } from '../../bench/quality/metrics.ts';
import { buildScene } from '../../bench/shared/scenes.ts';

function frame(darkRows = 0, darkValue = 50): Picture {
  const width = 128, height = 128;
  const rgb = new Uint8Array(width * height * 3).fill(200);
  rgb.fill(darkValue, 0, darkRows * width * 3);
  return { width, height, rgb };
}

test('shadow parity checks the visible mask and ignores color differences on its edge tiles', () => {
  const lit = frame(), halfway = frame(64);
  const shifted = judgeShadowFrame([frame(65, 98), halfway, halfway], [lit, lit, lit]);
  // The interior shadow differs by 48 bytes, so it still fails outside the excluded edge.
  assert.equal(shifted.verdict, 'differs');
  assert.ok(shifted.shadow);
  assert.equal(shifted.shadow.three.agreement, 127 / 128);
  assert.equal(shifted.shadow.three.outsideEdges.local, 48);
  assert.ok(shifted.shadow.three.edgeTiles > 0);

  const edgeOnly = judgeShadowFrame([frame(65), halfway, halfway], [lit, lit, lit]);
  assert.equal(edgeOnly.verdict, 'agrees');
  assert.equal(edgeOnly.shadow?.three.outsideEdges.local, 0);
  assert.equal(judgeShadowFrame([frame(68), halfway, halfway], [lit, lit, lit]).verdict, 'differs');
  assert.equal(judgeShadowFrame([halfway, frame(68), halfway], [lit, lit, lit]).verdict, 'reference disagreement');
  assert.equal(judgeShadowFrame([lit, lit, lit], [lit, lit, lit]).verdict, 'reference disagreement');
});

test('shadow parity starts with the unshadowed render comparison', () => {
  const lit = frame(), halfway = frame(64);
  const comparison = judgeShadowFrame([halfway, halfway, halfway], [frame(128, 24), lit, lit]);
  assert.equal(comparison.control.verdict, 'differs');
  assert.equal(comparison.shadow, undefined);
});

test('the shadow scene places 2000 casters and one receiving floor', async () => {
  const scene = await buildScene('shadows');
  const spec = scene.shadowLighting;
  assert.ok(spec);
  assert.equal(spec.cascades, 4);
  assert.equal(spec.distance, 120);
  assert.equal(spec.resolution, 1024);
  assert.equal(spec.spots.length, 2);
  assert.equal(scene.statics.material.filter(material => material === spec.groundMaterial).length, 1);
  assert.equal(scene.statics.count, 2001);

  const ground = scene.meshes[scene.statics.mesh[scene.statics.material.indexOf(spec.groundMaterial)]];
  const pose = { eye: new Float64Array(3), target: new Float64Array(3) };
  for (const frame of LOOK_PARITY_FRAMES) {
    scene.camera(frame, pose);
    const [ex, ey, ez] = pose.eye;
    const direction = pose.target.map((coord, axis) => coord - pose.eye[axis]);
    const [dx, dy, dz] = direction;
    const length = Math.hypot(dx, dy, dz);
    for (const x of [ground.min[0], ground.max[0]]) for (const z of [ground.min[2], ground.max[2]]) {
      const depth = ((x - ex) * dx - ey * dy + (z - ez) * dz) / length;
      assert.ok(depth < scene.far, `the camera clips the receiving floor at frame ${frame}`);
    }
  }
});
