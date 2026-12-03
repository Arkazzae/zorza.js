// Volume, centroid and waterplane area below a plane in the shape's local
// frame. The plane has a unit outward normal and signed offset (n·x = d).
// Scratch arrays are shared by the sequential physics step.

import { atan2Into } from './math.ts';
import { SHAPE_BOX, SHAPE_CAPSULE, SHAPE_CYLINDER, SHAPE_HULL, SHAPE_SPHERE, type Shape } from './shapes.ts';

export const SUB_VOLUME = 0, SUB_X = 1, SUB_Y = 2, SUB_Z = 3, SUB_AREA = 4;
export const SUBMERGED_SIZE = 5;

const boxStart = new Int32Array([0, 4, 8, 12, 16, 20, 24]);
// Corner i has a positive coordinate on each axis whose bit is set.
const boxFaces = new Int32Array([
  0, 2, 3, 1, 4, 5, 7, 6, 0, 1, 5, 4,
  2, 6, 7, 3, 0, 4, 6, 2, 1, 3, 7, 5,
]);
const boxVertices = new Float64Array(24);
const triangle = new Float64Array(9);
const clipped = new Float64Array(12);

function fullShape(shape: Shape, out: Float64Array): void {
  out[SUB_VOLUME] = shape.volume;
  out[SUB_X] = shape.com[0]; out[SUB_Y] = shape.com[1]; out[SUB_Z] = shape.com[2];
}

function sphereCap(shape: Shape, plane: Float64Array, out: Float64Array): void {
  const radius = shape.radius, height = plane[3] + radius;
  if (height <= 0) return;
  if (height >= 2 * radius) { fullShape(shape, out); return; }
  const rest = 2 * radius - height;
  const heightTerm = radius - height / 3;
  const centroid = -rest * rest / (4 * heightTerm);
  out[SUB_VOLUME] = Math.PI * height * height * heightTerm;
  out[SUB_X] = centroid * plane[0]; out[SUB_Y] = centroid * plane[1]; out[SUB_Z] = centroid * plane[2];
  out[SUB_AREA] = Math.PI * height * rest;
}

/** Adds a triangle's contribution with the origin on the waterplane. */
function clipTriangle(plane: Float64Array, moments: Float64Array): void {
  const nx = plane[0], ny = plane[1], nz = plane[2];
  let prev = 6;
  let prevSide = nx * triangle[6] + ny * triangle[7] + nz * triangle[8];
  let count = 0, entry = -1, exit = -1;
  for (let cur = 0; cur < triangle.length; cur += 3) {
    const x = triangle[cur], y = triangle[cur + 1], z = triangle[cur + 2];
    const side = nx * x + ny * y + nz * z;
    if ((side <= 0) !== (prevSide <= 0)) {
      const t = prevSide / (prevSide - side);
      if (side <= 0) entry = count;
      else exit = count;
      clipped[count++] = triangle[prev] + t * (x - triangle[prev]);
      clipped[count++] = triangle[prev + 1] + t * (y - triangle[prev + 1]);
      clipped[count++] = triangle[prev + 2] + t * (z - triangle[prev + 2]);
    }
    if (side <= 0) { clipped[count++] = x; clipped[count++] = y; clipped[count++] = z; }
    prev = cur;
    prevSide = side;
  }
  if (entry >= 0 && exit >= 0) {
    // The cap traverses the cut in the opposite direction to the clipped face.
    const ax = clipped[entry], ay = clipped[entry + 1], az = clipped[entry + 2];
    const bx = clipped[exit], by = clipped[exit + 1], bz = clipped[exit + 2];
    moments[SUB_AREA] += nx * (ay * bz - az * by) + ny * (az * bx - ax * bz) + nz * (ax * by - ay * bx);
  }
  // The cut face passes through the origin, so its tetrahedra have zero volume.
  const ax = clipped[0], ay = clipped[1], az = clipped[2];
  for (let i = 3; i + 3 < count; i += 3) {
    const bx = clipped[i], by = clipped[i + 1], bz = clipped[i + 2];
    const cx = clipped[i + 3], cy = clipped[i + 4], cz = clipped[i + 5];
    const det = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    moments[SUB_VOLUME] += det;
    moments[SUB_X] += det * (ax + bx + cx);
    moments[SUB_Y] += det * (ay + by + cy);
    moments[SUB_Z] += det * (az + bz + cz);
  }
}

