// Closest-hit and any-hit ray queries over the records of the tracing core (src/gi/trace/layout.ts): a transliteration
// of trace and traceAny in src/gi/trace/traverse.ts. Same trees, same visit order, same tie rule, same acceptance
// predicates; the traversal stack is a fixed array of STACK_SIZE entries.
//
// Where a result can differ from the TypeScript traversal, which computes in double over the same f32 records:
//  - The instance map and the ray in instance space are f32: M and p are rounded, and M (o − p) rounds again.
//  - The triangle test is f32. A ray that passes within a few ulps of an edge, a vertex, the minimum or the maximum
//    distance may be accepted by one and not the other. WGSL lets a driver fuse a multiply and an add, which moves
//    these cases between devices.
//  - The edges are widened by RAY_EDGE, so that a ray through a shared edge does not slip between its two triangles.
//    This closes most such cracks, not all: a few rays aimed at an edge of a closed room can still leak.
//  - Two surfaces whose distances differ by less than f32 resolves tie, and the tie rule (least instance, then least
//    record) may then pick the other one.
//  - A determinant is rejected when f32 rounding alone could have produced it (RAY_DETERMINANT_NOISE, 2^-22 against
//    2^-26 in double), so a ray within about 2.4e-7 rad of a face's plane misses the face here.
//  - A face through the ray origin (ORIGIN_FRONT, distance exactly 0) is exact only where the f32 subtraction is, as
//    on an axis-aligned face with representable coordinates.

import { MAX_LEAF, NODE_WORDS, STACK_SIZE, TINY_DIRECTION, INSTANCE_IDENTITY, INSTANCE_MIRRORED } from '../src/gi/trace/layout.ts';
import {
  RayBatchStruct, RayHitStruct, RayInstanceStruct, RaySceneStruct, RayStruct,
  RAY_BATCH_ANY, RAY_BATCH_ORIGIN_FRONT, RAY_WORKGROUP,
} from '../src/gi/rays/records.ts';

/** Ize's far-distance factor in f32, widened for WGSL's 2.5 ulp division. */
export const RAY_SLAB_FAR = 1 + 2 ** -20;
/**
 * How far outside a triangle, in barycentric units, a hit still counts: 2 units in the last place of 1. Without it two
 * triangles that share an edge can both reject a ray through it in f32, and a closed room leaks.
 */
export const RAY_EDGE = 2 ** -22;
/** As DETERMINANT_NOISE, at the rounding bound of an f32 determinant: 4 ulps of the sum of its terms. */
export const RAY_DETERMINANT_NOISE = 2 ** -22;

/** Vec4s per node record. */
const NODE_VECTORS = NODE_WORDS / 4;

/**
 * The structs, the scene bindings at `group` and the two queries. A compute shader includes the text and calls
 * `rayClosest(ray, originFront)` or `rayAny(ray)`. `rayMaximumStack`, `rayVisits` and `rayTests` count only in a
 * pipeline that sets the override RAY_STATS.
 */
