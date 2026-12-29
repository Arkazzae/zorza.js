// WGSL of the experiment: cluster selection in compute, a visibility pass and its resolve, and the two forward paths
// that draw the same triangles with the same shading for comparison.

/** Multipliers 1, 2, 4 … of the pixel error that the guarded mode counts before it chooses one. */
export const LEVELS = 8;

const COMMON = /* wgsl */ `
struct Frame {
  viewProj: mat4x4f, prevViewProj: mat4x4f,
  planes: array<vec4f, 5>,
  eye: vec3f, near: f32,
  forward: vec3f, factor: f32,
  size: vec2f, pixelError: f32, capacity: u32,
  flags: u32, debug: u32, pad0: u32, pad1: u32,
}
struct Instance { position: vec3f, scale: f32, rotation: vec4f, prevPosition: vec3f, prevScale: f32, prevRotation: vec4f }
struct Cluster { producer: vec4f, consumer: vec4f, sphere: vec4f, producerError: f32, consumerError: f32, firstIndex: u32, indexCount: u32 }
struct Vertex { position: vec3f, u: f32, normal: vec3f, v: f32 }
struct Entry { instance: u32, cluster: u32 }
fn turn(q: vec4f, v: vec3f) -> vec3f { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
fn place(i: Instance, p: vec3f) -> vec3f { return turn(i.rotation, p * i.scale) + i.position; }
fn placeBefore(i: Instance, p: vec3f) -> vec3f { return turn(i.prevRotation, p * i.prevScale) + i.prevPosition; }
`;

