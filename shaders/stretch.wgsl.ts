// Per-axis instance scale in the vertex stage (ARCHITECTURE §5 Instance data, §6). The pieces here are appended only
// to the modules a scene with stretched instances creates (forward.stretch, forward.placed.stretch,
// forward.morph.stretch, forward.placed.morph.stretch, their .specular versions, the .fog of each forward one in a
// scene with fog, shadow.depth.stretch and shadow.depth.morph.stretch); no other module knows them
// (test/render/stretch.test.ts). The piece is vertex code with none of the fog edits' anchors, so the fog text of a
// stretch text is the fog text of its base with the piece appended (test/render/shader-hashes.test.ts).
//
// A stretched instance's transform slot keeps its meaning, (position, s) and (rotation), with s the largest
// |axis scale|, so every cull loop reads the same four floats. Its three ratios (scale / s per axis, in [−1, 1],
// negative on a mirrored axis) are one vec4 in a region of the same transforms buffer behind the slots: a set with
// stretched content allocates N slots × 48 B, so arrayLength(&transforms) is 3·N vec4 and slot h's ratios are at
// 2·N + h. No binding, layout or bind group is added.
//
// A scene with instance fields too keeps both in that region (instance-fields.ts): V vec4 a slot, the fields' and then
// the ratios, so arrayLength(&transforms) is (2 + V)·N and slot h's ratios are at 2·N + h·V + V − 1. The record's
// posOffset.w holds V; it is 0 in every other scene, which reads as V = 1.
//
// The pieces pre-scale the local vertex, normal and tangent and call the unchanged finishVertex and depthVertex:
//   position  r ⊙ p
//   normal    n ⊙ (r.y r.z, r.x r.z, r.x r.y) · m: the cofactor det(S)·S⁻¹ of S = diag(r), the inverse transpose
//             with no division and defined at a ratio of 0, times m = −1 when an odd number of ratios is negative
//             (det(S) < 0), so the normal keeps pointing out of the surface; finishVertex normalises it
//   tangent   r ⊙ t (a vector transforms with S); the fragment stage orthogonalises it against the normal
//   bitangent sign × m: a mirror flips the handedness of the tangent frame
// A mirror also reverses the winding, which is pipeline state: the mirror twins of these pipelines have clockwise
// front faces (forward-pipelines.ts), so front_facing, which the double-sided normal flips read, stays right.
// Skinned vertices are stretched after the joint rows and morphed ones after their deltas (glTF: morph, skin, then
// the node, here the instance).

/**
 * The ratio fetch, after the piece's header line. Needs Fetched and the transforms binding (VERTEX_FETCH_WGSL). The
 * header shares its string with code: a string of comments alone keeps them in the production build
 * (tools/shader-comments.ts), since an edit may anchor on one.
 */
const STRETCH_FETCH_WGSL = /* wgsl */ `
// Per-axis instance scale (ARCHITECTURE §5, §6): only in the modules of scenes with stretched instances.
// The per-axis ratios of the instance's slot: in the region behind the 2·N vec4 of the N slots, V vec4 a slot with the
// ratios last (V is 1 without instance fields, and then the record says 0).
fn stretchRatios(f: Fetched) -> vec3f {
  let v = max(u32(f.inst.posOffset.w), 1u);
  return transforms[arrayLength(&transforms) / (2u + v) * 2u + f.inst.transform * v + v - 1u].xyz;
}
`;

/** The forward entry points of static and skinned meshes. Needs the forward text (finishVertex, octDecode). */
const FORWARD_STRETCH_WGSL = /* wgsl */ `
struct Stretched {
  local: vec3f,
  normal: vec3f,
  tangent: vec3f,
  sign: f32,
}

// The local vertex through the ratios: position r ⊙ p, normal n ⊙ cofactor(r) · m, tangent r ⊙ t, sign × m.
fn stretchFrame(f: Fetched, local: vec3f, n: vec3f, t: vec3f, bitangentSign: f32) -> Stretched {
  let r = stretchRatios(f);
  // −1 for an odd number of negative ratios: a mirror (taken from the signs, so a tiny product cannot lose it).
  let m = select(1.0, -1.0, ((r.x < 0.0) != (r.y < 0.0)) != (r.z < 0.0));
  var s: Stretched;
  s.local = local * r;
  s.normal = n * vec3f(r.y * r.z, r.x * r.z, r.x * r.y) * m;
  s.tangent = t * r;
  s.sign = bitangentSign * m;
  return s;
}

@vertex
fn vs_static_stretch(v: StaticIn, @builtin(instance_index) ii: u32) -> VsOut {
  let f = fetchInstance(ii);
  let local = f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz;
  let s = stretchFrame(f, local, octDecode(v.normalTangent.xy), octDecode(v.normalTangent.zw), select(-1.0, 1.0, v.position.w > 0.5));
  return finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);
}

@vertex
fn vs_skinned_stretch(v: SkinnedIn, @builtin(instance_index) ii: u32) -> VsOut {
  let f = fetchInstance(ii);
  let k = skinRows(f, v.joints, v.weights);
  let bind = vec4f(f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, 1.0);
  let k3 = mat3x3f(k.r0.xyz, k.r1.xyz, k.r2.xyz);
  let local = vec3f(dot(k.r0, bind), dot(k.r1, bind), dot(k.r2, bind));
  let s = stretchFrame(f, local, octDecode(v.normalTangent.xy) * k3, octDecode(v.normalTangent.zw) * k3, select(-1.0, 1.0, v.position.w > 0.5));
  return finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);
}
`;