export function rayQueryWgsl(group: number): string {
  return /* wgsl */ `
${RayStruct.wgsl}
${RayHitStruct.wgsl}
${RayInstanceStruct.wgsl}
${RaySceneStruct.wgsl}
@group(${group}) @binding(0) var<uniform> rayScene: RayScene;
// Node records (two vec4) and triangle records (three vec4): integers in the fourth components, floats elsewhere.
@group(${group}) @binding(1) var<storage, read> rayNodes: array<vec4u>;
@group(${group}) @binding(2) var<storage, read> rayTriangles: array<vec4u>;
@group(${group}) @binding(3) var<storage, read> rayInstances: array<RayInstance>;

const RAY_STACK: u32 = ${STACK_SIZE}u;
const RAY_TINY: f32 = ${TINY_DIRECTION};
const RAY_SLAB_FAR: f32 = ${RAY_SLAB_FAR};
const RAY_DETERMINANT_NOISE: f32 = ${RAY_DETERMINANT_NOISE};
const RAY_EDGE: f32 = ${RAY_EDGE};

override RAY_STATS: bool = false;
var<private> rayVisits: u32;
var<private> rayTests: u32;
var<private> rayMaximumStack: u32;
// Instance and triangle record of the last hit rayAny found.
var<private> rayBlocker: vec2<i32> = vec2<i32>(-1, -1);

// Reciprocal direction for the slab tests only; near-zero components become RAY_TINY.
fn rayReciprocal(d: vec3f) -> vec3f {
  return 1.0 / select(d, vec3f(RAY_TINY), (d > vec3f(-RAY_TINY)) & (d < vec3f(RAY_TINY)));
}

// x: entry distance, y: exit distance of the box of node i within [minimum, best].
fn raySlab(i: i32, o: vec3f, inverse: vec3f, minimum: f32, best: f32) -> vec2f {
  let a = bitcast<vec3f>(rayNodes[i * ${NODE_VECTORS}].xyz);
  let b = bitcast<vec3f>(rayNodes[i * ${NODE_VECTORS} + 1].xyz);
  let positive = inverse >= vec3f(0.0);
  let near = (select(b, a, positive) - o) * inverse;
  let far = (select(a, b, positive) - o) * inverse;
  return vec2f(max(max(max(minimum, near.x), near.y), near.z), min(min(min(best, far.x), far.y), far.z));
}

struct RayLocal {
  origin: vec3f,
  direction: vec3f,
  root: i32,
  identity: bool,
  mirrored: bool,
}

// The world ray in the space of instance k: M (o − p) and M d, not normalised, so distances stay in world units.
fn rayEnter(k: i32, origin: vec3f, direction: vec3f) -> RayLocal {
  let instance = rayInstances[k];
  let p = origin - vec3f(instance.row0.w, instance.row1.w, instance.row2.w);
  var local: RayLocal;
  local.root = i32(instance.root);
  local.identity = (instance.flags & ${INSTANCE_IDENTITY}u) != 0u;
  local.mirrored = (instance.flags & ${INSTANCE_MIRRORED}u) != 0u;
  if (local.identity) {
    local.origin = p;
    local.direction = direction;
  } else {
    local.origin = vec3f(dot(instance.row0.xyz, p), dot(instance.row1.xyz, p), dot(instance.row2.xyz, p));
    local.direction = vec3f(dot(instance.row0.xyz, direction), dot(instance.row1.xyz, direction), dot(instance.row2.xyz, direction));
  }
  return local;
}

struct RayTest {
  det: f32,
  u: f32,
  v: f32,
  t: f32,
  // Whether det is nonzero and u and v lie in the triangle; t is not yet checked.
  inside: bool,
}

// Möller–Trumbore with inclusive edges, widened by RAY_EDGE, on one triangle record.
fn rayTriangle(record: i32, o: vec3f, d: vec3f) -> RayTest {
  var test: RayTest;
  let e1 = bitcast<vec3f>(rayTriangles[record * 3 + 1].xyz);
  let e2 = bitcast<vec3f>(rayTriangles[record * 3 + 2].xyz);
  let p = cross(d, e2);
  test.det = dot(e1, p);
  if (test.det == 0.0) { return test; }
  let s = o - bitcast<vec3f>(rayTriangles[record * 3].xyz);
  test.u = dot(s, p) / test.det;
  if (test.u < -RAY_EDGE || test.u > 1.0 + RAY_EDGE) { return test; }
  let q = cross(s, e1);
  test.v = dot(d, q) / test.det;
  if (test.v < -RAY_EDGE || test.u + test.v > 1.0 + RAY_EDGE) { return test; }
  test.t = dot(e2, q) / test.det;
  test.inside = true;
  return test;
}

// Whether the determinant is larger than its own rounding could make it from zero.
fn rayDeterminantSound(record: i32, d: vec3f, det: f32) -> bool {
  let e1 = abs(bitcast<vec3f>(rayTriangles[record * 3 + 1].xyz));
  let e2 = bitcast<vec3f>(rayTriangles[record * 3 + 2].xyz);
  let noise = dot(e1, abs(d.yzx * e2.zxy) + abs(d.zxy * e2.yzx));
  return abs(det) > RAY_DETERMINANT_NOISE * noise;
}

// The closest hit in (minimum, maximum), as trace without ANY_HIT: the least (distance, instance, record). With
// originFront and a minimum of 0, a front face through the origin is a hit at distance 0.
fn rayClosest(ray: Ray, originFront: bool) -> RayHit {
  var hit = RayHit(0.0, 0.0, 0.0, -1, 0u, 0u, 0u, 0u);
  if (rayScene.instanceCount == 0u) { return hit; }
  var stack: array<i32, RAY_STACK>;
  var stackNear: array<f32, RAY_STACK>;
  var best = ray.maximum;
  let minimum = ray.minimum;
  let atOrigin = originFront && minimum == 0.0;
  let worldInverse = rayReciprocal(ray.direction);
  var o = ray.origin;
  var d = ray.direction;
  var inverse = worldInverse;
  var instance = -1;
  var mirrored = false;
  var base = 0u;
  var size = 0u;
  var node = i32(rayScene.topRoot);

  while (node >= 0) {
    if (RAY_STATS) { rayVisits += 1u; }
    let first = i32(rayNodes[node * ${NODE_VECTORS}].w);
    let count = i32(rayNodes[node * ${NODE_VECTORS} + 1].w);
    if (count == 0) {
      // Interior: test both children, go to the nearer, keep the farther.
      let l = raySlab(first, o, inverse, minimum, best);
      let r = raySlab(first + 1, o, inverse, minimum, best);
      let hitL = l.x <= l.y * RAY_SLAB_FAR;
      let hitR = r.x <= r.y * RAY_SLAB_FAR;
      if (hitL && hitR) {
        if (l.x <= r.x) {
          stack[size] = first + 1;
          stackNear[size] = r.x;
          node = first;
        } else {
          stack[size] = first;
          stackNear[size] = l.x;
          node = first + 1;
        }
        size += 1u;
        if (RAY_STATS) { rayMaximumStack = max(rayMaximumStack, size); }
        continue;
      }
      if (hitL) { node = first; continue; }
      if (hitR) { node = first + 1; continue; }
    } else if (instance < 0) {
      // Top leaf: enter its instance.
      let local = rayEnter(first, ray.origin, ray.direction);
      o = local.origin;
      d = local.direction;
      if (!local.identity) { inverse = rayReciprocal(d); }
      instance = first;
      mirrored = local.mirrored;
      base = size;
      node = local.root;
      continue;
    } else {
      // Bottom leaf, at most ${MAX_LEAF} triangles.
      for (var record = first; record < first + count; record += 1) {
        if (RAY_STATS) { rayTests += 1u; }
        let test = rayTriangle(record, o, d);
        if (!test.inside) { continue; }
        let t = test.t;
        if (!(t <= best)) { continue; }
        let front = (test.det > 0.0) != mirrored;
        if (!(t > minimum) && !(atOrigin && t == 0.0 && front)) { continue; }
        if (t == best && (hit.instance < 0 || instance > hit.instance || (instance == hit.instance && record > i32(hit.record)))) { continue; }
        if (!rayDeterminantSound(record, d, test.det)) { continue; }
        best = t;
        hit = RayHit(t, test.u, test.v, instance, u32(record), rayTriangles[record * 3 + 1].w,
          u32(front), rayTriangles[record * 3 + 2].w);
      }
    }
    // Pop the next entry that can still hold a hit no farther than the best.
    node = -1;
    while (size > 0u) {
      if (instance >= 0 && size == base) {
        instance = -1;
        mirrored = false;
        o = ray.origin;
        d = ray.direction;
        inverse = worldInverse;
      }
      size -= 1u;
      if (stackNear[size] <= best) {
        node = stack[size];
        break;
      }
    }
  }
  return hit;
}

// Whether a triangle lies in (minimum, maximum): a shadow ray. As traceAny, the farther of two top-tree children
// comes first and the nearer of two bottom-tree children.
fn rayAny(ray: Ray) -> bool {
  if (rayScene.instanceCount == 0u) { return false; }
  var stack: array<i32, RAY_STACK>;
  let best = ray.maximum;
  let minimum = ray.minimum;
  let worldInverse = rayReciprocal(ray.direction);
  var o = ray.origin;
  var d = ray.direction;
  var inverse = worldInverse;
  var instance = -1;
  var base = 0u;
  var size = 0u;
  var node = i32(rayScene.topRoot);

  loop {
    if (RAY_STATS) { rayVisits += 1u; }
    let first = i32(rayNodes[node * ${NODE_VECTORS}].w);
    let count = i32(rayNodes[node * ${NODE_VECTORS} + 1].w);
    if (count == 0) {
      let l = raySlab(first, o, inverse, minimum, best);
      let r = raySlab(first + 1, o, inverse, minimum, best);
      let hitL = l.x <= l.y * RAY_SLAB_FAR;
      let hitR = r.x <= r.y * RAY_SLAB_FAR;
      if (hitL && hitR) {
        if (select(l.x <= r.x, l.x > r.x, instance < 0)) {
          stack[size] = first + 1;
          node = first;
        } else {
          stack[size] = first;
          node = first + 1;
        }
        size += 1u;
        if (RAY_STATS) { rayMaximumStack = max(rayMaximumStack, size); }
        continue;
      }
      if (hitL) { node = first; continue; }
      if (hitR) { node = first + 1; continue; }
    } else if (instance < 0) {
      let local = rayEnter(first, ray.origin, ray.direction);
      o = local.origin;
      d = local.direction;
      if (!local.identity) { inverse = rayReciprocal(d); }
      instance = first;
      base = size;
      node = local.root;
      continue;
    } else {
      for (var record = first; record < first + count; record += 1) {
        if (RAY_STATS) { rayTests += 1u; }
        let test = rayTriangle(record, o, d);
        if (!test.inside) { continue; }
        if (!(test.t < best && test.t > minimum)) { continue; }
        if (!rayDeterminantSound(record, d, test.det)) { continue; }
        rayBlocker = vec2<i32>(instance, record);
        return true;
      }
    }
    if (size == 0u) { break; }
    if (instance >= 0 && size == base) {
      instance = -1;
      o = ray.origin;
      d = ray.direction;
      inverse = worldInverse;
    }
    size -= 1u;
    node = stack[size];
  }
  return false;
}
`;
}