export const SELECT = /* wgsl */ `${COMMON}
struct Batch { instanceFirst: u32, instanceCount: u32, clusterFirst: u32, clusterCount: u32, masked: u32, meshRadius: f32, centre: vec2f, centreZ: f32 }
struct Counters {
  opaque: atomic<u32>, masked: atomic<u32>, dropped: atomic<u32>, level: u32,
  counts: array<atomic<u32>, ${LEVELS}>,
}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> instances: array<Instance>;
@group(0) @binding(2) var<storage, read> clusters: array<Cluster>;
@group(0) @binding(3) var<storage, read_write> counters: Counters;
@group(0) @binding(4) var<storage, read_write> visible: array<Entry>;
@group(1) @binding(0) var<uniform> batch: Batch;

fn outside(centre: vec3f, radius: f32) -> bool {
  for (var i = 0u; i < 5u; i++) {
    if (dot(frame.planes[i].xyz, centre) + frame.planes[i].w < -radius) { return true; }
  }
  return false;
}

// The engine's projection of a group's error (render/cluster-draws.ts): true when it stays within the pixel error.
fn fine(sphere: vec4f, error: f32, s: f32, eye: vec3f, forward: vec3f, allowed: f32) -> bool {
  let d = sphere.xyz * s - eye;
  let radius = sphere.w * s;
  let depth = dot(d, forward);
  let closest = depth - radius;
  let lateral = sqrt(max(0.0, dot(d, d) - depth * depth)) + radius;
  let ratio = lateral / closest;
  return closest > frame.near && error * s * frame.factor * sqrt(1.0 + ratio * ratio) <= allowed * closest;
}

fn drawn(c: Cluster, s: f32, eye: vec3f, forward: vec3f, allowed: f32) -> bool {
  if (c.producerError >= 0.0 && !fine(c.producer, c.producerError, s, eye, forward, allowed)) { return false; }
  return c.consumerError < 0.0 || !fine(c.consumer, c.consumerError, s, eye, forward, allowed);
}

/** The pair this invocation tests, or false: past the end, or out of view. */
struct Pair { ok: bool, instance: u32, cluster: u32, s: f32, eye: vec3f, forward: vec3f }
fn pair(id: u32) -> Pair {
  var p: Pair;
  if (id >= batch.instanceCount * batch.clusterCount) { return p; }
  p.instance = batch.instanceFirst + id / batch.clusterCount;
  p.cluster = batch.clusterFirst + id % batch.clusterCount;
  let i = instances[p.instance];
  if ((frame.flags & 1u) != 0u && outside(place(i, vec3f(batch.centre, batch.centreZ)), batch.meshRadius * i.scale)) { return p; }
  if ((frame.flags & 2u) != 0u) {
    let sphere = clusters[p.cluster].sphere;
    if (outside(place(i, sphere.xyz), sphere.w * i.scale)) { return p; }
  }
  let inverse = vec4f(-i.rotation.xyz, i.rotation.w);
  p.s = i.scale;
  p.eye = turn(inverse, frame.eye - i.position);
  p.forward = turn(inverse, frame.forward);
  p.ok = true;
  return p;
}

fn at(global: vec3u, groups: vec3u) -> u32 { return global.x + global.y * groups.x * 64u; }

@compute @workgroup_size(64)
fn countCut(@builtin(global_invocation_id) global: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let p = pair(at(global, groups));
  if (!p.ok) { return; }
  let c = clusters[p.cluster];
  for (var k = 0u; k < ${LEVELS}u; k++) {
    if (drawn(c, p.s, p.eye, p.forward, frame.pixelError * f32(1u << k))) { atomicAdd(&counters.counts[k], 1u); }
  }
}

@compute @workgroup_size(1)
fn chooseLevel() {
  var level = 0u;
  while (level < ${LEVELS - 1}u && atomicLoad(&counters.counts[level]) > frame.capacity) { level++; }
  counters.level = level;
}

@compute @workgroup_size(64)
fn emitCut(@builtin(global_invocation_id) global: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let p = pair(at(global, groups));
  if (!p.ok) { return; }
  if (!drawn(clusters[p.cluster], p.s, p.eye, p.forward, frame.pixelError * f32(1u << counters.level))) { return; }
  // One list for both kinds: opaque entries from the front, masked ones from the back.
  let total = atomicLoad(&counters.opaque) + atomicLoad(&counters.masked);
  if (total >= frame.capacity) { atomicAdd(&counters.dropped, 1u); return; }
  if (batch.masked == 0u) {
    let slot = atomicAdd(&counters.opaque, 1u);
    if (slot + atomicLoad(&counters.masked) >= frame.capacity) { atomicSub(&counters.opaque, 1u); atomicAdd(&counters.dropped, 1u); return; }
    visible[slot] = Entry(p.instance, p.cluster);
  } else {
    let slot = atomicAdd(&counters.masked, 1u);
    if (slot + atomicLoad(&counters.opaque) >= frame.capacity) { atomicSub(&counters.masked, 1u); atomicAdd(&counters.dropped, 1u); return; }
    visible[frame.capacity - 1u - slot] = Entry(p.instance, p.cluster);
  }
}
`;

/** Writes the two indirect draws from the counters. */
export const ARGS = /* wgsl */ `
struct Counters { opaque: u32, masked: u32, dropped: u32, level: u32, counts: array<u32, ${LEVELS}> }
struct Draw { vertexCount: u32, instanceCount: u32, firstVertex: u32, firstInstance: u32 }
@group(0) @binding(0) var<storage, read> counters: Counters;
@group(0) @binding(1) var<storage, read_write> draws: array<Draw, 2>;
@compute @workgroup_size(1)
fn main() {
  draws[0] = Draw(${128 * 3}u, counters.opaque, 0u, 0u);
  draws[1] = Draw(${128 * 3}u, counters.masked, 0u, 0u);
}
`;

const GEOMETRY = /* wgsl */ `${COMMON}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> instances: array<Instance>;
@group(0) @binding(2) var<storage, read> clusters: array<Cluster>;
@group(0) @binding(3) var<storage, read> vertices: array<Vertex>;
@group(0) @binding(4) var<storage, read> indices: array<u32>;
@group(0) @binding(5) var<storage, read> visible: array<Entry>;
@group(0) @binding(6) var albedo: texture_2d<f32>;
@group(0) @binding(7) var smooth_: sampler;
`;

