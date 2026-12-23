// GLSL ES 3.0 twin of shaders/impostor-draw.wgsl.ts: the forward program of a baked impostor's material
// (materials.ts FEATURE_IMPOSTOR) on WebGL 2, made by editing the forward texts (shaders/gl/forward.glsl.ts) at
// count-checked anchors (editText), so a change to them cannot drop the impostor silently. Loaded only for a scene
// that draws an impostor (src/render/gl/scene.ts, which hands it to programs.ts).
//
//   vertex    the impostor quad (src/asset/impostor-mesh.ts: four corners of the bounding sphere's cube, so the
//             instance record's mesh box gives the sphere) drawn as a quad through the sphere's centre facing the
//             camera, wide enough to hold the sphere's silhouette (r·D/√(D² − r²) at distance D under perspective),
//             with the camera and the quad's point in the model's frame for the fragment;
//   fragment  the surface is the impostor's (impostorSurface): the colour atlas in the base colour slot and the
//             normal-depth atlas in the ORM slot, the three tiles nearest the direction from the sphere's centre to
//             the camera (impostor-view.glsl.ts), each read where the pixel's ray meets the tile's plane and again at
//             the depth found there (parallax), blended by their weights × coverage; the atlas's model-frame normal
//             turned by the instance's rotation; and the pixel lit, and its shadows looked up, where the ray meets
//             the surface (v_world, a plain variable in this text, set there), not on the quad.
// The quad's depth is the sphere centre's plane: an impostor sorts and occludes as a card through its centre.

import { EngineError } from '../../src/core/assert.ts';
import { MIN_ROUGHNESS } from '../../src/render/material-layout.ts';
import { editText } from '../edit-text.ts';
import { GL_SURFACE_ANCHOR, GL_VARYING_ANCHOR, GL_VERTEX_MAIN_ANCHOR } from './forward.glsl.ts';
import impostorView from './impostor-view.glsl.ts';

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The impostor's varyings, after the ids line of either stage (hooks are refused on an impostor). */
const VARYINGS = (q: 'in' | 'out'): string => `
// The quad's point relative to the sphere's centre, model frame and units; w the sphere's radius.
${q} vec4 v_impPoint;
// xyz: the camera relative to the sphere's centre (w 1, perspective) or the direction toward it (w 0, orthographic).
flat ${q} vec4 v_impCam;
// The instance's rotation, to turn the atlas's model-frame normals.
flat ${q} vec4 v_impQuat;
// xyz: the sphere's centre in the world; w the instance's scale.
flat ${q} vec4 v_impCentre;`;