function polyhedron(
  shape: Shape, vertices: Float64Array, start: Int32Array, faces: Int32Array, plane: Float64Array, out: Float64Array,
): void {
  const nx = plane[0], ny = plane[1], nz = plane[2], d = plane[3];
  let low = Infinity, high = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    const projection = nx * vertices[i] + ny * vertices[i + 1] + nz * vertices[i + 2];
    if (projection < low) low = projection;
    if (projection > high) high = projection;
  }
  if (d <= low) return;
  if (d >= high) { fullShape(shape, out); return; }

  // Project the centre onto the plane to keep the volume calculation local.
  const com = shape.com;
  const offset = d - (nx * com[0] + ny * com[1] + nz * com[2]);
  const rx = com[0] + offset * nx, ry = com[1] + offset * ny, rz = com[2] + offset * nz;
  for (let f = 0; f + 1 < start.length; f++) {
    const a = 3 * faces[start[f]];
    triangle[0] = vertices[a] - rx; triangle[1] = vertices[a + 1] - ry; triangle[2] = vertices[a + 2] - rz;
    for (let j = start[f] + 1; j + 1 < start[f + 1]; j++) {
      const b = 3 * faces[j], c = 3 * faces[j + 1];
      triangle[3] = vertices[b] - rx; triangle[4] = vertices[b + 1] - ry; triangle[5] = vertices[b + 2] - rz;
      triangle[6] = vertices[c] - rx; triangle[7] = vertices[c + 1] - ry; triangle[8] = vertices[c + 2] - rz;
      clipTriangle(plane, out);
    }
  }
  const determinant = out[SUB_VOLUME];
  if (determinant <= 0) { out.fill(0, 0, SUBMERGED_SIZE); return; }
  const scale = 1 / (4 * determinant);
  out[SUB_VOLUME] = Math.min(determinant / 6, shape.volume);
  out[SUB_X] = rx + out[SUB_X] * scale; out[SUB_Y] = ry + out[SUB_Y] * scale; out[SUB_Z] = rz + out[SUB_Z] * scale;
  out[SUB_AREA] = Math.max(out[SUB_AREA] * 0.5, 0);
}

function boxVolume(shape: Shape, plane: Float64Array, out: Float64Array): void {
  // Use the outer extents, as for the box's mass properties.
  const hx = shape.hx + shape.radius, hy = shape.hy + shape.radius, hz = shape.hz + shape.radius;
  if (plane[0] === 0 && plane[2] === 0) {
    const cut = plane[3] / Math.abs(plane[1]);
    if (cut <= -hy) return;
    if (cut >= hy) { fullShape(shape, out); return; }
    out[SUB_AREA] = 4 * hx * hz;
    out[SUB_VOLUME] = out[SUB_AREA] * (cut + hy);
    out[SUB_Y] = (cut - hy) * (plane[1] < 0 ? -0.5 : 0.5);
    return;
  }
  for (let i = 0; i < 8; i++) {
    boxVertices[3 * i] = i & 1 ? hx : -hx;
    boxVertices[3 * i + 1] = i & 2 ? hy : -hy;
    boxVertices[3 * i + 2] = i & 4 ? hz : -hz;
  }
  polyhedron(shape, boxVertices, boxStart, boxFaces, plane, out);
}

