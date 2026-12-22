// The PLY layout the 3D Gaussian Splatting work writes (B. Kerbl et al., "3D Gaussian Splatting for Real-Time
// Radiance Field Rendering", 2023): one `vertex` element of float properties in binary little endian, with the centre
// (x, y, z), the degree-0 spherical harmonic colour (f_dc_0..2), an opacity logit, the natural logarithm of three
// axis scales (scale_0..2) and a rotation quaternion, w first (rot_0..3). f_rest_* (degrees 1 to 3) is counted and
// skipped. src/exchange/ply.ts reads meshes and drops properties it does not know, so it does not fit.
// Coordinates are kept as the file has them.

import { fail } from '../../src/core/assert.ts';

/** The constant degree-0 real spherical harmonic, 1 / (2 sqrt(pi)). */
export const SH0 = 0.5 / Math.sqrt(Math.PI);

/** Numbers of f_rest_* properties of degrees 0 to 3: 3 channels times ((degree + 1)^2 - 1). */
const REST_COUNTS = [0, 9, 24, 45];

const REQUIRED = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
const SIZES: Readonly<Record<string, number>> = {
  char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2,
  int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8,
};
const MAX_HEADER = 1 << 16;

export interface SplatLimits {
  /** The most splats to accept; checked against the header before anything is allocated. */
  readonly maxSplats: number;
}

export interface SplatScene {
  readonly count: number;
  /** x, y, z per splat. */
  readonly positions: Float32Array;
  /** World covariance per splat: xx, xy, xz, yy, yz, zz. */
  readonly covariances: Float32Array;
  /** RGBA per splat: the degree-0 colour as the training images encode it, and the opacity. */
  readonly colors: Uint8Array;
  /** Degree of the spherical harmonics the file holds; only degree 0 is used. */
  readonly fileDegree: number;
}

interface Header { count: number; stride: number; body: number; offsets: number[]; degree: number }

function readHeader(bytes: Uint8Array, limits: SplatLimits): Header {
  const fn = 'readSplatPly';
  const text = new TextDecoder('latin1').decode(bytes.subarray(0, MAX_HEADER));
  const end = /(^|\n)end_header\r?\n/.exec(text);
  if (!text.startsWith('ply') || !end) fail(`${fn}: not a PLY file, or the header has no end_header within ${MAX_HEADER} bytes`);
  const lines = text.slice(0, end.index).split('\n').map((l) => l.trim().split(/\s+/));
  let count = -1, stride = 0, format = '';
  const at = new Map<string, { offset: number; type: string }>();
  for (const w of lines.slice(1)) {
    if (w[0] === 'format') format = w[1];
    else if (w[0] === 'element') {
      if (w[1] !== 'vertex' || count >= 0) fail(`${fn}: expected one element 'vertex', found '${w[1]}'`);
      count = /^\d+$/.test(w[2] ?? '') ? Number(w[2]) : -1;
      if (!Number.isSafeInteger(count) || count < 1) fail(`${fn}: element 'vertex' has a bad count '${w[2]}'`);
    } else if (w[0] === 'property') {
      const size = Object.hasOwn(SIZES, w[1]) ? SIZES[w[1]] : undefined;
      if (count < 0 || size === undefined || w.length !== 3) fail(`${fn}: unsupported property line '${w.join(' ')}'`);
      if (at.has(w[2])) fail(`${fn}: property '${w[2]}' appears twice`);
      at.set(w[2], { offset: stride, type: w[1] });
      stride += size;
    }
  }
  if (format !== 'binary_little_endian') fail(`${fn}: format '${format}' is not read; 3D Gaussian Splatting writes binary_little_endian`);
  if (count < 0) fail(`${fn}: no element 'vertex'`);
  if (count > limits.maxSplats) fail(`${fn}: ${count} splats, more than the limit of ${limits.maxSplats}`);
  const offsets = REQUIRED.map((name) => {
    const p = at.get(name) ?? fail(`${fn}: property '${name}' is missing`);
    if (p.type !== 'float' && p.type !== 'float32') fail(`${fn}: property '${name}' is ${p.type}, expected float`);
    return p.offset;
  });
  let rest = 0;
  for (const name of at.keys()) if (name.startsWith('f_rest_')) rest++;
  const degree = REST_COUNTS.indexOf(rest);
  for (let i = 0; i < rest && degree >= 0; i++) if (!at.has(`f_rest_${i}`)) fail(`${fn}: property 'f_rest_${i}' is missing`);
  if (degree < 0) fail(`${fn}: ${rest} f_rest properties; degrees 0 to 3 have ${REST_COUNTS.join(', ')}`);
  const body = end.index + end[0].length;
  if (bytes.length - body !== count * stride) {
    fail(`${fn}: ${count} splats of ${stride} bytes need ${count * stride} bytes of data, the file has ${bytes.length - body}`);
  }
  return { count, stride, body, offsets, degree };
}