/** impostor-draw.wgsl.ts impostorVertex, as the vertex stage's main: the forward text's main is replaced whole. */
const VERTEX_MAIN = /* glsl */ `
void main() {
  Fetched f = fetchInstance(firstInstance + uint(gl_InstanceID));
  // The mesh box is the sphere's cube: its centre is the sphere's, its half side the radius.
  vec3 centreModel = f.inst.posOffset.xyz + 0.5 * f.inst.posScale.xyz;
  float radius = 0.5 * f.inst.posScale.x;
  vec2 corner = a_position.xy * 2.0 - 1.0;
  float scale = f.ps.w;
  vec3 centre = f.ps.xyz + quatRotate(f.q, centreModel * scale);
  float rw = radius * scale;
  vec3 right = vec3(frame.view[0][0], frame.view[1][0], frame.view[2][0]);
  vec3 up = vec3(frame.view[0][1], frame.view[1][1], frame.view[2][1]);
  vec3 back = vec3(frame.view[0][2], frame.view[1][2], frame.view[2][2]);
  bool ortho = frame.proj[3][3] != 0.0;
  vec3 toCam = back;
  float grow = 1.0;
  if (!ortho) {
    vec3 dv = frame.camera.xyz - centre;
    float dist = max(length(dv), 1e-6);
    toCam = dv / dist;
    grow = dist / sqrt(max(dist * dist - rw * rw, 1e-6 * dist * dist));
  }
  // The quad's axes: perpendicular to the direction to the camera, its up as near the camera's as that allows.
  vec3 bx = cross(up, toCam);
  if (dot(bx, bx) < 1e-12) { bx = right; }
  bx = normalize(bx);
  vec3 by = cross(toCam, bx);
  vec3 worldQuad = centre + (bx * corner.x + by * corner.y) * (rw * grow);
  vec4 inv = vec4(-f.q.xyz, f.q.w);
  vec3 local = quatRotate(inv, worldQuad - f.ps.xyz) / scale;
  // forward.wgsl.ts finishVertex with the quad's point, its normal toward the camera and its tangent along bx.
  vec3 world = f.ps.xyz + quatRotate(f.q, local * f.ps.w);
  gl_Position = glClip(frame.viewProj * vec4(world, 1.0));
  v_worldQuad = world;
  v_normal = normalize(quatRotate(f.q, quatRotate(inv, toCam)));
  v_tangent = vec4(normalize(quatRotate(f.q, quatRotate(inv, bx))), 1.0);
  vec2 uv = corner * 0.5 + 0.5;
  v_uv = vec4(uv * f.inst.uv0.xy + f.inst.uv0.zw, f.inst.lightmap.zw);
  v_tint = f.inst.tint;
  v_ids = uvec4(f.inst.material, f.inst.flags, f.inst.lightMask, 0u);
  v_impPoint = vec4(local - centreModel, radius);
  v_impCam = ortho ? vec4(quatRotate(inv, back), 0.0) : vec4(quatRotate(inv, frame.camera.xyz - f.ps.xyz) / scale - centreModel, 1.0);
  v_impQuat = f.q;
  v_impCentre = vec4(centre, scale);
}
`;

/** impostor-draw.wgsl.ts impostorSample, as impostorSurface: the Surface, and v_world where the ray meets the surface. */
const FRAGMENT_PIECE = /* glsl */ `
// ---- impostor (shaders/gl/impostor-draw.glsl.ts)
${impostorView}

vec3 impostorRotate(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

float impostorInTile(vec2 uv) {
  return all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0))) ? 1.0 : 0.0;
}

// One tile's colour and normal texels where the ray meets its surface: the normal atlas read on the tile's plane for
// the depth, then both atlases at the parallax uv. A ray that leaves the tile there sees nothing of it (coverage 0):
// the texels are read clamped to the tile, so no neighbour bleeds in, and their coverage is dropped.
void impostorTexels(ivec2 tile, int grid, bool hemi, float radius, vec3 o, vec3 r, vec2 gx, vec2 gy, out vec4 color, out vec4 normal) {
  float g = float(grid);
  vec2 plane = impostorTileUv(tile, grid, hemi, radius, o, r).xy;
  vec4 first = textureGrad(ormTex, (vec2(tile) + clamp(plane, vec2(0.0), vec2(1.0))) / g, gx, gy);
  // Off the tile on its plane: the depth of the plane itself (the sphere's centre).
  float depth = impostorInTile(plane) > 0.0 ? first.b : 0.5;
  vec2 parallax = impostorParallaxUv(tile, grid, hemi, radius, depth, o, r).xy;
  vec2 uv = (vec2(tile) + clamp(parallax, vec2(0.0), vec2(1.0))) / g;
  vec4 c = textureGrad(baseColorTex, uv, gx, gy);
  color = vec4(c.rgb, c.a * impostorInTile(parallax));
  normal = textureGrad(ormTex, uv, gx, gy);
}

Surface impostorSurface() {
  MaterialParams mp = readMaterial(v_ids.x);
  int grid = int(mp.pbr.z + 0.5);
  bool hemi = mp.pbr.w > 0.5;
  float radius = v_impPoint.w;
  vec3 o = v_impPoint.xyz;
  // d: from the sphere's centre toward the camera (the tiles); r: the pixel's ray.
  vec3 d = normalize(v_impCam.xyz);
  vec3 r = -d;
  if (v_impCam.w > 0.5) { r = normalize(o - v_impCam.xyz); }
  ImpostorTiles t = impostorTiles(d, grid, hemi);
  // Filtering footprint: the first tile's plane uv is continuous over the quad (the tiles are the instance's).
  vec2 footprintUv = impostorTileUv(t.a, grid, hemi, radius, o, r).xy / float(grid);
  vec2 gx = dFdx(footprintUv);
  vec2 gy = dFdy(footprintUv);
  vec4 ac, an, bc, bn, cc, cn;
  impostorTexels(t.a, grid, hemi, radius, o, r, gx, gy, ac, an);
  impostorTexels(t.b, grid, hemi, radius, o, r, gx, gy, bc, bn);
  impostorTexels(t.c, grid, hemi, radius, o, r, gx, gy, cc, cn);
  vec4 blend = impostorBlend(ac, bc, cc, t.weights);
  vec3 wc = t.weights * vec3(ac.a, bc.a, cc.a);
  float total = wc.x + wc.y + wc.z;
  vec3 nm = impostorDecode(an.xy, false) * wc.x + impostorDecode(bn.xy, false) * wc.y + impostorDecode(cn.xy, false) * wc.z;
  vec3 nModel = dot(nm, nm) > 1e-12 ? normalize(nm) : d;
  float depth = total > 0.0 ? (an.b * wc.x + bn.b * wc.y + cn.b * wc.z) / total : 0.5;
  vec4 hit = impostorHitPosition(t.a, grid, hemi, radius, depth, o, r);
  vec4 q = v_impQuat;
  vec3 n = normalize(impostorRotate(q, nModel));

  Surface s;
  vec4 base = blend * mp.baseColor * v_tint;
  s.base = base.rgb;
  s.alpha = base.a;
  s.n = n;
  s.ng = n;
  s.roughness = clamp(mp.pbr.x, ${f(MIN_ROUGHNESS)}, 1.0);
#ifndef UNLIT
  s.footprint = specularFootprint(n);
#else
  s.footprint = 0.0;
#endif
  s.metallic = clamp(mp.pbr.y, 0.0, 1.0);
  s.occlusion = 1.0;
  s.emissive = mp.emissive.rgb;
  v_world = v_impCentre.xyz + impostorRotate(q, (hit.w > 0.5 ? hit.xyz : o) * v_impCentre.w);
  return s;
}
`;

