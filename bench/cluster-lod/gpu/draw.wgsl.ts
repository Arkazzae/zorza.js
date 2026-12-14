// Decision C6 shaders: the cull (instances, groups, clusters, clamp) and the draw stages of the pilot. The
// fragment stage is one simple lit shader shared by every mode the page compares, so modes differ only in how
// triangles reach the rasteriser.
import { POOL_WGSL, RULE_BREAKS, ruleSource } from './rule.wgsl.ts';

/** Bytes of the Frame uniform below. */
export const FRAME_BYTES = 272;
/** Vertices of one cluster instance: 128 triangles. */
export const CLUSTER_VERTICES = 384;
/** Stats words: culled, coarse, tested, unused, then per bucket the raw count, triangles and two unused words. */
export const STATS_HEAD = 4;

const FRAME_WGSL = /* wgsl */ `
struct Frame {
  viewProj: mat4x4f,
  lod: LodView,
  // Inward planes (normal, offset): four sides and the near plane. A sphere is out past any of them.
  planes: array<vec4f, 5>,
  light: vec4f,
  gridOrigin: vec4f,
  gridStep: vec4f,
  // UV origin (xy) and step (zw).
  uvGrid: vec4f,
  // x: cull clusters by frustum, y: pairs per bucket, z: bucket count, w: cull instances by frustum.
  flags: vec4u,
}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> instances: array<LodInstance>;

fn sphereVisible(c: vec3f, r: f32) -> bool {
  for (var k = 0u; k < 5u; k++) {
    let p = frame.planes[k];
    if dot(p.xyz, c) + p.w < -r { return false; }
  }
  return true;
}
`;

const CULL_WGSL = /* wgsl */ `
// Indirect dispatch arguments: groups (x, y, z) at word 0, clusters at word 4; y counts survivors.
@group(0) @binding(3) var<storage, read_write> args: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> survivors: array<u32>;
// Per survivor and group: 1 when the group's error projects to at most tau.
@group(0) @binding(5) var<storage, read_write> accepted: array<u32>;
// Per bucket: drawIndirect arguments; word 1 is the append counter and the instance count.
@group(0) @binding(6) var<storage, read_write> draws: array<atomic<u32>>;
// Per bucket, flags.y pairs of (instance, cluster).
@group(0) @binding(7) var<storage, read_write> visible: array<vec2u>;
@group(0) @binding(8) var<storage, read_write> stats: array<atomic<u32>>;

fn clusterVisible(c: u32, inst: LodInstance) -> bool {
  if frame.flags.x == 0u { return true; }
  let s = poolSphere(poolClusterAt(c));
  return sphereVisible(lodWorld(inst, s.xyz), s.w * inst.c0.w);
}

// One thread per instance: frustum, then the coarse shortcut, else a survivor for the group and cluster passes.
@compute @workgroup_size(64)
fn cullInstances(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= arrayLength(&instances) { return; }
  let inst = instances[i];
  let mesh = poolSphere(22u);
  if frame.flags.w != 0u && !sphereVisible(lodWorld(inst, mesh.xyz), mesh.w * inst.c0.w) {
    atomicAdd(&stats[0], 1u);
    return;
  }
  // Errors never fall up the DAG, so when every group that made a root cluster accepts, every group does and
  // the cut is exactly the root clusters.
  var coarse = true;
  for (var k = 0u; k < pool[11]; k++) {
    if !lodGroupAccepts(pool[pool[10] + k], inst, frame.lod) { coarse = false; break; }
  }
  if coarse {
    atomicAdd(&stats[1], 1u);
    let bucket = bitcast<u32>(inst.c1.w);
    for (var k = 0u; k < pool[9]; k++) {
      let c = pool[pool[8] + k];
      if !clusterVisible(c, inst) { continue; }
      let slot = atomicAdd(&draws[4u * bucket + 1u], 1u);
      atomicAdd(&stats[STATS_HEAD + 4u * bucket + 1u], pool[poolClusterAt(c) + 8u] >> 16u);
      if slot < frame.flags.y { visible[bucket * frame.flags.y + slot] = vec2u(i, c); }
    }
    return;
  }
  atomicAdd(&stats[2], 1u);
  let slot = atomicAdd(&args[1], 1u);
  atomicAdd(&args[5], 1u);
  survivors[slot] = i;
}

// x: group, y: survivor.
@compute @workgroup_size(64)
fn cullGroups(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  let groups = poolGroupCount();
  if g >= groups { return; }
  accepted[id.y * groups + g] = select(0u, 1u, lodGroupAccepts(g, instances[survivors[id.y]], frame.lod));
}

var<workgroup> localCount: atomic<u32>;
var<workgroup> localTriangles: atomic<u32>;
var<workgroup> localBase: u32;

// x: cluster, y: survivor. A workgroup serves one instance, so it appends to one bucket with one atomic.
@compute @workgroup_size(64)
fn cullClusters(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  if lane == 0u {
    atomicStore(&localCount, 0u);
    atomicStore(&localTriangles, 0u);
  }
  workgroupBarrier();
  let i = survivors[id.y];
  let inst = instances[i];
  let c = id.x;
  var drawn = false;
  var local = 0u;
  if c < poolClusterCount() {
    let at = poolClusterAt(c);
    let produced = pool[at + 4u];
    let belongs = pool[at + 5u];
    let base = id.y * poolGroupCount();
    let producedAccepts = produced == NONE || accepted[base + produced] != 0u;
    let belongsAccepts = belongs != NONE && accepted[base + belongs] != 0u;
    drawn = lodDrawn(producedAccepts, belongsAccepts) && clusterVisible(c, inst);
    if drawn {
      local = atomicAdd(&localCount, 1u);
      atomicAdd(&localTriangles, pool[at + 8u] >> 16u);
    }
  }
  workgroupBarrier();
  let bucket = bitcast<u32>(inst.c1.w);
  if lane == 0u {
    let n = atomicLoad(&localCount);
    localBase = 0u;
    if n > 0u {
      localBase = atomicAdd(&draws[4u * bucket + 1u], n);
      atomicAdd(&stats[STATS_HEAD + 4u * bucket + 1u], atomicLoad(&localTriangles));
    }
  }
  workgroupBarrier();
  let slot = localBase + local;
  if drawn && slot < frame.flags.y { visible[bucket * frame.flags.y + slot] = vec2u(i, c); }
}

// Keeps the raw counts for the delayed read and clamps each bucket's instance count to its capacity.
@compute @workgroup_size(64)
fn clampDraws(@builtin(local_invocation_index) b: u32) {
  if b >= frame.flags.z { return; }
  let raw = atomicLoad(&draws[4u * b + 1u]);
  atomicStore(&stats[STATS_HEAD + 4u * b], raw);
  atomicStore(&draws[4u * b + 1u], min(raw, frame.flags.y));
}
`;