/**
 * The batch pass: one ray of `batchRays` to one record of `batchHits` per invocation. An any-hit ray reports its
 * blocker's instance and record and no distance. The scene is group 0 and the batch group 1.
 */
export const RAY_BATCH_WGSL: string = rayQueryWgsl(0) + /* wgsl */ `
${RayBatchStruct.wgsl}
@group(1) @binding(0) var<uniform> batch: RayBatch;
@group(1) @binding(1) var<storage, read> batchRays: array<Ray>;
@group(1) @binding(2) var<storage, read_write> batchHits: array<RayHit>;
// Visits, triangle tests and the deepest stack per ray, written only with RAY_STATS.
@group(1) @binding(3) var<storage, read_write> batchStats: array<vec4u>;

@compute @workgroup_size(${RAY_WORKGROUP})
fn trace(@builtin(global_invocation_id) id: vec3u) {
  // The host binds exactly the batch's rays.
  let i = id.x;
  if (i >= arrayLength(&batchRays)) { return; }
  let ray = batchRays[i];
  if ((batch.mode & ${RAY_BATCH_ANY}u) != 0u) {
    var hit = RayHit(0.0, 0.0, 0.0, -1, 0u, 0u, 0u, 0u);
    if (rayAny(ray)) {
      hit.instance = rayBlocker.x;
      hit.record = u32(rayBlocker.y);
    }
    batchHits[i] = hit;
  } else {
    batchHits[i] = rayClosest(ray, (batch.mode & ${RAY_BATCH_ORIGIN_FRONT}u) != 0u);
  }
  if (RAY_STATS) { batchStats[i] = vec4u(rayVisits, rayTests, rayMaximumStack, 0u); }
}
`;
