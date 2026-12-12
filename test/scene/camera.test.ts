// The camera's two projections. The orthographic matrix is checked against a reference written from its
// definition (look-at basis, view height, aspect, near and far), in doubles. Also covered: the frustum
// planes (a real far plane only under the orthographic projection), rays from invViewProj, the view-depth
// formula the shaders read from the projection matrix, switching projection between frames, the option
// checks and no allocation per frame (camera-alloc-probe.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamera, lookAt, updateCamera, updateCameraSize, type Camera, type CameraProjection } from '../../src/scene-contract/camera.ts';
import { EngineError } from '../../src/core/assert.ts';
import * as ray from '../../src/core/math/ray.ts';
import * as mat4 from '../../src/core/math/mat4.ts';
import { rayFromCss } from '../../src/input/picking.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const EYE = [7, 9, 11], TARGET = [1, 0.5, -2];

/** Right, up and forward of a camera at `eye` looking at `target` with +Y up, in doubles. */
function basis(eye: number[], target: number[]): { r: number[]; u: number[]; f: number[] } {
  const d = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const dl = Math.hypot(d[0], d[1], d[2]);
  const f = d.map((v) => v / dl);
  const rx = -f[2], rz = f[0], rl = Math.hypot(rx, rz);
  const r = [rx / rl, 0, rz / rl];
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  return { r, u, f };
}

/** World point at view offset (x right, y up, depth forward) from the eye. */
function at(b: ReturnType<typeof basis>, x: number, y: number, depth: number): number[] {
  return [0, 1, 2].map((i) => EYE[i] + b.r[i] * x + b.u[i] * y + b.f[i] * depth);
}

/** Clip coordinates of world point p through viewProj, in doubles. */
function clip(m: ArrayLike<number>, p: number[]): number[] {
  return [0, 1, 2, 3].map((i) => m[i] * p[0] + m[4 + i] * p[1] + m[8 + i] * p[2] + m[12 + i]);
}

function ortho(aspect = 16 / 9): Camera {
  const cam = createCamera({ projection: 'orthographic', height: 8, near: 0.5, far: 60 });
  lookAt(cam, EYE[0], EYE[1], EYE[2], TARGET[0], TARGET[1], TARGET[2]);
  updateCamera(cam, aspect);
  return cam;
}

const rng = (() => { let x = 987654321; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 4294967296; }; })();

test('orthographic: NDC x and y follow the view offset at any depth, depth falls linearly from near (1) to far (0)', () => {
  const aspect = 16 / 9, cam = ortho(aspect), b = basis(EYE, TARGET);
  const hh = cam.height / 2, hw = hh * aspect;
  let worst = 0;
  for (let i = 0; i < 300; i++) {
    const x = (rng() * 2 - 1) * hw * 1.2, y = (rng() * 2 - 1) * hh * 1.2, d = cam.near + rng() * (cam.far - cam.near);
    const c = clip(cam.viewProj, at(b, x, y, d));
    assert.ok(Math.abs(c[3] - 1) < 1e-6, 'w stays 1');
    worst = Math.max(worst, Math.abs(c[0] - x / hw), Math.abs(c[1] - y / hh), Math.abs(c[2] - (cam.far - d) / (cam.far - cam.near)));
    // The same offset further along the view axis lands on the same pixel.
    const c2 = clip(cam.viewProj, at(b, x, y, cam.near + (d - cam.near) * 0.25));
    worst = Math.max(worst, Math.abs(c2[0] - c[0]), Math.abs(c2[1] - c[1]));
  }
  assert.ok(worst < 2e-5, `worst NDC error ${worst}`);
  assert.equal(cam.proj[15], 1); assert.equal(cam.proj[11], 0);
  // A wider canvas shows more world sideways and the same height.
  const wide = ortho(3);
  const p = at(b, 1, 1, 10);
  assert.ok(Math.abs(clip(wide.viewProj, p)[0] - 1 / (hh * 3)) < 1e-6);
  assert.ok(Math.abs(clip(wide.viewProj, p)[1] - 1 / hh) < 1e-6);
});