// Eight-point Gauss–Legendre quadrature. The cubic maps [-1, 1] to [0, 1]
// with zero derivative at the ends, smoothing the circular segment at tangency.
// https://dlmf.nist.gov/3.5#v
const gauss = new Float64Array([
  0.1834346424956498, 0.3626837833783620, 0.5255324099163290, 0.3137066458778873,
  0.7966664774136267, 0.2223810344533745, 0.9602898564975363, 0.1012285362903763,
]);
for (let i = 0; i < gauss.length; i += 2) {
  const x = gauss[i], xx = x * x;
  gauss[i] = x * (0.75 - 0.25 * xx);
  gauss[i + 1] *= 0.75 * (1 - xx);
}
// Radius, axial and radial components of the plane normal, plane offset and
// barrel half length. Scratch also keeps doubles out of call arguments.
const revolution = new Float64Array(5);
// Current interval: lower and upper axial coordinates, and cap centre (NaN for a barrel).
const slice = new Float64Array(3);
// Area, radial first moment and width of the wet circle segment; radius and cut as input.
const circle = new Float64Array(5);

function circleSegment(): void {
  const radius = circle[3], cut = circle[4];
  if (cut <= -radius) { circle.fill(0, 0, 3); return; }
  if (cut >= radius) { circle[0] = Math.PI * radius * radius; circle[1] = 0; circle[2] = 0; return; }
  const w = Math.sqrt((radius + cut) * (radius - cut));
  const h = (radius + cut) / radius;
  // The direct circular-segment formula subtracts nearly equal terms here.
  if (h < 0.02) {
    circle[0] = radius * radius * (4 / 3) * h * Math.sqrt(2 * h) * (1 - h * (3 / 20 + h * (3 / 224 + h / 384)));
  } else {
    circle[3] = w; circle[4] = -cut;
    atan2Into(circle, 3);
    circle[0] = radius * radius * circle[3] + cut * w;
  }
  circle[1] = -(2 / 3) * w * w * w;
  circle[2] = 2 * w;
}

/** Fully wet cross-sections over an axial interval. A cap has a varying radius. */
function addFullSlices(out: Float64Array): void {
  const lo = slice[0], hi = slice[1], centre = slice[2];
  if (hi <= lo) return;
  const radius = revolution[0], span = hi - lo, mid = (lo + hi) * 0.5;
  const cap = !Number.isNaN(centre);
  const y = cap ? mid - centre : 0;
  const spread = cap ? span * span / 12 : 0;
  const mean = (radius - Math.abs(y)) * (radius + Math.abs(y)) - spread;
  const scale = Math.PI * span;
  out[SUB_VOLUME] += scale * mean;
  out[SUB_Y] += scale * (mid * mean - 2 * y * spread);
}

function addPartialSlices(out: Float64Array): void {
  const lo = slice[0], hi = slice[1], centre = slice[2], cap = !Number.isNaN(centre);
  const axial = revolution[1], radial = revolution[2], d = revolution[3], radius = revolution[0];
  const span = hi - lo, mid = (lo + hi) * 0.5;
  for (let i = 0; i < gauss.length; i += 2) {
    const step = span * gauss[i], weight = span * gauss[i + 1];
    for (let sign = -1; sign <= 1; sign += 2) {
      const y = mid + sign * step;
      const height = cap ? Math.abs(y - centre) : 0;
      circle[3] = Math.sqrt(Math.max(0, (radius - height) * (radius + height)));
      circle[4] = (d - axial * y) / radial;
      circleSegment();
      out[SUB_VOLUME] += weight * circle[0];
      out[SUB_X] += weight * circle[1];
      out[SUB_Y] += weight * circle[0] * y;
      out[SUB_AREA] += weight * circle[2] / radial;
    }
  }
}

