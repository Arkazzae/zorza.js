// WGSL shared by the parity page and the cull: pool accessors (layout in pool.ts) and decision C4.
// Every shader that selects clusters includes RULE_WGSL, so the parity gate checks the code the draw path runs.

/** Reads records of `pool: array<u32>`, which the including shader declares. */
export const POOL_WGSL = /* wgsl */ `
const NONE = 0xffffffffu;
const GROUP_WORDS = 8u;
const CLUSTER_WORDS = 12u;
const VERTEX_WORDS = 4u;

fn poolGroupCount() -> u32 { return pool[2]; }
fn poolClusterCount() -> u32 { return pool[3]; }
fn poolGroupAt(g: u32) -> u32 { return pool[4] + GROUP_WORDS * g; }
fn poolClusterAt(c: u32) -> u32 { return pool[5] + CLUSTER_WORDS * c; }
fn poolF(w: u32) -> f32 { return bitcast<f32>(pool[w]); }
fn poolSphere(at: u32) -> vec4f { return vec4f(poolF(at), poolF(at + 1u), poolF(at + 2u), poolF(at + 3u)); }
fn poolGroupError(g: u32) -> f32 { return poolF(poolGroupAt(g) + 4u); }
`;

/**
 * C4 with the projection of accepts() in selector.ts: the group error, scaled by the instance's operator-norm
 * bound, divided by the nearest depth of the instanced sphere, times pixels per unit at depth 1, times
 * sqrt(1 + radial²) for the sphere's largest distance from the optical axis. A sphere that reaches the near
 * plane never accepts.
 */
export const RULE_WGSL = /* wgsl */ `
struct LodView {
  eye: vec3f,
  near: f32,
  // Unit view direction.
  dir: vec3f,
  // Output pixels per world unit at depth 1 (perspective) or per world unit (orthographic).
  pixels: f32,
  tau: f32,
  perspective: u32,
  pad0: u32,
  pad1: u32,
}

struct LodInstance {
  // Columns of the affine object-to-world matrix. c0.w holds the operator-norm bound of the linear part,
  // bitcast(c1.w) the instance's bucket.
  c0: vec4f,
  c1: vec4f,
  c2: vec4f,
  c3: vec4f,
}

fn lodWorld(inst: LodInstance, p: vec3f) -> vec3f {
  return inst.c0.xyz * p.x + inst.c1.xyz * p.y + inst.c2.xyz * p.z + inst.c3.xyz;
}

fn lodAccepts(sphere: vec4f, error: f32, inst: LodInstance, view: LodView) -> bool {
  let scale = inst.c0.w;
  let radius = sphere.w * scale;
  let d = lodWorld(inst, sphere.xyz) - view.eye;
  let depth = dot(d, view.dir);
  let closest = depth - radius;
  if !(closest > view.near) { return false; }
  let e = error * scale;
  if view.perspective == 0u { return e * view.pixels <= view.tau; }
  let radial = (length(d - depth * view.dir) + radius) / closest;
  return (e / closest) * view.pixels * sqrt(1.0 + radial * radial) <= view.tau;
}

// Group g's error projects to at most tau.
fn lodGroupAccepts(g: u32, inst: LodInstance, view: LodView) -> bool {
  let at = poolGroupAt(g);
  return lodAccepts(poolSphere(at), poolF(at + 4u), inst, view);
}

// A cluster is drawn when its producing group accepts (a source cluster's always does, error 0) and the group
// it belongs to does not (a root cluster's never does, error infinity).
fn lodDrawn(producedAccepts: bool, belongsAccepts: bool) -> bool {
  return producedAccepts && !belongsAccepts;
}
`;

/** Deliberate faults for proving that a check fails: `?break=` names one. */
export const RULE_BREAKS: Readonly<Record<string, readonly [string, string]>> = {
  // Drop the off-axis factor: spheres away from the view axis coarsen too early.
  radial: ['* sqrt(1.0 + radial * radial) <= view.tau', '<= view.tau'],
  // Leave the instance scale out of the error, as a perspective branch without it would.
  scale: ['let e = error * scale;', 'let e = error;'],
  // Test the centre's depth against the near plane instead of the sphere's nearest point.
  near: ['let closest = depth - radius;\n  if !(closest > view.near)', 'let closest = depth - radius;\n  if !(depth > view.near)'],
  // Ignore the parent: every cluster whose producer accepts is drawn, overlapping its coarser replacement.
  parent: ['return producedAccepts && !belongsAccepts;', 'return producedAccepts;'],
};

export function ruleSource(fault: string | null): string {
  if (fault === null) return RULE_WGSL;
  const swap = RULE_BREAKS[fault];
  if (!swap) throw new Error(`Unknown rule fault ${fault}`);
  const at = RULE_WGSL.indexOf(swap[0]);
  if (at < 0 || RULE_WGSL.indexOf(swap[0], at + 1) >= 0) throw new Error(`Rule fault ${fault}: its line occurs ${at < 0 ? 'nowhere' : 'more than once'} in the rule`);
  return RULE_WGSL.slice(0, at) + swap[1] + RULE_WGSL.slice(at + swap[0].length);
}