const SHADE = /* wgsl */ `
fn shade(normal: vec3f, texel: vec3f, instance: u32, cluster: u32) -> vec4f {
  let n = normalize(normal);
  let light = max(dot(n, normalize(vec3f(0.4, 0.8, 0.5))), 0.0) * 0.85 + 0.15;
  let tint = 0.55 + 0.45 * cos(vec3f(0.0, 2.1, 4.2) + f32(instance) * 0.9);
  if (frame.debug == 1u) {
    let h = (cluster * 2654435761u) >> 8u;
    return vec4f(vec3f(f32(h & 255u), f32((h >> 8u) & 255u), f32((h >> 16u) & 255u)) / 255.0 * light, 1.0);
  }
  return vec4f(texel * tint * light, 1.0);
}
`;

// The meshlet path: instance_index is a slot of the visible list, vertex_index a corner of its cluster.
const PULL = /* wgsl */ `
// The masked draw reads its entries from the back of the list; firstInstance would need a device feature.
override fromBack = false;
fn slotOf(instance: u32) -> u32 { return select(instance, frame.capacity - 1u - instance, fromBack); }
struct Corner { position: vec4f, before: vec4f, normal: vec3f, uv: vec2f }
fn corner(instance: u32, index: u32) -> Corner {
  let v = vertices[index];
  let i = instances[instance];
  var c: Corner;
  c.position = frame.viewProj * vec4f(place(i, v.position), 1.0);
  c.before = frame.prevViewProj * vec4f(placeBefore(i, v.position), 1.0);
  c.normal = turn(i.rotation, v.normal);
  c.uv = vec2f(v.u, v.v);
  return c;
}
`;

export const VISIBILITY = /* wgsl */ `${GEOMETRY}${PULL}
struct Out { @builtin(position) position: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat) id: u32 }
@vertex fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) drawn: u32) -> Out {
  let slot = slotOf(drawn);
  let entry = visible[slot];
  let c = clusters[entry.cluster];
  var out: Out;
  // Corners past the cluster's own collapse to one point and draw nothing.
  if (vertex >= c.indexCount) { out.position = vec4f(0.0, 0.0, 0.0, 1.0); return out; }
  let at = corner(entry.instance, indices[c.firstIndex + vertex]);
  out.position = at.position;
  out.uv = at.uv;
  out.id = ((slot << 7u) | (vertex / 3u)) + 1u;
  return out;
}
@fragment fn fsOpaque(in: Out) -> @location(0) u32 { return in.id; }
@fragment fn fsMasked(in: Out) -> @location(0) u32 {
  if (textureSample(albedo, smooth_, in.uv).a < 0.5) { discard; }
  return in.id;
}
`;

export const RESOLVE = /* wgsl */ `${GEOMETRY}${SHADE}${PULL}
@group(1) @binding(0) var ids: texture_2d<u32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}
struct Out { @location(0) color: vec4f, @location(1) motion: vec2f }
@fragment fn fsMain(@builtin(position) pixel: vec4f) -> Out {
  let id = textureLoad(ids, vec2u(pixel.xy), 0).r;
  if (id == 0u) { discard; }
  let slot = (id - 1u) >> 7u;
  let entry = visible[slot];
  let first = clusters[entry.cluster].firstIndex + ((id - 1u) & 127u) * 3u;
  let a = corner(entry.instance, indices[first]);
  let b = corner(entry.instance, indices[first + 1u]);
  let c = corner(entry.instance, indices[first + 2u]);
  // Barycentrics in clip space: solve [a b c](x, y, w) · k = (ndc, 1), which holds for corners behind the eye too.
  let m = mat3x3f(a.position.xyw, b.position.xyw, c.position.xyw);
  let r = mat3x3f(cross(m[1], m[2]), cross(m[2], m[0]), cross(m[0], m[1]));
  let ndc = vec2f(pixel.x / frame.size.x * 2.0 - 1.0, 1.0 - pixel.y / frame.size.y * 2.0);
  let step = vec2f(2.0 / frame.size.x, -2.0 / frame.size.y);
  var k = vec3f(dot(r[0], vec3f(ndc, 1.0)), dot(r[1], vec3f(ndc, 1.0)), dot(r[2], vec3f(ndc, 1.0)));
  var kx = k + vec3f(r[0].x, r[1].x, r[2].x) * step.x;
  var ky = k + vec3f(r[0].y, r[1].y, r[2].y) * step.y;
  k /= k.x + k.y + k.z;
  kx /= kx.x + kx.y + kx.z;
  ky /= ky.x + ky.y + ky.z;
  let uvs = mat3x2f(a.uv, b.uv, c.uv);
  let uv = uvs * k;
  let texel = textureSampleGrad(albedo, smooth_, uv, uvs * kx - uv, uvs * ky - uv).rgb;
  var out: Out;
  out.color = shade(mat3x3f(a.normal, b.normal, c.normal) * k, texel, entry.instance, entry.cluster);
  let before = mat3x4f(a.before, b.before, c.before) * k;
  out.motion = before.xy / before.w - ndc;
  return out;
}
`;