test('frustum planes: the orthographic box rejects each face, perspective keeps a far plane that always passes', () => {
  const aspect = 1.5, cam = ortho(aspect), b = basis(EYE, TARGET);
  const hh = cam.height / 2, hw = hh * aspect, mid = (cam.near + cam.far) / 2;
  const failed = (planes: Float32Array, p: number[]): number[] => {
    const out: number[] = [];
    for (let k = 0; k < 6; k++) if (planes[k * 4] * p[0] + planes[k * 4 + 1] * p[1] + planes[k * 4 + 2] * p[2] + planes[k * 4 + 3] < 0) out.push(k);
    return out;
  };
  const e = 0.01;
  assert.deepEqual(failed(cam.planes, at(b, 0, 0, mid)), []);
  assert.deepEqual(failed(cam.planes, at(b, -hw + e, -hh + e, cam.near + e)), []);
  assert.deepEqual(failed(cam.planes, at(b, hw - e, hh - e, cam.far - e)), []);
  assert.deepEqual(failed(cam.planes, at(b, -hw - e, 0, mid)), [0]);
  assert.deepEqual(failed(cam.planes, at(b, hw + e, 0, mid)), [1]);
  assert.deepEqual(failed(cam.planes, at(b, 0, -hh - e, mid)), [2]);
  assert.deepEqual(failed(cam.planes, at(b, 0, hh + e, mid)), [3]);
  assert.deepEqual(failed(cam.planes, at(b, 0, 0, cam.near - e)), [4]);
  assert.deepEqual(failed(cam.planes, at(b, 0, 0, cam.far + e)), [5]);
  // Plane distances are in world units: the far plane sits `far` along the view axis.
  const f5 = at(b, 0, 0, cam.far);
  assert.ok(Math.abs(cam.planes[20] * f5[0] + cam.planes[21] * f5[1] + cam.planes[22] * f5[2] + cam.planes[23]) < 1e-3);
  const persp = createCamera(1, 0.1);
  lookAt(persp, EYE[0], EYE[1], EYE[2], TARGET[0], TARGET[1], TARGET[2]);
  updateCamera(persp, aspect);
  assert.deepEqual(failed(persp.planes, at(b, 0, 0, 1e6)), [], 'no far plane under perspective');
});

test('orthographic rays: forward direction, origin on the near plane under the pixel, a pick through invViewProj', () => {
  const aspect = 4 / 3, cam = ortho(aspect), b = basis(EYE, TARGET);
  const hh = cam.height / 2, hw = hh * aspect;
  const r = ray.create();
  for (const [nx, ny] of [[0, 0], [0.5, -0.25], [-1, 1], [0.9, 0.9]]) {
    ray.fromNdc(r, cam.invViewProj, nx, ny);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(r[3 + i] - b.f[i]) < 1e-5, `direction ${i} at ${nx}, ${ny}`);
    const o = at(b, nx * hw, ny * hh, cam.near);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(r[i] - o[i]) < 1e-4, `origin ${i} at ${nx}, ${ny}: ${r[i]} vs ${o[i]}`);
  }
  // CSS (600, 150) on an 800 × 600 canvas is NDC (0.5, 0.5): a small box 40 m along that ray is hit, one beside it missed.
  rayFromCss(r, 600, 150, 800, 600, cam.invViewProj);
  const c = at(b, 0.5 * hw, 0.5 * hh, 40);
  const box = (dx: number): number[] => [c[0] - 0.2 + dx, c[1] - 0.2, c[2] - 0.2, c[0] + 0.2 + dx, c[1] + 0.2, c[2] + 0.2];
  const t = ray.intersectAabb(r, box(0));
  assert.ok(Math.abs(t - (40 - cam.near)) < 0.4, `hit at ${t}`);
  assert.equal(ray.intersectAabb(r, box(1)), -1);
});

