// What reads the scene's depth in a clipped view (view-clip.ts): the depth there follows no near plane, so places
// come from the inverse of the clipped matrix. sceneWorldAt has to give the place of what lies beyond the plane, and
// for depth 0 (nothing drawn) and every other depth past infinity a distant point ahead of the eye.

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as mat4 from '../../src/core/math/mat4.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { clipProjection } from '../../src/render/view-clip.ts';
import { blurWgsl, compositeWgsl, occlusionWgsl, traceWgsl } from '../../shaders/screen-occlusion.wgsl.ts';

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

test('the screen effects measure a clipped view as the plain one, at the place each depth was read', () => {
  const texts = (multisampled: boolean) => ({ multisampled, occlusionScale: 2, traceScale: 2, slices: 2, steps: 6, traceSteps: 64 });
  // What the numbers below compute is what the shaders say.
  for (const ms of [false, true]) {
    const occlusion = occlusionWgsl(texts(ms)), trace = traceWgsl(texts(ms));
    assert.ok(occlusion.includes('let metresPerPixel = max(distance(pixelRay(centre + vec2f(1.0, 0.0), d), along) * metres, 1e-9);'));
    assert.ok(trace.includes('let surfaceZ = distanceAt(vec2f(q) + depthPlace(), found);'));
    assert.ok(trace.includes('distanceAt(m.xy, m.z) > distanceAt(floor(m.xy) + depthPlace(), md)'));
    assert.ok(trace.includes('if (frame.proj[2][2] < 0.0 && behind < 0.0) { reach = min(reach,'));
    const place = ms ? 'select(vec2f(0.5), vec2f(0.375, 0.125), frame.proj[2][2] < 0.0)' : 'vec2f(0.5)';
    for (const text of [occlusion, blurWgsl(texts(ms)), trace, compositeWgsl(texts(ms), 'take', true, true)]) {
      assert.ok(text.includes(`fn depthPlace() -> vec2f { return ${place}; }`));
      assert.doesNotMatch(text, /vec2f\([pq]\) \+ 0\.5/);
    }
  }

  // A viewer half a metre from a wall mirror, and the mirror camera behind it, looking down at a floor.
  const width = 1280, height = 720, eye = [-0.5, 1.5, 2], camera = createCamera({ near: 0.05 });
  lookAt(camera, eye[0], eye[1], eye[2], 2, 0, -1);
  updateCamera(camera, width / height);
  const clippedProj = camera.proj.slice();
  assert.ok(clipProjection(clippedProj, camera.view, [1, 0, 0, 0]));
  const matrices = [camera.proj, clippedProj].map((proj) => {
    const viewProj = new Float32Array(16), inv = new Float32Array(16);
    mat4.mul(viewProj, proj, camera.view);
    assert.ok(mat4.invert(inv, viewProj));
    return { viewProj, inv };
  });
  const f = Math.fround, unproject = (inv: Float32Array, pixel: readonly number[], depth: number): number[] => {
    const ndc = [f(pixel[0] / width * 2 - 1), f(1 - pixel[1] / height * 2), depth];
    return [0, 1, 2, 3].map(i => f(f(f(inv[i] * ndc[0]) + f(inv[4 + i] * ndc[1])) + f(f(inv[8 + i] * ndc[2]) + inv[12 + i])));
  };
  // The shader's pixelRay, distanceAt (under a clip) and worldAt.
  const pixelRay = (m: number, pixel: readonly number[], depth: number): number[] => {
    const h = unproject(matrices[m].inv, pixel, depth);
    return [0, 1, 2].map(k => h[k] - camera.position[k] * h[3]);
  };
  const distanceAt = (m: number, pixel: readonly number[], depth: number): number => 1 / unproject(matrices[m].inv, pixel, depth)[3];
  const worldAt = (m: number, pixel: readonly number[], depth: number): number[] => {
    const h = unproject(matrices[m].inv, pixel, depth);
    return [0, 1, 2].map(k => h[k] / h[3]);
  };
  // The floor under a position in raster pixels: its depth in one projection and its view depth.
  const floor = (m: number, pixel: readonly number[]): { depth: number; z: number } => {
    const v = camera.view, a = (pixel[0] / width * 2 - 1) / camera.proj[0], b = (1 - pixel[1] / height * 2) / camera.proj[5];
    const ray = [0, 1, 2].map(k => v[k * 4] * a + v[k * 4 + 1] * b - v[k * 4 + 2]);
    const t = -camera.position[1] / ray[1], p = [0, 1, 2].map(k => camera.position[k] + ray[k] * t);
    assert.ok(t > 0 && p[0] > 0, `the floor beyond the mirror at ${pixel}`);
    const c = [2, 3].map(i => matrices[m].viewProj[i] * p[0] + matrices[m].viewProj[4 + i] * p[1] + matrices[m].viewProj[8 + i] * p[2] + matrices[m].viewProj[12 + i]);
    return { depth: f(c[0] / c[1]), z: t };
  };

  for (const texel of [[300, 500], [640, 420], [1000, 600]]) {
    // Sample 0 of a clipped multisampled view, and the pixel's centre.
    for (const place of [[0.375, 0.125], [0.5, 0.5]]) {
      const at = [texel[0] + place[0], texel[1] + place[1]];
      const read = [0, 1].map(m => floor(m, at));
      // The metres a pixel covers, which the reach of the occlusion is counted in.
      const perPixel = [0, 1].map((m) => {
        const along = pixelRay(m, at, read[m].depth), next = pixelRay(m, [at[0] + 1, at[1]], read[m].depth);
        return Math.hypot(...next.map((x, k) => x - along[k])) * (m === 0 ? read[0].z : distanceAt(m, at, read[m].depth));
      });
      assert.ok(Math.abs(perPixel[1] / perPixel[0] - 1) < 5e-4, `metres a pixel at ${at}: ${perPixel}`);
      // Two places at one depth are no such measure under a clip.
      const level = Math.hypot(...worldAt(1, [at[0] + 1, at[1]], read[1].depth).map((x, k) => x - worldAt(1, at, read[1].depth)[k]));
      assert.ok(Math.abs(level / perPixel[0] - 1) > 0.2, `one depth, ${level} against ${perPixel[0]}`);
      // One step of the march: the ray stands elsewhere in the pixel than the depth was read.
      const step = [texel[0] + 0.9, texel[1] + 0.8];
      const surfaceZ = distanceAt(1, at, read[1].depth);
      assert.ok(Math.abs(surfaceZ / read[1].z - 1) < 1e-4, `the surface at ${at}: ${surfaceZ}, ${read[1].z} away`);
      assert.ok(Math.abs(distanceAt(1, step, read[1].depth) / read[1].z - 1) > 1e-3, `the same depth at ${step}`);
    }
  }
});
