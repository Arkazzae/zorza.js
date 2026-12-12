// The forward text of a baked impostor's material (materials.ts FEATURE_IMPOSTOR; MODULE_IMPOSTOR of
// shaders/forward.wgsl.ts): the module of the material's other features with the impostor composed at fixed anchors,
// each count-checked (editText), so a change to the forward text cannot drop it silently.
//
//   vertex    vs_static draws the impostor quad (src/asset/impostor-mesh.ts: four corners of the bounding sphere's
//             cube, so the instance record's mesh box gives the sphere) as a quad through the sphere's centre facing
//             the camera, wide enough to hold the sphere's silhouette (under perspective r·D/√(D² − r²) at distance D),
//             with the camera and the quad's point in the model's frame for the fragment;
//   fragment  each entry point's surface is the impostor's (impostorSample), the colour atlas in the base colour slot
//             and the normal atlas in the ORM slot (four linear channels): the three tiles nearest the direction
//             from the sphere's centre to the camera (shaders/impostor-view.wgsl.ts, the same choice for the whole
//             quad), each read where the pixel's ray meets the tile's plane and again at the depth found there
//             (parallax), blended by their weights × coverage; the normal atlas's model-frame normal turned by the
//             instance's rotation; the pixel lit where the ray meets the surface (the blended depth), not on the quad.
// The quad's depth is the sphere centre's plane: an impostor sorts and occludes as a card through its centre.

import { EngineError } from '../src/core/assert.ts';
import { editText } from './edit-text.ts';
import impostorView from './impostor-view.wgsl.ts';

/** VsOut's fields for the fragment stage, at locations no other text of an impostor's module uses (hooks are refused). */
const VARYINGS = /* wgsl */ `
  // The quad's point relative to the sphere's centre, model frame and units; w the sphere's radius.
  @location(9) impPoint: vec4f,
  // xyz: the camera relative to the sphere's centre (w 1, perspective) or the direction toward it (w 0, orthographic), model frame.
  @location(10) @interpolate(flat) impCam: vec4f,
  // The instance's rotation, to turn the atlas's model-frame normals.
  @location(11) @interpolate(flat) impQuat: vec4f,
  // xyz: the sphere's centre in the world; w the instance's scale.
  @location(12) @interpolate(flat) impCentre: vec4f,`;