test('view depth from NDC depth: the formula the shaders read from proj gives near / z under perspective, linear under orthographic', () => {
  // depth = (proj[14] − z·proj[15]) / (proj[10] − z·proj[11]); proj[15] is 1 only for orthographic.
  const depth = (p: Float32Array, z: number): number => (p[14] - z * p[15]) / (p[10] - z * p[11]);
  const b = basis(EYE, TARGET);
  for (const projection of ['perspective', 'orthographic'] as CameraProjection[]) {
    const cam = createCamera({ projection, fovY: 0.9, height: 8, near: 0.5, far: 60 });
    lookAt(cam, EYE[0], EYE[1], EYE[2], TARGET[0], TARGET[1], TARGET[2]);
    updateCamera(cam, 1.25);
    assert.equal(cam.proj[15], projection === 'orthographic' ? 1 : 0);
    for (let i = 0; i < 100; i++) {
      const d = cam.near + rng() * 50;
      const c = clip(cam.viewProj, at(b, (rng() - 0.5) * 4, (rng() - 0.5) * 4, d));
      const z = Math.fround(c[2] / c[3]);
      const got = depth(cam.proj, z);
      if (projection === 'perspective') assert.equal(got, cam.proj[14] / z, 'exactly near / z');
      assert.ok(Math.abs(got - d) < 1e-5 * (projection === 'perspective' ? d : cam.far), `${projection}: ${got} vs ${d} (z ${z})`);
    }
    assert.ok(Math.abs(depth(cam.proj, 1) - cam.near) < 1e-5, `near: ${depth(cam.proj, 1)}`);
    if (projection === 'perspective') assert.equal(depth(cam.proj, 0), Infinity);
    else assert.ok(Math.abs(depth(cam.proj, 0) - cam.far) < 1e-5 * cam.far, `far: ${depth(cam.proj, 0)}`);
  }
});

test('the projection can change between frames: each update equals a fresh camera of that projection', () => {
  const cam = createCamera({ fovY: 0.8, near: 0.2, height: 6, far: 90 });
  lookAt(cam, EYE[0], EYE[1], EYE[2], TARGET[0], TARGET[1], TARGET[2]);
  const fresh = (projection: CameraProjection): Camera => {
    const c = createCamera({ projection, fovY: 0.8, near: 0.2, height: 6, far: 90 });
    lookAt(c, EYE[0], EYE[1], EYE[2], TARGET[0], TARGET[1], TARGET[2]);
    updateCamera(c, 1.6);
    return c;
  };
  for (const projection of ['perspective', 'orthographic', 'perspective', 'orthographic'] as CameraProjection[]) {
    cam.projection = projection;
    updateCamera(cam, 1.6);
    const ref = fresh(projection);
    for (const k of ['view', 'proj', 'viewProj', 'invViewProj', 'planes'] as const) assert.deepEqual([...cam[k]], [...ref[k]], `${projection} ${k}`);
  }
  // The old positional form is unchanged.
  const old = createCamera(1, 0.1);
  assert.equal(old.projection, 'perspective'); assert.equal(old.fovY, 1); assert.equal(old.near, 0.1);
});

test('option checks: an unknown projection or an empty orthographic volume throws, at creation and at update', () => {
  const o = (extra: Record<string, unknown>): unknown => createCamera({ projection: 'orthographic', ...extra } as never);
  assert.throws(() => createCamera({ projection: 'fisheye' as never }), /camera\.projection must be 'perspective' or 'orthographic', not fisheye/);
  assert.throws(() => o({ height: 0 }), /orthographic camera\.height must be positive and finite, not 0/);
  assert.throws(() => o({ height: Infinity }), /height/);
  assert.throws(() => o({ near: 0 }), /orthographic camera\.near must be positive, not 0/);
  assert.throws(() => o({ near: 5, far: 5 }), /orthographic camera\.far must be finite and beyond near \(5\), not 5/);
  assert.throws(() => o({ far: Infinity }), /far/);
  assert.throws(() => o({ far: NaN }), /far/);
  // An EngineError, as the scene's other option checks throw.
  assert.throws(() => o({ height: -1 }), EngineError);
  const later = createCamera({ projection: 'orthographic' });
  later.near = -1;
  assert.throws(() => updateCamera(later, 1), EngineError);
  // Perspective ignores height and far.
  updateCamera(createCamera({ height: -1, far: -1 }), 1);
  const cam = createCamera({ projection: 'orthographic' });
  updateCamera(cam, 1);
  cam.height = NaN;
  assert.throws(() => updateCamera(cam, 1), /height/);
  cam.height = 10; cam.projection = 'Orthographic' as never;
  assert.throws(() => updateCamera(cam, 1), /projection/);
});

