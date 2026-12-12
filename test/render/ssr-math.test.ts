// Screen-space reflections as the CPU computes them (examples/support/ssr/ssr-math.ts, the shader's twin), on the plan's
// fixture: identical bright props over a polished and a matte floor patch, seen obliquely. The polished patch shows a
// reflection where mirroring the prop across the floor puts it, and it moves there when the prop is raised; the matte
// patch keeps its environment response exactly; a miss leaves the pixel as it was.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import * as mat4 from '../../src/core/math/mat4.ts';
import {
  SSR_MAX_ROUGHNESS, decodeOctahedral, encodeOctahedral, projectView, ssrComposite, ssrTrace, viewPosition, type SsrFrame, type SsrParams,
} from '../../examples/support/ssr/ssr-math.ts';

const W = 160, H = 96;
const BRIGHT = 5, FLOOR = 0.1;

interface Box { min: number[]; max: number[] }

/** Camera, matrices and the scene's images, raycast on the CPU. */
function scene(props: Box[], orthographic = false, w = W, h = H) {
  const view = mat4.create(), proj = mat4.create(), viewProj = mat4.create(), invProj = mat4.create(), invViewProj = mat4.create();
  const eye = new Float32Array([0, 3, 9]);
  mat4.lookAt(view, eye, new Float32Array([0, 0.5, 0]), new Float32Array([0, 1, 0]));
  if (orthographic) mat4.orthographicReverseZ(proj, -6, 6, -3.6, 3.6, 0.1, 100);
  else mat4.perspectiveReverseZ(proj, (45 * Math.PI) / 180, w / h, 0.1);
  mat4.mul(viewProj, proj, view);
  mat4.invert(invProj, proj);
  mat4.invert(invViewProj, viewProj);
  const depth = new Float32Array(w * h), surface = new Float32Array(w * h * 4), opaque = new Float32Array(w * h * 4), envSpecular = new Float32Array(w * h * 4);
  const xform = (m: Float32Array, x: number, y: number, z: number, w: number): number[] =>
    [0, 1, 2, 3].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r] * w);
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const nx = ((px + 0.5) / w) * 2 - 1, ny = 1 - ((py + 0.5) / h) * 2;
      const a = xform(invViewProj, nx, ny, 1, 1), b = xform(invViewProj, nx, ny, 0.5, 1);
      const o = [a[0] / a[3], a[1] / a[3], a[2] / a[3]], e = [b[0] / b[3], b[1] / b[3], b[2] / b[3]];
      let dir = [e[0] - o[0], e[1] - o[1], e[2] - o[2]];
      const l = Math.hypot(dir[0], dir[1], dir[2]);
      dir = dir.map((c) => c / l);
      let best = Infinity, normal = [0, 0, 0], bright = false;
      if (dir[1] < 0) { const t = -o[1] / dir[1]; if (t > 0 && Math.abs(o[0] + dir[0] * t) < 6 && Math.abs(o[2] + dir[2] * t) < 6) { best = t; normal = [0, 1, 0]; } }
      for (const box of props) {
        let t0 = -Infinity, t1 = Infinity, axis = -1, sign = 0;
        for (let k = 0; k < 3; k++) {
          const ta = (box.min[k] - o[k]) / dir[k], tb = (box.max[k] - o[k]) / dir[k];
          const near = Math.min(ta, tb), far = Math.max(ta, tb);
          if (near > t0) { t0 = near; axis = k; sign = ta < tb ? -1 : 1; }
          t1 = Math.min(t1, far);
        }
        if (t0 <= t1 && t0 > 0 && t0 < best) { best = t0; normal = [0, 0, 0]; normal[axis] = sign; bright = true; }
      }
      const i = py * w + px;
      if (best === Infinity) continue;
      const p = [o[0] + dir[0] * best, o[1] + dir[1] * best, o[2] + dir[2] * best];
      const c = xform(viewProj, p[0], p[1], p[2], 1);
      depth[i] = c[2] / c[3];
      const vn = xform(view, normal[0], normal[1], normal[2], 0);
      const [ex, ey] = encodeOctahedral(vn[0], vn[1], vn[2]);
      const polished = !bright && p[0] < 0;
      surface.set([ex, ey, bright ? 0.9 : polished ? 0.05 : 0.9, bright ? 0 : 1], i * 4);
      const col = bright ? BRIGHT : FLOOR;
      opaque.set([col, col, col, 1], i * 4);
      // The environment's specular term the forward pass added: a dim sky, the same on both patches.
      envSpecular.set(bright ? [0, 0, 0, 0] : [0.04, 0.05, 0.06, 0], i * 4);
    }
  }
  const frame: SsrFrame = { width: w, height: h, depth, surface, opaque };
  const params: SsrParams = { proj, invProj, steps: 64, maxDistance: 12, thickness: 0.15 };
  return { frame, params, view, proj, envSpecular };
}