const FORWARD = /* wgsl */ `
struct Out {
  @builtin(position) position: vec4f, @location(0) uv: vec2f, @location(1) normal: vec3f,
  @location(2) now: vec4f, @location(3) before: vec4f,
  @location(4) @interpolate(flat) instance: u32, @location(5) @interpolate(flat) cluster: u32,
}
fn out_(c: Corner, instance: u32, cluster: u32) -> Out {
  return Out(c.position, c.uv, c.normal, c.position, c.before, instance, cluster);
}
struct Target { @location(0) color: vec4f, @location(1) motion: vec2f }
fn paint(in: Out, texel: vec4f) -> Target {
  return Target(shade(in.normal, texel.rgb, in.instance, in.cluster), in.before.xy / in.before.w - in.now.xy / in.now.w);
}
@fragment fn fsOpaque(in: Out) -> Target { return paint(in, textureSample(albedo, smooth_, in.uv)); }
@fragment fn fsMasked(in: Out) -> Target {
  let texel = textureSample(albedo, smooth_, in.uv);
  if (texel.a < 0.5) { discard; }
  return paint(in, texel);
}
`;

/** Clusters from the visible list, shaded where they are rasterised. */
export const FORWARD_MESHLETS = /* wgsl */ `${GEOMETRY}${SHADE}${PULL}${FORWARD}
@vertex fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) drawn: u32) -> Out {
  let entry = visible[slotOf(drawn)];
  let c = clusters[entry.cluster];
  if (vertex >= c.indexCount) { var none: Out; none.position = vec4f(0.0, 0.0, 0.0, 1.0); return none; }
  return out_(corner(entry.instance, indices[c.firstIndex + vertex]), entry.instance, entry.cluster);
}
`;

/** The Cluster LOD way: indexed draws of the CPU's ranges, one instance each. */
export const FORWARD_INDEXED = /* wgsl */ `${GEOMETRY}${SHADE}${PULL}${FORWARD}
@vertex fn vs(@builtin(vertex_index) index: u32, @builtin(instance_index) instance: u32) -> Out {
  return out_(corner(instance, index), instance, 0u);
}
`;

/** One plain box outside the cluster path, the hybrid's forward side: it writes id 0 where it hides clusters. */
export const BOX = /* wgsl */ `${COMMON}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<uniform> box: array<vec4f, 2>;
fn cube(i: u32) -> vec3f {
  var corners = array<u32, 36>(0u,2u,1u, 1u,2u,3u, 4u,5u,6u, 5u,7u,6u, 0u,1u,4u, 1u,5u,4u, 2u,6u,3u, 3u,6u,7u, 0u,4u,2u, 2u,4u,6u, 1u,3u,5u, 3u,7u,5u);
  let c = corners[i];
  return vec3f(f32(c & 1u), f32((c >> 1u) & 1u), f32((c >> 2u) & 1u)) * 2.0 - 1.0;
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return frame.viewProj * vec4f(box[0].xyz + cube(i) * box[1].xyz, 1.0);
}
@fragment fn fsId() -> @location(0) u32 { return 0u; }
struct Target { @location(0) color: vec4f, @location(1) motion: vec2f }
@fragment fn fsColor() -> Target { return Target(vec4f(0.9, 0.9, 0.2, 1.0), vec2f(0.0)); }
`;