/** The forward entry points of meshes with morph targets. Needs the morph text (morphVertex) and the piece above. */
const FORWARD_STRETCH_MORPH_WGSL = /* wgsl */ `
@vertex
fn vs_static_morph_stretch(v: StaticIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> VsOut {
  let f = fetchInstance(ii);
  let m = morphVertex(f, vi, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, octDecode(v.normalTangent.xy), octDecode(v.normalTangent.zw));
  let s = stretchFrame(f, m.position, m.normal, m.tangent, select(-1.0, 1.0, v.position.w > 0.5));
  return finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);
}

@vertex
fn vs_skinned_morph_stretch(v: SkinnedIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> VsOut {
  let f = fetchInstance(ii);
  let m = morphVertex(f, vi, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, octDecode(v.normalTangent.xy), octDecode(v.normalTangent.zw));
  let k = skinRows(f, v.joints, v.weights);
  let bind = vec4f(m.position, 1.0);
  let k3 = mat3x3f(k.r0.xyz, k.r1.xyz, k.r2.xyz);
  let local = vec3f(dot(k.r0, bind), dot(k.r1, bind), dot(k.r2, bind));
  let s = stretchFrame(f, local, m.normal * k3, m.tangent * k3, select(-1.0, 1.0, v.position.w > 0.5));
  return finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);
}
`;

/** The depth entry points (position only). Needs the depth text (depthVertex). */
const DEPTH_STRETCH_WGSL = /* wgsl */ `
@vertex
fn vs_depth_static_stretch(v: StaticIn, @builtin(instance_index) ii: u32) -> DepthOut {
  let f = fetchInstance(ii);
  return depthVertex(f, (f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz) * stretchRatios(f), v.uv);
}

@vertex
fn vs_depth_skinned_stretch(v: SkinnedIn, @builtin(instance_index) ii: u32) -> DepthOut {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz, 1.0);
  return depthVertex(f, vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)) * stretchRatios(f), v.uv);
}
`;

/** The depth entry points of casters with morph targets. Needs the morph depth text (morphPosition). */
const DEPTH_STRETCH_MORPH_WGSL = /* wgsl */ `
@vertex
fn vs_depth_static_morph_stretch(v: StaticIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> DepthOut {
  let f = fetchInstance(ii);
  return depthVertex(f, morphPosition(f, vi, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz) * stretchRatios(f), v.uv);
}

@vertex
fn vs_depth_skinned_morph_stretch(v: SkinnedIn, @builtin(instance_index) ii: u32, @builtin(vertex_index) vi: u32) -> DepthOut {
  let f = fetchInstance(ii);
  let s = skinRows(f, v.joints, v.weights);
  let bind = vec4f(morphPosition(f, vi, f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz), 1.0);
  return depthVertex(f, vec3f(dot(s.r0, bind), dot(s.r1, bind), dot(s.r2, bind)) * stretchRatios(f), v.uv);
}
`;

/** The piece a forward module with stretched instances appends to its base text: with `morph`, also the morph entry points. */
export function forwardStretchPiece(morph: boolean): string {
  return STRETCH_FETCH_WGSL + FORWARD_STRETCH_WGSL + (morph ? FORWARD_STRETCH_MORPH_WGSL : '');
}

/** The piece a shadow depth module with stretched casters appends to its base text: with `morph`, also the morph entry points. */
export function depthStretchPiece(morph: boolean): string {
  return STRETCH_FETCH_WGSL + DEPTH_STRETCH_WGSL + (morph ? DEPTH_STRETCH_MORPH_WGSL : '');
}