/** The pixel where world point (x, y, z) is drawn. */
function pixelOf(s: ReturnType<typeof scene>, x: number, y: number, z: number): [number, number] {
  const v = s.view, vx = v[0] * x + v[4] * y + v[8] * z + v[12], vy = v[1] * x + v[5] * y + v[9] * z + v[13], vz = v[2] * x + v[6] * y + v[10] * z + v[14];
  const uv = projectView(s.proj, vx, vy, vz)!;
  return [Math.floor(uv[0] * W), Math.floor(uv[1] * H)];
}

const propsAt = (lift: number): Box[] => [
  { min: [-3, lift, -1], max: [-1.5, lift + 1.5, 0.5] }, // over the polished patch (x < 0)
  { min: [1.5, lift, -1], max: [3, lift + 1.5, 0.5] }, // over the matte patch
];

test('octahedral normals and view positions round-trip', () => {
  for (const n of [[0, 1, 0], [0, 0, 1], [0, 0, -1], [0.6, -0.48, 0.64], [-0.36, 0.48, -0.8]]) {
    const [x, y] = encodeOctahedral(n[0], n[1], n[2]);
    const d = decodeOctahedral(x, y);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(d[k] - n[k]) < 1e-9, `${n} → ${d}`);
  }
  const s = scene([]);
  const p = viewPosition(s.params.invProj, 0.3, 0.7, 0.02);
  const uv = projectView(s.params.proj, p[0], p[1], p[2])!;
  assert.ok(Math.abs(uv[0] - 0.3) < 1e-6 && Math.abs(uv[1] - 0.7) < 1e-6, `${uv}`);
});

for (const orthographic of [false, true]) {
  test(`${orthographic ? 'orthographic' : 'perspective'}: the polished patch reflects the prop where its mirror image is drawn, and follows it when raised; the matte one does not`, () => {
    for (const lift of [0.4, 1.0]) {
      const s = scene(propsAt(lift), orthographic);
      const trace = new Float32Array(W * H * 4);
      ssrTrace(s.frame, s.params, trace);
      // The prop's front-bottom edge, mirrored across the floor, a little inside it: where its reflection is drawn.
      const [mx, my] = pixelOf(s, -2.25, -(lift + 0.3), 0.5);
      const at = (x: number, y: number): number[] => [...trace.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)];
      const r = at(mx, my);
      assert.ok(r[3] > 0.5, `lift ${lift}: confidence ${r[3]} at the mirror image (${mx}, ${my})`);
      assert.ok(Math.abs(r[0] / r[3] - BRIGHT) < 0.5, `lift ${lift}: reflected colour ${r[0] / r[3]}`);
      // The matte patch takes none, anywhere.
      let matte = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          if (s.frame.surface[i * 4 + 3] > 0 && s.frame.surface[i * 4 + 2] >= SSR_MAX_ROUGHNESS && trace[i * 4 + 3] > 0) matte++;
        }
      }
      assert.equal(matte, 0, 'no reflection on the matte patch');
    }
    // Raised, the reflection is drawn lower on the screen: the mirror image moved down with the prop moving up.
    const low = pixelOf(scene(propsAt(0.4), orthographic), -2.25, -0.7, 0.5), high = pixelOf(scene(propsAt(1.0), orthographic), -2.25, -1.3, 0.5);
    assert.ok(high[1] > low[1], `${low} → ${high}`);
  });
}

test('the composite replaces the environment\'s share by the reflection, and a miss leaves the pixel exactly', () => {
  const s = scene(propsAt(0.4));
  const trace = new Float32Array(W * H * 4), color = new Float32Array(W * H * 4), out = new Float32Array(W * H * 4);
  ssrTrace(s.frame, s.params, trace);
  for (let i = 0; i < W * H; i++) for (let k = 0; k < 3; k++) color[i * 4 + k] = s.frame.opaque[i * 4 + k] + s.envSpecular[i * 4 + k];
  for (let i = 0; i < W * H; i++) color[i * 4 + 3] = 1;
  ssrComposite(s.frame, color, s.envSpecular, trace, 1, out);
  let misses = 0, hits = 0;
  for (let i = 0; i < W * H; i++) {
    const c = trace[i * 4 + 3];
    if (c === 0) {
      misses++;
      for (let k = 0; k < 4; k++) assert.ok(Math.abs(out[i * 4 + k] - color[i * 4 + k]) < 1e-12);
    } else {
      if (c > 0.99) hits++;
      // The environment's term scaled down by the confidence, the reflection in its place (alpha 1 here).
      for (let k = 0; k < 3; k++) {
        const want = color[i * 4 + k] - c * s.envSpecular[i * 4 + k] + s.frame.surface[i * 4 + 3] * trace[i * 4 + k];
        assert.ok(Math.abs(out[i * 4 + k] - want) < 1e-6);
      }
    }
  }
  assert.ok(misses > 0 && hits > 0, `${misses} misses, ${hits} hits`);
});