/** The forward texts of `vertex` and `fragment` (a static, impostor variant's: no hook, skin, morph or stretch) drawing an impostor. */
export function impostorForwardGlsl(vertex: string, fragment: string): { vertex: string; fragment: string } {
  const at = vertex.indexOf(GL_VERTEX_MAIN_ANCHOR);
  if (at < 0 || vertex.indexOf(GL_VERTEX_MAIN_ANCHOR, at + 1) >= 0) throw new EngineError('impostor-draw.glsl.ts: the vertex text has no single main');
  // The forward vertex text ends with its main: replaced whole.
  const tail = vertex.slice(at);
  if (!tail.endsWith('\n}\n')) throw new EngineError('impostor-draw.glsl.ts: the vertex text does not end with its main');
  return {
    vertex: editText(vertex.slice(0, at), [
      ['out vec3 v_world;\n', 'out vec3 v_worldQuad;\n', 1],
      [GL_VARYING_ANCHOR('out'), `${GL_VARYING_ANCHOR('out')}${VARYINGS('out')}`, 1],
    ], 'impostor-draw.glsl.ts') + VERTEX_MAIN,
    fragment: editText(fragment, [
      // The varying becomes the quad's point; v_world, which the shading reads, is set where the ray meets the surface.
      ['in vec3 v_world;\n', 'in vec3 v_worldQuad;\nvec3 v_world;\n', 1],
      [GL_VARYING_ANCHOR('in'), `${GL_VARYING_ANCHOR('in')}${VARYINGS('in')}`, 1],
      [GL_SURFACE_ANCHOR, `${FRAGMENT_PIECE}${editText(GL_SURFACE_ANCHOR, [['sampleSurface(gl_FrontFacing)', 'impostorSurface()', 1]], 'impostor surface')}`, 1],
    ], 'impostor-draw.glsl.ts'),
  };
}