const VERTEX_WGSL = /* wgsl */ `
struct Varyings {
  @builtin(position) position: vec4f,
  @location(0) normal: vec3f,
  @location(1) uv: vec2f,
  @location(2) @interpolate(flat) instance: u32,
}

fn octahedral(w: u32) -> vec3f {
  let e = max(vec2f(f32(bitcast<i32>(w << 16u) >> 16u), f32(bitcast<i32>(w) >> 16u)) / 32767.0, vec2f(-1.0));
  var v = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-v.z, 0.0);
  v.x += select(t, -t, v.x >= 0.0);
  v.y += select(t, -t, v.y >= 0.0);
  return normalize(v);
}

// Decodes a grid coordinate and the normal and UV words, the same arithmetic for every mode.
fn shade(inst: LodInstance, id: u32, g: vec3u, normalWord: u32, uvWord: u32) -> Varyings {
  let p = frame.gridOrigin.xyz + frame.gridStep.xyz * vec3f(g);
  var out: Varyings;
  out.position = frame.viewProj * vec4f(lodWorld(inst, p), 1.0);
  let n = octahedral(normalWord);
  out.normal = inst.c0.xyz * n.x + inst.c1.xyz * n.y + inst.c2.xyz * n.z;
  out.uv = frame.uvGrid.xy + frame.uvGrid.zw * vec2f(f32(uvWord & 0xffffu), f32(uvWord >> 16u));
  out.instance = id;
  return out;
}

@fragment
fn fragment(in: Varyings) -> @location(0) vec4f {
  let n = normalize(in.normal);
  let diffuse = max(dot(n, frame.light.xyz), 0.0);
  var h = in.instance * 0x9e3779b1u;
  h = (h ^ (h >> 15u)) * 0x85ebca6bu;
  let tint = vec3f(0.55, 0.58, 0.6) + 0.35 * vec3f(f32(h & 255u), f32((h >> 8u) & 255u), f32((h >> 16u) & 255u)) / 255.0;
  let pattern = 0.88 + 0.12 * sin(in.uv.x * 90.0) * sin(in.uv.y * 90.0);
  return vec4f(tint * pattern * (0.2 + 0.8 * diffuse), 1.0);
}
`;

