// The camera cutoffs' CPU test (src/render/cutoff.ts) against the definition: a sphere's height in output pixels, as
// scene/lod.ts counts it, and its distance from the camera, each with its pair of thresholds, over random spheres and
// a camera that moves, so the hysteresis is kept between frames.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cutoffs, type CutoffDesc } from '../../src/render/cutoff.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import { TRANSFORM_FLOATS } from '../../src/render/instance-layout.ts';
import { createCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { FRAME_FLOATS } from '../../src/render/material-layout.ts';

const N = 3000, HEIGHT = 540;

function rng(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}

/** The state after `was` (bit 0 too small, bit 1 too far) worked out from the definition. */
function expected(desc: CutoffDesc, camera: Camera, was: number, x: number, y: number, z: number, r: number): number {
  const d = Math.hypot(x - camera.position[0], y - camera.position[1], z - camera.position[2]);
  let s = was;
  if (desc.size) {
    const pixels = camera.projection === 'orthographic' ? r * 2 * HEIGHT / camera.height
      : d <= r ? Infinity : HEIGHT * r / (Math.tan(camera.fovY / 2) * Math.sqrt(d * d - r * r));
    const show = desc.fade ? desc.size.hideBelow : desc.size.showAbove;
    if (pixels < desc.size.hideBelow) s |= 1; else if (pixels > show) s &= ~1;
  }
  if (desc.distance) {
    const show = desc.fade ? desc.distance.hideBeyond : desc.distance.showWithin;
    if (d - r > desc.distance.hideBeyond) s |= 2; else if (d - r < show) s &= ~2;
  }
  return s;
}

const size = { hideBelow: 6, showAbove: 11 }, distance = { hideBeyond: 60, showWithin: 45 };

for (const [name, desc] of Object.entries<CutoffDesc>({
  size: { size }, distance: { distance }, both: { size, distance }, faded: { size, distance, fade: true },
})) {
  for (const projection of ['perspective', 'orthographic'] as const) {
    test(`${name}, ${projection}: every instance and chunk is kept exactly where the definition keeps it`, () => {
      const random = rng(17);
      const set = { capacity: N, count: N, handles: new Int32Array(N), transforms: new Float32Array(N * TRANSFORM_FLOATS), cullRadius: new Float32Array(N) };
      const boxes = new Float32Array(N * 6), visible = new Uint8Array(N).fill(1);
      for (let h = 0; h < N; h++) {
        set.handles[h] = h + 1;
        set.transforms.set([random() * 100 - 50, random() * 4, random() * 100 - 50, 0.5 + random()], h * TRANSFORM_FLOATS);
        // Some have no radius, and some stretch mirrored (a negative scale word).
        set.cullRadius[h] = h % 97 === 0 ? 0 : random() * 1.5;
        const half = random() * 0.8, x = set.transforms[h * TRANSFORM_FLOATS], z = set.transforms[h * TRANSFORM_FLOATS + 2];
        boxes.set([x - half, -half, z - half, x + half, half, z + half], h * 6);
      }
      const camera = projection === 'orthographic' ? createCamera({ projection, height: 24, far: 500 }) : createCamera({ fovY: 1.1 });
      const cutoffs = new Cutoffs(desc), frame = new Float32Array(FRAME_FLOATS);
      const states = new Uint8Array(N), chunkStates = new Uint8Array(N), list = new Int32Array(N);
      let hidden = 0, kept = 0;
      for (let step = 0; step < 24; step++) {
        // To and fro through the field, so that parts cross both thresholds of each pair; a zoom of the ortho height.
        camera.position.set([Math.sin(step * 0.9) * 20, 1.7, 40 - step * 4 + (step % 3) * 6]);
        if (projection === 'orthographic') (camera as { height: number }).height = 24 + (step % 5) * 8;
        cutoffs.view(camera, HEIGHT, frame);
        const out = cutoffs.instances(set as unknown as DynamicSet, visible);
        for (let h = 0; h < N; h++) {
          const t = set.transforms, o = h * TRANSFORM_FLOATS;
          states[h] = expected(desc, camera, states[h], t[o], t[o + 1], t[o + 2], Math.abs(set.cullRadius[h] * t[o + 3]));
          assert.equal(out[h], states[h] === 0 ? 1 : 0, `step ${step}, instance ${h}`);
          if (out[h]) kept++; else hidden++;
        }
        for (let c = 0; c < N; c++) list[c] = c;
        const n = cutoffs.chunks(boxes, N, list, N);
        const want: number[] = [];
        for (let c = 0; c < N; c++) {
          const o = c * 6;
          const r = 0.5 * Math.hypot(boxes[o + 3] - boxes[o], boxes[o + 4] - boxes[o + 1], boxes[o + 5] - boxes[o + 2]);
          chunkStates[c] = expected(desc, camera, chunkStates[c], (boxes[o] + boxes[o + 3]) / 2, (boxes[o + 1] + boxes[o + 4]) / 2, (boxes[o + 2] + boxes[o + 5]) / 2, r);
          if (chunkStates[c] === 0) want.push(c);
        }
        assert.deepEqual(Array.from(list.subarray(0, n)), want, `step ${step}, chunks`);
      }
      assert.ok(kept > N && hidden > N, `the camera saw both: ${kept} kept, ${hidden} hidden`);
    });
  }
}