test('updateCamera allocates nothing under either projection, also when V8 inlines less', () => {
  // In a process of its own with synchronous V8 tiering, so warmup does not race background compilation. The second
  // run limits inlining as a caller that already inlined much does: the orthographic bounds once went to
  // mat4.orthographicReverseZ as arguments there and were boxed, 80 B a frame.
  const script = fileURLToPath(new URL('./camera-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  for (const extra of [[], ['--max-inlined-bytecode-size=100']]) {
    const run = spawnSync(process.execPath, [...flags, ...extra, script], { encoding: 'utf8', timeout: 120_000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, `${extra.join(' ') || 'default flags'}: ${run.stderr || run.signal || 'camera allocation probe failed'}`);
  }
});

test('updateCamera projects exactly as mat4.perspectiveReverseZ and mat4.orthographicReverseZ do', () => {
  const expected = new Float32Array(16);
  for (const aspect of [1, 1.5, 16 / 9, 0.37, 1920 / 1083]) {
    for (const [fovY, height, near, far] of [[0.87, 10, 0.1, 1000], [Math.PI / 3, 2.5, 0.5, 300], [1.2, 7.3, 0.013, 49.9]]) {
      const cam = createCamera({ fovY, height, near, far });
      updateCamera(cam, aspect);
      mat4.perspectiveReverseZ(expected, fovY, aspect, near);
      assert.deepEqual(cam.proj, expected, `perspective ${fovY} ${aspect} ${near}`);
      cam.projection = 'orthographic';
      updateCamera(cam, aspect);
      const h = height * 0.5, w = h * aspect;
      mat4.orthographicReverseZ(expected, -w, w, -h, h, near, far);
      assert.deepEqual(cam.proj, expected, `orthographic ${height} ${aspect} ${near} ${far}`);
    }
  }
});

test('updateCameraSize(cam, w, h) is updateCamera(cam, w / h) to the bit, h = 0 included (an Infinity or NaN aspect)', () => {
  // The renderers pass the output size instead of the aspect (no double crosses the call); the division is the same
  // one in the same order, so every matrix is the same bits, and a zero height gives what w / h gave before.
  const bits = (m: Float32Array): string => Buffer.from(m.buffer, m.byteOffset, m.byteLength).toString('hex');
  const sizes: [number, number][] = [[1920, 1080], [1280, 720], [1366, 768], [641, 359], [3, 7], [1, 1], [800, 0], [0, 0]];
  for (const projection of ['perspective', 'orthographic'] as const) {
    for (const [w, h] of sizes) {
      const a = createCamera({ projection, fovY: 0.9, near: 0.1, far: 500, height: 12 }), b = createCamera({ projection, fovY: 0.9, near: 0.1, far: 500, height: 12 });
      for (const c of [a, b]) lookAt(c, 3.25, 2.5, -7.75, 0.5, 1, 0.25);
      let ra: unknown = null, rb: unknown = null;
      try { updateCamera(a, w / h); } catch (e) { ra = e; }
      try { updateCameraSize(b, w, h); } catch (e) { rb = e; }
      assert.equal(String(rb), String(ra), `${projection} ${w}x${h}: the same outcome`);
      if (ra !== null) continue;
      assert.ok(Object.is(b.aspect, a.aspect), `${projection} ${w}x${h}: aspect ${b.aspect} vs ${a.aspect}`);
      for (const k of ['view', 'proj', 'viewProj', 'invViewProj', 'planes'] as const) {
        assert.equal(bits(b[k] as Float32Array), bits(a[k] as Float32Array), `${projection} ${w}x${h}: ${k}`);
      }
    }
  }
});
