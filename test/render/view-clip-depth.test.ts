// What reads the scene's depth in a clipped view (view-clip.ts): the depth there follows no near plane, so places
// come from the inverse of the clipped matrix. sceneWorldAt has to give the place of what lies beyond the plane, and
// for depth 0 (nothing drawn) and every other depth past infinity a distant point ahead of the eye.

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { clipProjection } from '../../src/render/view-clip.ts';

/** sceneWorldAt as every copy of it writes it, in 32-bit floats as a shader computes. */
function worldAt(inv: Float32Array, eye: ArrayLike<number>, ndc: readonly number[], depth: number): number[] {
  const f = Math.fround;
  const p = [0, 1, 2, 3].map(i => f(f(f(inv[i] * f(ndc[0])) + f(inv[4 + i] * f(ndc[1]))) + f(f(inv[8 + i] * f(depth)) + inv[12 + i])));
  const w = Math.max(p[3], f(1e-8));
  return [0, 1, 2].map(k => f(f(p[k] + f(eye[k] * f(w - p[3]))) / w));
}

test('the five copies of sceneWorldAt hold the same two lines', () => {
  for (const [file, type] of [['hooks.ts', 'let'], ['screen-hooks.ts', 'let'], ['gl/hooks.ts', 'float'],
    ['gl/screen-depth-pass.ts', 'float'], ['gl/screen-chain.ts', 'float']]) {
    const text = readFileSync(new URL(`../../src/render/${file}`, import.meta.url), 'utf8');
    assert.ok(text.includes(`  ${type} w = max(p.w, 1e-8);\n  return (p.xyz + frame.camera.xyz * (w - p.w)) / w;\n`), file);
  }
});

test('sceneWorldAt in a clipped view: the place beyond the plane, and far ahead where nothing is drawn', () => {
  // Mirror cameras below a floor, also 5 cm below it and far from the world's origin.
  for (const [ex, ey, ez] of [[0, -1.5, 4], [0, -0.05, 4], [300, -1.5, -700], [-40, -12, 25]]) {
    const camera = createCamera({ near: 0.1 });
    lookAt(camera, ex, ey, ez, ex, ey + 1.1, ez - 7);
    updateCamera(camera, 16 / 9);
    const proj = camera.proj.slice();
    assert.ok(clipProjection(proj, camera.view, [0, 1, 0, 0]));
    const viewProj = new Float32Array(16), inv = new Float32Array(16);
    mat4.mul(viewProj, proj, camera.view);
    assert.ok(mat4.invert(inv, viewProj));
    const toNdc = (p: readonly number[]): number[] => {
      const c = [0, 1, 2, 3].map(i => viewProj[i] * p[0] + viewProj[4 + i] * p[1] + viewProj[8 + i] * p[2] + viewProj[12 + i]);
      return [c[0] / c[3], c[1] / c[3], c[2] / c[3]];
    };
    let seen = 0;
    for (const dx of [-3, 0, 2]) for (const height of [0.01, 0.5, 4]) for (const ahead of [3, 12, 90]) {
      const point = [ex + dx, height, ez - ahead];
      const [x, y, z] = toNdc(point);
      if (Math.abs(x) > 1 || Math.abs(y) > 1 || !(z > 0 && z <= 1)) continue;
      seen++;
      const distance = Math.hypot(point[0] - ex, point[1] - ey, point[2] - ez);
      const got = worldAt(inv, camera.position, [x, y], Math.fround(z));
      // A depth of 32 bits near 1 − a·k is coarse, the more so the flatter the plane: 1 % of the distance.
      const off = Math.hypot(got[0] - point[0], got[1] - point[1], got[2] - point[2]);
      if (ey <= -1) assert.ok(off <= 0.01 * distance + 1e-3 * Math.hypot(ex, ez) * 0.01, `${point} from ${ex} ${ey} ${ez}: ${got}, off ${off}`);
      // The same pixel with nothing drawn, and with the hooks' usual floor under the depth: ahead along the ray.
      for (const depth of [0, 1e-6]) {
        const far = worldAt(inv, camera.position, [x, y], depth);
        const to = far.map((v, k) => v - camera.position[k]), ray = point.map((v, k) => v - camera.position[k]);
        const length = Math.hypot(...to);
        const cos = (to[0] * ray[0] + to[1] * ray[1] + to[2] * ray[2]) / (length * distance);
        assert.ok(length > 1e6 && cos > 0.999, `depth ${depth} from ${ex} ${ey} ${ez} towards ${point}: ${far}`);
      }
    }
    assert.ok(seen > 6, `${seen} points in view from ${ex} ${ey} ${ez}`);
  }
});