const CLUSTER_DRAW_WGSL = /* wgsl */ `
@group(0) @binding(3) var<storage, read> visible: array<vec2u>;

// Instance index → visible pair; vertex index → triangle corner, which is also the corner's byte in the
// cluster's index block. Slots past the cluster's triangles collapse outside the clip volume.
@vertex
fn clusterVertex(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Varyings {
  let pair = visible[ii];
  let at = poolClusterAt(pair.y);
  if vi >= 3u * (pool[at + 8u] >> 16u) {
    var out: Varyings;
    out.position = vec4f(2.0, 2.0, 2.0, 1.0);
    out.normal = vec3f(0.0, 0.0, 1.0);
    out.uv = vec2f(0.0);
    out.instance = 0u;
    return out;
  }
  let word = pool[pool[at + 7u] + (vi >> 2u)];
  let local = (word >> ((vi & 3u) * 8u)) & 0xffu;
  let v = pool[at + 6u] + VERTEX_WORDS * local;
  let g = vec3u(pool[at + 9u] + (pool[v] & 0xffffu), pool[at + 10u] + (pool[v] >> 16u), pool[at + 11u] + (pool[v + 1u] & 0xffffu));
  return shade(instances[pair.x], pair.x, g, pool[v + 2u], pool[v + 3u]);
}
`;

const MESH_DRAW_WGSL = /* wgsl */ `
@group(0) @binding(3) var<storage, read> instanceIds: array<u32>;

// The same 16-byte record as the pool's, with origin 0, through an ordinary vertex buffer.
@vertex
fn meshVertex(@location(0) record: vec4u, @builtin(instance_index) ii: u32) -> Varyings {
  let id = instanceIds[ii];
  let g = vec3u(record.x & 0xffffu, record.x >> 16u, record.y & 0xffffu);
  return shade(instances[id], id, g, record.z, record.w);
}
`;

type Stage = 'cull' | 'draw';

/**
 * Deliberate faults of the draw path for proving the page's checks: `?break=` names one. Each names the shader it
 * changes and a line that occurs exactly once in it.
 */
export const DRAW_BREAKS: Readonly<Record<string, { readonly stage: Stage; readonly from: string; readonly to: string }>> = {
  // A decode that loses the cluster origin's z: clusters land away from their neighbours.
  decode: { stage: 'draw', from: 'pool[at + 11u] + (pool[v + 1u] & 0xffffu)', to: '(pool[v + 1u] & 0xffffu)' },
  // A vertex stage that drops the last triangle of every cluster.
  lastTriangle: { stage: 'draw', from: 'if vi >= 3u * (pool[at + 8u] >> 16u) {', to: 'if vi + 3u >= 3u * (pool[at + 8u] >> 16u) {' },
  // The belongs-to test at 1.5 tau while the produced-by test keeps tau: the two sides of a switch disagree.
  parentTau: {
    stage: 'cull', from: 'let belongsAccepts = belongs != NONE && accepted[base + belongs] != 0u;',
    to: 'var wide = frame.lod;\n    wide.tau = 1.5 * wide.tau;\n    let belongsAccepts = belongs != NONE && lodGroupAccepts(belongs, inst, wide);',
  },
  // The coarse shortcut emits only its first root cluster.
  shortcut: { stage: 'cull', from: 'for (var k = 0u; k < pool[9]; k++) {', to: 'for (var k = 0u; k < min(pool[9], 1u); k++) {' },
};

/** Faults the pages apply outside the shaders: no capacity growth, and a deliberate validation error. */
export const PAGE_BREAKS: readonly string[] = ['nogrow', 'validation'];

/** Throws for a fault no shader or page knows, so a misspelt `?break=` cannot pass as a clean run. */
export function checkFault(fault: string | null): void {
  if (fault === null || fault in DRAW_BREAKS || fault in RULE_BREAKS || PAGE_BREAKS.includes(fault)) return;
  throw new Error(`Unknown fault ${fault}: expected one of ${[...Object.keys(DRAW_BREAKS), ...Object.keys(RULE_BREAKS), ...PAGE_BREAKS].join(', ')}`);
}

/** The shader with the fault applied when the fault is this stage's. Throws when its line is missing or repeated. */
function applyFault(code: string, fault: string | null, stage: Stage): string {
  checkFault(fault);
  if (fault === null || !(fault in DRAW_BREAKS) || DRAW_BREAKS[fault].stage !== stage) return code;
  const { from, to } = DRAW_BREAKS[fault];
  const at = code.indexOf(from);
  if (at < 0 || code.indexOf(from, at + 1) >= 0) throw new Error(`Draw fault ${fault}: its line occurs ${at < 0 ? 'nowhere' : 'more than once'} in the ${stage} shader`);
  return code.slice(0, at) + to + code.slice(at + from.length);
}

const header = (fault: string | null) => `const STATS_HEAD = ${STATS_HEAD}u;\n${POOL_WGSL}\n${ruleSource(fault !== null && fault in RULE_BREAKS ? fault : null)}\n${FRAME_WGSL}`;

export function cullSource(fault: string | null): string {
  return applyFault(header(fault) + CULL_WGSL, fault, 'cull');
}

export function clusterDrawSource(fault: string | null): string {
  return applyFault(header(fault) + VERTEX_WGSL + CLUSTER_DRAW_WGSL, fault, 'draw');
}

export function meshDrawSource(): string {
  return header(null) + VERTEX_WGSL + MESH_DRAW_WGSL;
}