/** Reads a splat scene. A missing property, a bad count or a value that is not finite refuses the whole file. */
export function readSplatPly(bytes: Uint8Array, limits: SplatLimits): SplatScene {
  const fn = 'readSplatPly';
  if (!Number.isSafeInteger(limits.maxSplats) || limits.maxSplats < 1) fail(`${fn}: maxSplats must be a positive integer`);
  const { count, stride, body, offsets, degree } = readHeader(bytes, limits);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const positions = new Float32Array(count * 3), covariances = new Float32Array(count * 6), colors = new Uint8Array(count * 4);
  const v = new Float64Array(REQUIRED.length);
  const bad = (i: number, what: string): never => fail(`${fn}: splat ${i}: ${what}`);
  for (let i = 0; i < count; i++) {
    const row = body + i * stride;
    for (let p = 0; p < v.length; p++) {
      v[p] = view.getFloat32(row + offsets[p], true);
      if (!Number.isFinite(v[p])) bad(i, `'${REQUIRED[p]}' is not finite`);
    }
    positions[i * 3] = v[0]; positions[i * 3 + 1] = v[1]; positions[i * 3 + 2] = v[2];
    for (let c = 0; c < 3; c++) colors[i * 4 + c] = Math.round(Math.min(1, Math.max(0, 0.5 + SH0 * v[3 + c])) * 255);
    colors[i * 4 + 3] = Math.round(255 / (1 + Math.exp(-v[6])));
    const length = Math.hypot(v[10], v[11], v[12], v[13]);
    if (!(length > 0)) bad(i, 'the rotation quaternion is zero');
    const w = v[10] / length, x = v[11] / length, y = v[12] / length, z = v[13] / length;
    // Columns of the rotation matrix, each scaled by its axis: sigma = M M^T.
    const sx = Math.exp(v[7]), sy = Math.exp(v[8]), sz = Math.exp(v[9]);
    const a = (1 - 2 * (y * y + z * z)) * sx, b = 2 * (x * y - w * z) * sy, c = 2 * (x * z + w * y) * sz;
    const d = 2 * (x * y + w * z) * sx, e = (1 - 2 * (x * x + z * z)) * sy, f = 2 * (y * z - w * x) * sz;
    const g = 2 * (x * z - w * y) * sx, h = 2 * (y * z + w * x) * sy, k = (1 - 2 * (x * x + y * y)) * sz;
    const o = i * 6;
    covariances[o] = a * a + b * b + c * c;
    covariances[o + 1] = a * d + b * e + c * f;
    covariances[o + 2] = a * g + b * h + c * k;
    covariances[o + 3] = d * d + e * e + f * f;
    covariances[o + 4] = d * g + e * h + f * k;
    covariances[o + 5] = g * g + h * h + k * k;
    if (!Number.isFinite(covariances[o] + covariances[o + 3] + covariances[o + 5])) bad(i, 'a scale is too large');
  }
  return { count, positions, covariances, colors, fileDegree: degree };
}