/** Splits the barrel (0) or a hemisphere (±1) where the plane meets its slices. */
function revolutionPiece(piece: number, out: Float64Array): void {
  const radius = revolution[0], axial = revolution[1], radial = revolution[2], d = revolution[3];
  const half = revolution[4], cap = piece !== 0;
  const centre = cap ? piece * half : NaN;
  const lo = piece < 0 ? -half - radius : piece === 0 ? -half : half;
  const hi = piece < 0 ? -half : piece === 0 ? half : half + radius;
  slice[2] = centre;
  if (radial === 0) {
    const cut = d / axial;
    slice[0] = lo; slice[1] = Math.min(hi, cut);
    addFullSlices(out);
    if (cut >= lo && cut < hi) {
      const height = cap ? Math.abs(cut - centre) : 0;
      out[SUB_AREA] = Math.PI * (radius - height) * (radius + height) / axial;
    }
    return;
  }
  if (!cap && axial === 0) {
    circle[3] = radius; circle[4] = d / radial;
    circleSegment();
    const span = hi - lo, volume = span * circle[0];
    out[SUB_VOLUME] += volume;
    out[SUB_X] += span * circle[1];
    out[SUB_Y] += volume * (hi + lo) * 0.5;
    out[SUB_AREA] += span * circle[2] / radial;
    return;
  }
  let first: number, last: number;
  if (!cap) {
    first = (d - radial * radius) / axial;
    last = (d + radial * radius) / axial;
  } else {
    const height = d - axial * centre;
    if (Math.abs(height) >= radius) {
      if (height >= radius) { slice[0] = lo; slice[1] = hi; addFullSlices(out); }
      return;
    }
    // The projected Y interval of the plane's intersection circle on the sphere.
    const mid = centre + axial * height;
    const half = radial * Math.sqrt((radius - height) * (radius + height));
    first = mid - half; last = mid + half;
  }
  const a = Math.min(hi, Math.max(first, lo));
  const b = Math.min(hi, Math.max(last, lo));
  if (lo < a && d >= axial * (lo + a) * 0.5) { slice[0] = lo; slice[1] = a; addFullSlices(out); }
  if (a < b) { slice[0] = a; slice[1] = b; addPartialSlices(out); }
  if (b < hi && d >= axial * (b + hi) * 0.5) { slice[0] = b; slice[1] = hi; addFullSlices(out); }
}

function revolutionVolume(shape: Shape, plane: Float64Array, out: Float64Array): void {
  const capsule = shape.type === SHAPE_CAPSULE;
  if (capsule && shape.hy === 0) { sphereCap(shape, plane, out); return; }
  const radius = capsule ? shape.radius : shape.hx + shape.radius;
  const half = capsule ? shape.hy : shape.hy + shape.radius;
  const nx = plane[0], ny = plane[1], nz = plane[2], d = plane[3];
  const axial = Math.abs(ny);
  const radial = Math.sqrt(nx * nx + nz * nz);
  const extent = axial * half + radius * (capsule ? 1 : radial);
  if (d <= -extent) return;
  if (d >= extent) { fullShape(shape, out); return; }

  revolution[0] = radius; revolution[1] = axial; revolution[2] = radial; revolution[3] = d; revolution[4] = half;
  if (capsule) revolutionPiece(-1, out);
  revolutionPiece(0, out);
  if (capsule) revolutionPiece(1, out);

  const volume = out[SUB_VOLUME];
  if (volume <= 0) { out.fill(0, 0, SUBMERGED_SIZE); return; }
  const moment = radial > 0 ? out[SUB_X] / (volume * radial) : 0;
  out[SUB_VOLUME] = Math.min(volume, shape.volume);
  out[SUB_X] = nx * moment;
  out[SUB_Y] *= (ny < 0 ? -1 : 1) / volume;
  out[SUB_Z] = nz * moment;
}

/** Writes the displaced volume, local centroid and cross-section area at the plane. */
export function submergedPlane(shape: Shape, plane: Float64Array, out: Float64Array): void {
  out.fill(0, 0, SUBMERGED_SIZE);
  if (shape.type === SHAPE_SPHERE) sphereCap(shape, plane, out);
  else if (shape.type === SHAPE_BOX) boxVolume(shape, plane, out);
  else if (shape.type === SHAPE_CAPSULE || shape.type === SHAPE_CYLINDER) revolutionVolume(shape, plane, out);
  else if (shape.type === SHAPE_HULL) {
    const hull = shape.hull!;
    // Use the core hull, as for its mass properties.
    polyhedron(shape, hull.vertices, hull.faceStart, hull.faceVerts, plane, out);
  }
}