test('on a partly covered pixel (a transparent canvas) the added term is scaled by its coverage, which is kept', () => {
  const s = scene(propsAt(0.4));
  const trace = new Float32Array(W * H * 4), out1 = new Float32Array(W * H * 4), outHalf = new Float32Array(W * H * 4);
  ssrTrace(s.frame, s.params, trace);
  const opaque = new Float32Array(W * H * 4), half = new Float32Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    for (let k = 0; k < 3; k++) { opaque[i * 4 + k] = s.frame.opaque[i * 4 + k] + s.envSpecular[i * 4 + k]; half[i * 4 + k] = opaque[i * 4 + k] * 0.5; }
    opaque[i * 4 + 3] = 1; half[i * 4 + 3] = 0.5;
  }
  ssrComposite(s.frame, opaque, s.envSpecular, trace, 1, out1);
  ssrComposite(s.frame, half, s.envSpecular, trace, 1, outHalf);
  // Premultiplied: the half-covered result is the covered one at half coverage.
  for (let i = 0; i < W * H * 4; i++) assert.ok(Math.abs(outHalf[i] - out1[i] * 0.5) < 1e-6, `${i}: ${outHalf[i]} vs ${out1[i] * 0.5}`);
});

test('at half resolution the reflection stays on the polished patch and keeps its colour; matte pixels keep theirs exactly', () => {
  const s = scene(propsAt(0.4));
  const [tw, th] = [Math.ceil(W / 2), Math.ceil(H / 2)];
  const trace = new Float32Array(tw * th * 4), color = new Float32Array(W * H * 4), out = new Float32Array(W * H * 4);
  ssrTrace(s.frame, s.params, trace, 0.5);
  for (let i = 0; i < W * H; i++) {
    for (let k = 0; k < 3; k++) color[i * 4 + k] = s.frame.opaque[i * 4 + k] + s.envSpecular[i * 4 + k];
    color[i * 4 + 3] = 1;
  }
  ssrComposite(s.frame, color, s.envSpecular, trace, 0.5, out);
  let matte = 0, reflected = 0;
  for (let i = 0; i < W * H; i++) {
    const rough = s.frame.surface[i * 4 + 2];
    if (s.frame.depth[i] > 0 && s.frame.surface[i * 4 + 3] > 0 && rough >= SSR_MAX_ROUGHNESS) {
      matte++;
      for (let k = 0; k < 3; k++) assert.equal(out[i * 4 + k], color[i * 4 + k], 'a matte pixel, even beside the polished patch');
    }
  }
  // The mirror image still shows the prop's colour, not a darkened one.
  const [mx, my] = pixelOf(s, -2.25, -0.7, 0.5);
  for (let y = my - 1; y <= my + 1; y++) {
    for (let x = mx - 1; x <= mx + 1; x++) {
      const o = (y * W + x) * 4;
      if (out[o] > 3) reflected++;
    }
  }
  assert.ok(matte > 100 && reflected >= 6, `${matte} matte pixels, ${reflected} of 9 reflecting around the mirror image`);
});

test('sky, surfaces without a specular weight, and rays leaving the screen take no reflection', () => {
  const s = scene(propsAt(0.4));
  const trace = new Float32Array(W * H * 4);
  ssrTrace(s.frame, { ...s.params, maxDistance: 0.01 }, trace);
  assert.ok(trace.every((v, i) => i % 4 !== 3 || v === 0), 'a ray too short to reach anything');
  ssrTrace(s.frame, s.params, trace);
  for (let i = 0; i < W * H; i++) {
    if (s.frame.depth[i] === 0 || s.frame.surface[i * 4 + 3] === 0) assert.equal(trace[i * 4 + 3], 0);
  }
});

test('at half resolution a trace pixel reads one pixel found in integers: a bare floor of odd size reflects nothing', () => {
  // A trace pixel's centre is a corner of four frame pixels there; picking one by rounding, with the ray starting at
  // the corner, made the floor hit itself in whole rows (117 × 71: row 15).
  for (const [w, h] of [[117, 71], [160, 96], [121, 73]]) {
    const s = scene([], false, w, h);
    const tw = Math.ceil(w / 2), th = Math.ceil(h / 2), trace = new Float32Array(tw * th * 4);
    ssrTrace(s.frame, s.params, trace, 0.5);
    let hits = 0;
    for (let i = 0; i < tw * th; i++) if (trace[i * 4 + 3] > 0) hits++;
    assert.equal(hits, 0, `${w} × ${h}: ${hits} trace pixels reflect`);
  }
});
