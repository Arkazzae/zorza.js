// The direction of a pixel's view ray as the background and volume shaders compute it from the inverse view-projection,
// in f32, against the ray worked out from the camera's own basis. The WGSL and GLSL statements are evaluated by the
// small interpreter below, which rounds every operation to f32.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_TEXTURE_WGSL } from '../../shaders/background.wgsl.ts';
import { backgroundFragmentGlsl } from '../../shaders/gl/background.glsl.ts';
import { volumeCompositeGlsl, volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';
import { volumeCompositeWgsl, volumeMarchWgsl } from '../../shaders/volume.wgsl.ts';
import { createCamera, updateCamera, type Camera, type CameraOptions } from '../../src/scene-contract/camera.ts';

type Value = number[];
const f = Math.fround;

/** `vecN(a, b, …)`, `normalize`, `+ − *`, swizzles, `m * v` and `m[column]` over f32 values. */
function evaluate(source: string, names: Record<string, Value>, matrix: Float32Array): Value {
  const tokens = source.match(/[A-Za-z_][\w.]*|\d+(\.\d+)?|[()[\]*+,-]/g)!;
  let at = 0;
  const next = (): string => tokens[at++];
  const zip = (a: Value, b: Value, op: (x: number, y: number) => number): Value =>
    Array.from({ length: Math.max(a.length, b.length) }, (_, i) => f(op(a.length === 1 ? a[0] : a[i], b.length === 1 ? b[0] : b[i])));
  const transform = (v: Value): Value => [0, 1, 2, 3].map((r) => f(f(f(matrix[r] * v[0]) + f(matrix[4 + r] * v[1])) + f(f(matrix[8 + r] * v[2]) + f(matrix[12 + r] * v[3]))));
  const primary = (): Value => {
    const t = next();
    if (t === '(') { const v = sum(); next(); return v; }
    if (t === '-') return primary().map((x) => -x);
    if (/^\d/.test(t)) return [Number(t)];
    if (/\.(invViewProj|inverseViewProjection|inverse)$/.test(t)) {
      if (tokens[at] === '[') { at++; const column = Number(next()); next(); return Array.from(matrix.subarray(column * 4, column * 4 + 4)); }
      assert.equal(next(), '*');
      return transform(primary());
    }
    if (tokens[at] === '(') {
      at++;
      const args: Value[] = [sum()];
      while (next() === ',') args.push(sum());
      if (t === 'normalize') { const l = f(Math.hypot(...args[0])); return args[0].map((x) => f(x / l)); }
      assert.match(t, /^vec[234]f?$/, `the interpreter does not know ${t}`);
      return args.flat();
    }
    const [name, swizzle] = t.split('.');
    const value = names[name] ?? assert.fail(`unknown name ${name}`);
    return swizzle === undefined ? value : [...swizzle].map((c) => value['xyzw'.indexOf(c)]);
  };
  const product = (): Value => { let v = primary(); while (tokens[at] === '*') { at++; v = zip(v, primary(), (x, y) => x * y); } return v; };
  const sum = (): Value => {
    let v = product();
    while (tokens[at] === '+' || tokens[at] === '-') { const op = next(); v = zip(v, product(), (x, y) => (op === '+' ? x + y : x - y)); }
    return v;
  };
  return sum();
}

/** Runs the declarations of the shader function `signature` up to its `return`, and returns the value `result` names. */
function run(text: string, signature: string, result: string, arg: Record<string, Value>, matrix: Float32Array): Value {
  const start = text.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found`);
  const body = text.slice(text.indexOf('{', start) + 1, text.indexOf('\n}', start)).replace(/\/\/.*$/gm, '');
  const names = { ...arg };
  for (const [, name, expression] of body.matchAll(/(?:let|vec[34]) (\w+) = ([^;]+);/g)) names[name] = evaluate(expression, names, matrix);
  return result === 'return' ? evaluate(/return ([^;]+);/.exec(body)![1], names, matrix) : names[result];
}

const topLeft = (ndc: number[]): Value => [ndc[0] * 0.5 + 0.5, 0.5 - ndc[1] * 0.5];
const bottomLeft = (ndc: number[]): Value => [ndc[0] * 0.5 + 0.5, ndc[1] * 0.5 + 0.5];

const SHADERS: readonly (readonly [name: string, direction: (ndc: number[], matrix: Float32Array) => Value])[] = [
  ['background WGSL', (ndc, m) => run(BACKGROUND_TEXTURE_WGSL, 'fn worldDir(', 'd', { ndc }, m)],
  ['background GLSL', (ndc, m) => run(backgroundFragmentGlsl(null, ''), 'vec3 worldDir(', 'd', { ndc }, m)],
  // uv from the top left in WGSL, from the bottom left in GLSL.
  ['volume WGSL', (ndc, m) => run(volumeMarchWgsl(false), 'fn viewRayDirection(', 'return', { uv: topLeft(ndc) }, m)],
  ['volume GLSL', (ndc, m) => run(volumeMarchGlsl(false), 'vec3 viewRayDirection(', 'return', { uv: bottomLeft(ndc) }, m)],
  ['volume history WGSL', (ndc, m) => run(volumeCompositeWgsl(false, true), 'fn historyRayDirection(', 'return', { uv: topLeft(ndc) }, m)],
  ['volume history GLSL', (ndc, m) => run(volumeCompositeGlsl(false, true), 'vec3 historyRayDirection(', 'return', { uv: bottomLeft(ndc) }, m)],
];

const unit = (a: number[]): number[] => a.map((v) => v / Math.hypot(...a));
const cross = (a: number[], b: number[]): number[] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

const CAMERAS: readonly (readonly [string, CameraOptions, number])[] = [
  ['perspective, infinite far', { fovY: 1, near: 0.05 }, 0],
  ['orthographic', { projection: 'orthographic', height: 8, near: 0.1, far: 1000 }, 0],
  ['orthographic, shallow', { projection: 'orthographic', height: 8, near: 0.1, far: 10 }, 0],
  // An eye of a stereo pair: the projection's centre moved sideways.
  ['off-axis', { fovY: 1, near: 0.1 }, 0.3],
];

test('a view ray keeps its direction far from the origin', () => {
  const look = unit([1, 0.2, -2]), right = unit(cross(look, [0, 1, 0])), up = cross(right, look), aspect = 16 / 9;
  for (const [name, options, shift] of CAMERAS) for (const distance of [0, 1000, 5000, 20000]) {
    const at = [distance, 10, 0.7 * distance];
    const camera: Camera = createCamera({ ...options, position: at as [number, number, number], target: at.map((v, k) => v + 5 * look[k]) as [number, number, number] });
    if (shift !== 0) camera.lens = (proj) => { proj[8] = shift; };
    updateCamera(camera, aspect);
    const t = Math.tan(0.5);
    for (const x of [-1, -0.3, 0.6, 1]) for (const y of [-1, 0.1, 1]) {
      // Orthographic rays are parallel; an off-axis centre moves the ray's tangent by shift / proj[0].
      const truth = camera.projection === 'orthographic' ? look
        : unit(look.map((v, k) => v + right[k] * (x + shift) * t * aspect + up[k] * y * t));
      for (const [shader, direction] of SHADERS) {
        const d = direction([x, y], camera.invViewProj);
        const error = Math.hypot(...d.map((v, k) => v - truth[k]));
        // A tenth of a pixel of a 1080-row view of 1 radian.
        assert.ok(error < 1e-4, `${shader}, ${name}, ${distance} m, ndc ${x} ${y}: off by ${error} rad`);
      }
    }
  }
});