const PIECE = /* wgsl */ `
// ---- impostor (shaders/impostor-draw.wgsl.ts)
${impostorView}

fn impostorConj(q: vec4f) -> vec4f { return vec4f(-q.xyz, q.w); }

fn impostorVertex(f: Fetched, v: StaticIn) -> VsOut {
  let inst = f.inst;
  // The mesh box is the sphere's cube: its centre is the sphere's, its half side the radius.
  let centreModel = inst.posOffset.xyz + 0.5 * inst.posScale.xyz;
  let radius = 0.5 * inst.posScale.x;
  let corner = v.position.xy * 2.0 - 1.0;
  let scale = f.ps.w;
  let centre = f.ps.xyz + quatRotate(f.q, centreModel * scale);
  let rw = radius * scale;
  let right = vec3f(frame.view[0][0], frame.view[1][0], frame.view[2][0]);
  let up = vec3f(frame.view[0][1], frame.view[1][1], frame.view[2][1]);
  let back = vec3f(frame.view[0][2], frame.view[1][2], frame.view[2][2]);
  let ortho = frame.proj[3][3] != 0.0;
  var toCam = back;
  var grow = 1.0;
  if (!ortho) {
    let dv = frame.camera.xyz - centre;
    let dist = max(length(dv), 1e-6);
    toCam = dv / dist;
    grow = dist / sqrt(max(dist * dist - rw * rw, 1e-6 * dist * dist));
  }
  // The quad's axes: perpendicular to the direction to the camera, its up as near the camera's as that allows.
  var bx = cross(up, toCam);
  if (dot(bx, bx) < 1e-12) { bx = right; }
  bx = normalize(bx);
  let by = cross(toCam, bx);
  let world = centre + (bx * corner.x + by * corner.y) * (rw * grow);
  let inv = impostorConj(f.q);
  let local = quatRotate(inv, world - f.ps.xyz) / scale;
  var o = finishVertex(f, local, quatRotate(inv, toCam), quatRotate(inv, bx), 1.0, vec4f(corner * 0.5 + 0.5, 0.0, 0.0));
  o.impPoint = vec4f(local - centreModel, radius);
  if (ortho) {
    o.impCam = vec4f(quatRotate(inv, back), 0.0);
  } else {
    o.impCam = vec4f(quatRotate(inv, frame.camera.xyz - f.ps.xyz) / scale - centreModel, 1.0);
  }
  o.impQuat = f.q;
  o.impCentre = vec4f(centre, scale);
  return o;
}

struct ImpostorSample {
  s: Surface,
  // The fragment's varyings with world (and normal) where the ray meets the impostor's surface.
  v: VsOut,
}

// One tile's colour and normal texels where the ray meets its surface: the normal atlas read on the tile's plane for
// the depth, then both atlases at the parallax uv. A ray that leaves the tile there sees nothing of it (coverage 0):
// the texels are read clamped to the tile, so no neighbour bleeds in, and their coverage is dropped.
struct ImpostorTexels {
  color: vec4f,
  normal: vec4f,
}

fn impostorInTile(uv: vec2f) -> f32 {
  return select(0.0, 1.0, all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0)));
}

fn impostorTexels(tile: vec2i, grid: i32, hemi: bool, radius: f32, o: vec3f, r: vec3f, gx: vec2f, gy: vec2f) -> ImpostorTexels {
  let g = f32(grid);
  let plane = impostorTileUv(tile, grid, hemi, radius, o, r).xy;
  let first = textureSampleGrad(ormTex, materialSampler, (vec2f(tile) + clamp(plane, vec2f(0.0), vec2f(1.0))) / g, gx, gy);
  // Off the tile on its plane: the depth of the plane itself (the sphere's centre).
  let depth = select(0.5, first.b, impostorInTile(plane) > 0.0);
  let parallax = impostorParallaxUv(tile, grid, hemi, radius, depth, o, r).xy;
  let uv = (vec2f(tile) + clamp(parallax, vec2f(0.0), vec2f(1.0))) / g;
  let inside = impostorInTile(parallax);
  let color = textureSampleGrad(baseColorTex, materialSampler, uv, gx, gy);
  return ImpostorTexels(vec4f(color.rgb, color.a * inside), textureSampleGrad(ormTex, materialSampler, uv, gx, gy));
}

fn impostorSample(raw: VsOut) -> ImpostorSample {
  let m = materials[raw.ids.x];
  let grid = i32(m.pbr.z + 0.5);
  let hemi = m.pbr.w > 0.5;
  let radius = raw.impPoint.w;
  let o = raw.impPoint.xyz;
  // d: from the sphere's centre toward the camera (the tiles); r: the pixel's ray.
  let d = normalize(raw.impCam.xyz);
  var r = -d;
  if (raw.impCam.w > 0.5) { r = normalize(o - raw.impCam.xyz); }
  let t = impostorTiles(d, grid, hemi);
  // Filtering footprint: the first tile's plane uv is continuous over the quad (the tiles are the instance's).
  let footprintUv = impostorTileUv(t.a, grid, hemi, radius, o, r).xy / f32(grid);
  let gx = dpdx(footprintUv);
  let gy = dpdy(footprintUv);
  let a = impostorTexels(t.a, grid, hemi, radius, o, r, gx, gy);
  let b = impostorTexels(t.b, grid, hemi, radius, o, r, gx, gy);
  let c = impostorTexels(t.c, grid, hemi, radius, o, r, gx, gy);
  let blend = impostorBlend(a.color, b.color, c.color, t.weights);
  let wc = t.weights * vec3f(a.color.a, b.color.a, c.color.a);
  let total = wc.x + wc.y + wc.z;
  let nm = impostorDecode(a.normal.xy, false) * wc.x + impostorDecode(b.normal.xy, false) * wc.y + impostorDecode(c.normal.xy, false) * wc.z;
  let nModel = select(d, normalize(nm), dot(nm, nm) > 1e-12);
  let depth = select(0.5, (a.normal.b * wc.x + b.normal.b * wc.y + c.normal.b * wc.z) / total, total > 0.0);
  let hit = impostorHitPosition(t.a, grid, hemi, radius, depth, o, r);
  let q = raw.impQuat;
  let n = normalize(quatRotate(q, nModel));

  var s: Surface;
  let base = vec4f(blend.rgb, blend.a) * m.baseColor * raw.tint;
  s.base = base.rgb;
  s.alpha = base.a;
  s.n = n;
  s.ng = n;
  s.roughness = clamp(m.pbr.x, MIN_ROUGHNESS, 1.0);
  s.footprint = specularFootprint(n);
  s.metallic = clamp(m.pbr.y, 0.0, 1.0);
  s.occlusion = 1.0;
  s.emissive = m.emissive.rgb;
  var v = raw;
  v.world = raw.impCentre.xyz + quatRotate(q, select(o, hit.xyz, hit.w > 0.5) * raw.impCentre.w);
  v.normal = n;
  return ImpostorSample(s, v);
}
`;

/** vs_static of every module an impostor can have (static layout only: impostor quads are static meshes). */
export const IMPOSTOR_VERTEX_ANCHOR: string = `fn vs_static(v: StaticIn, @builtin(instance_index) ii: u32) -> VsOut {
  let f = fetchInstance(ii);
  let local = f.inst.posOffset.xyz + v.position.xyz * f.inst.posScale.xyz;
  let n = octDecode(v.normalTangent.xy);
  let t = octDecode(v.normalTangent.zw);
  return finishVertex(f, local, n, t, select(-1.0, 1.0, v.position.w > 0.5), v.uv);
}`;

/** The first line of each solid entry point (fs_opaque, fs_mask, fs_blend): the surface the rest of it shades. */
const FRAGMENT_ANCHOR = /(\nfn fs_(?:opaque|mask|blend)\()in: VsOut(, @builtin\(front_facing\) front: bool\) -> @location\(0\) vec4f \{\n)  let s = sampleSurface\(in, front\);\n/g;

/** `text` (a forward module without additive, glass, coat, stretch, morph or a second UV set) drawing an impostor. */
export function impostorForwardWgsl(text: string): string {
  const entries = text.match(FRAGMENT_ANCHOR)?.length ?? 0;
  if (entries !== 3) throw new EngineError(`impostor-draw.wgsl.ts: the forward text has ${entries} solid entry points, not 3`);
  text = text.replace(FRAGMENT_ANCHOR, '$1raw: VsOut$2  let ip = impostorSample(raw);\n  let in = ip.v;\n  let s = ip.s;\n');
  return editText(text, [
    ['struct VsOut {', `struct VsOut {${VARYINGS}`, 1],
    [IMPOSTOR_VERTEX_ANCHOR, `fn vs_static(v: StaticIn, @builtin(instance_index) ii: u32) -> VsOut {\n  return impostorVertex(fetchInstance(ii), v);\n}`, 1],
  ], 'impostor-draw.wgsl.ts') + PIECE;
}
