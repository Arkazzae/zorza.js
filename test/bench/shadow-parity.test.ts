import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOOK_PARITY_FRAMES, SPREAD_LABEL, verdictLabel } from '../../bench/quality/look-parity.ts';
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
  // References of which neither draws a shadow cannot judge, with or without a spread.
  const none = judgeShadowFrame([lit, lit, lit], [lit, lit, lit]);
  assert.equal(none.verdict, 'reference disagreement');
  assert.equal(none.spread, undefined);
  assert.equal(judgeShadowFrame([halfway, lit, halfway], [lit, lit, lit]).verdict, 'reference disagreement', 'one reference without a shadow');
});

test('reference masks that miss 98% judge Zorza\'s mask by their own agreement, and the pass is labelled', () => {
  const lit = frame(), halfway = frame(64);
  // The references' shadows end four rows apart: 124 of 128 rows agree, 96.875%.
  const on = (rows: number) => judgeShadowFrame([frame(rows), frame(68), halfway], [lit, lit, lit]);
  const same = on(64);
  assert.equal(same.verdict, 'agrees');
  assert.deepEqual(same.spread, ['mask']);
  assert.equal(verdictLabel(same), `agrees, ${SPREAD_LABEL} (mask)`);
  assert.equal(same.shadow!.references.agreement, 124 / 128);
  // The note carries the three agreements and the three colour differences.
  assert.match(same.note, /the masks agree on 96\.88% between three\.js and Babylon\.js, 96\.88% between the candidate and three\.js and 100\.00% between the candidate and Babylon\.js/);
  assert.match(same.note, /three\.js and Babylon\.js differ by mean 0\.00, local 0\.00; the candidate differs from three\.js by mean/);

  const between = on(66);
  assert.equal(between.verdict, 'agrees', 'between the two edges: 126 of 128 rows with each');
  assert.deepEqual(between.spread, ['mask']);

  // Four rows past Babylon.js's edge on the other side: 120 of 128 with three.js, below the references' 124.
  const past = on(60);
  assert.equal(past.verdict, 'differs');
  assert.deepEqual(past.spread, ['mask']);
  assert.equal(verdictLabel(past), "differs, judged by the references' spread (mask)");
  assert.match(past.note, /the mask agrees with three\.js's on 93\.75%, below the references' 96\.88%/);

  // The colours keep their fixed limits, which these references meet: an interior shadow 48 levels off fails.
  const colour = judgeShadowFrame([frame(64, 98), frame(68), halfway], [lit, lit, lit]);
  assert.equal(colour.verdict, 'differs');
  assert.match(colour.note, /above the limit 18\.46, where the references agree/);
});

test('reference shadows apart in colour judge Zorza by their own difference outside the mask edges', () => {
  const lit = frame(), three = frame(64, 50), babylon = frame(64, 66);
  // 16 apart over the shadowed tiles outside the edge, half of what is compared: mean 8, above 6.17; local 16, below 18.46.
  const on = (value: number) => judgeShadowFrame([frame(64, value), three, babylon], [lit, lit, lit]);
  const between = on(58);
  assert.equal(between.verdict, 'agrees');
  assert.deepEqual(between.spread, ['mean']);
  assert.deepEqual([between.distances.references!.mean, between.distances.three!.mean, between.distances.babylon!.mean], [8, 4, 4]);
  assert.equal(on(66).verdict, 'agrees', 'on a reference');
  const darker = on(40);
  assert.equal(darker.verdict, 'differs', '13 from Babylon.js on the mean, where the references are 8 apart');
  assert.match(darker.note, /the mean against Babylon\.js is 13\.00, above the references' 8\.00/);

  // A lit tile the references dispute by 30 is judged by that; another one 25 off, where they agree, by the fixed limit.
  const patched = (tiles: readonly (readonly [x: number, y: number, value: number])[]): Picture => {
    const p = frame(64);
    for (const [x, y, v] of tiles) for (let row = y; row < y + 32; row++) p.rgb.fill(v, (row * 128 + x) * 3, (row * 128 + x + 32) * 3);
    return p;
  };
  const disputed = patched([[0, 96, 170]]);
  const same = judgeShadowFrame([frame(64), frame(64), disputed], [lit, lit, lit]);
  assert.equal(same.verdict, 'agrees');
  assert.deepEqual(same.spread, ['local']);
  const elsewhere = judgeShadowFrame([patched([[96, 96, 175]]), frame(64), disputed], [lit, lit, lit]);
  assert.equal(elsewhere.verdict, 'differs');
  assert.match(elsewhere.note, /the tile at \(96, 96\) against three\.js is 25\.00, above the limit 18\.46, where the references agree/);
});

test('the shadows-off control is judged without the spread rule', () => {
  const lit = frame(), halfway = frame(64);
  // Zorza's control differs: the frame fails before any shadow is compared, though the references' masks are apart.
  const zorzaOff = judgeShadowFrame([halfway, frame(68), halfway], [frame(128, 150), lit, lit]);
  assert.equal(zorzaOff.verdict, 'differs');
  assert.equal(zorzaOff.shadow, undefined);
  assert.equal(zorzaOff.spread, undefined);
  assert.match(zorzaOff.note, /^Unshadowed control failed/);
  // The references' controls are 8 apart on the mean, which their spread would pass for a main frame: not for a control.
  const grey = (value: number): Picture => ({ width: 128, height: 128, rgb: new Uint8Array(128 * 128 * 3).fill(value) });
  const referencesOff = judgeShadowFrame([halfway, frame(68), halfway], [grey(204), grey(200), grey(208)]);
  assert.equal(referencesOff.verdict, 'reference disagreement');
  assert.equal(referencesOff.control.verdict, 'reference disagreement');
  assert.equal(referencesOff.spread, undefined);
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
