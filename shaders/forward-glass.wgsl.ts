// The glass text of the forward modules (forward.wgsl.ts MODULE_GLASS): the material's glass block, the refraction
// through opaqueColor and the fallback. forward.wgsl.ts loads it (loadGlassText) only for a scene with a glass material,
// so a page without one never fetches it.
import { editText } from './edit-text.ts';
import { GLASS_TEXTURES, TARGETS_GROUP, bindingsWgsl } from '../src/render/bindings.ts';
import {
  MG_DISPERSION, MG_THICKNESS_LINEAR, MG_THICKNESS_OFFSET, MG_TRANSMISSION_LINEAR, MG_TRANSMISSION_OFFSET, REGION_GLASS, REGION_GLASS_PLACEMENT,
  materialFloatsWgsl,
} from '../src/render/material-layout.ts';

const GLASS_SAMPLE = /* wgsl */ `
  let g = materials[${REGION_GLASS}u * frame.counts.w + in.ids.x];
  s.glass = g.baseColor;
  s.transmissionRoughness = clamp(m.pbr.x * orm.g, 0.0, 1.0);
  s.attenuation = g.emissive.rgb;
  s.thicknessScale = g.pbr.xyz;
  if (MAP_TRANSMISSION || MAP_THICKNESS) {
    let gp = materials[${REGION_GLASS_PLACEMENT}u * frame.counts.w + in.ids.x];
    if (MAP_TRANSMISSION) {
      let m = ${materialFloatsWgsl('gp', MG_TRANSMISSION_LINEAR, 4)};
      let coord = vec2f(dot(m.xy, uv), dot(m.zw, uv)) + ${materialFloatsWgsl('gp', MG_TRANSMISSION_OFFSET, 2)};
      s.glass.x *= textureSample(transmissionTex, materialSampler, coord).r;
    }
    if (MAP_THICKNESS) {
      let m = ${materialFloatsWgsl('gp', MG_THICKNESS_LINEAR, 4)};
      let coord = vec2f(dot(m.xy, uv), dot(m.zw, uv)) + ${materialFloatsWgsl('gp', MG_THICKNESS_OFFSET, 2)};
      s.glass.y *= textureSample(thicknessTex, materialSampler, coord).g;
    }
  }`;

const glassRay = (ior: string): string => /* wgsl */ `  // Refract from the front interface and approximate travel to the far side by the declared thickness.
  // Three.js uses the model's axis lengths to turn that mesh-space distance into world units.
  let direction = refract(-V, s.n, 1.0 / ${ior});
  let ray = direction * (s.glass.y * in.modelScale * s.thicknessScale);
  let exitClip = frame.viewProj * vec4f(in.world + ray, 1.0);
  var pixel = in.clip.xy;
  var weightExit = 1.0;
  if (s.glass.y > 0.0 && exitClip.w > 0.0) {
    pixel = (exitClip.xy / exitClip.w * vec2f(0.5, -0.5) + 0.5) * frame.viewport.xy;
    if (s.refractionEdgeFade > 0.0) {
      // Work in the active view, before clamping to the valid texel centres. Only the transition needs two taps.
      let margin = min(pixel, frame.viewport.xy - pixel);
      let edge = min(margin.x, margin.y) - 0.5;
      let width = s.refractionEdgeFade * min(frame.viewport.x, frame.viewport.y);
      if (edge <= 0.0) { pixel = in.clip.xy; }
      else if (edge < width) { weightExit = smoothstep(0.0, width, edge); }
    }
  }
  let lod = log2(f32(textureDimensions(opaqueColor, 0).x)) * s.transmissionRoughness * clamp(2.0 * ${ior} - 2.0, 0.0, 1.0);
  var background = glassBackground(in, pixel, lod, display);
  if (weightExit < 1.0) {
    background = mix(glassBackground(in, in.clip.xy, lod, display), background, weightExit);
  }`;

const GLASS_ATTENUATION = /* wgsl */ `  var attenuation = vec3f(1.0);
  let distance = length(ray);
  if (distance > 0.0 && s.glass.z > 0.0) {
    attenuation = pow(s.attenuation, vec3f(min(distance * s.glass.z, 1e20)));
  }`;

const DISPERSION_TAP = /* wgsl */ `
fn transmissionTap(in: VsOut, s: Surface, V: vec3f, ior: f32, display: bool) -> vec3f {
${glassRay('ior')}

${GLASS_ATTENUATION}
  return background * attenuation;
}

fn dispersedTransmission(in: VsOut, s: Surface, V: vec3f, display: bool) -> vec3f {
  let ior = s.glass.w;
  // A thickness map can reduce an otherwise dispersive material to a thin surface.
  if (s.glass.y <= 0.0 || s.dispersion <= 0.0 || ior <= 1.0) { return transmissionTap(in, s, V, ior, display); }
  let spread = s.dispersion * 0.025;
  // Red clamps at one. Use the spread relative to (IOR - 1) to avoid subtracting two overflowing IORs.
  let redIor = select(1.0, 1.0 + (ior - 1.0) * (1.0 - spread), spread < 1.0);
  let red = transmissionTap(in, s, V, redIor, display).r;
  let green = transmissionTap(in, s, V, ior, display).g;
  let blue = transmissionTap(in, s, V, ior + (ior - 1.0) * spread, display).b;
  return vec3f(red, green, blue);
}
`;

function glassRefraction(dispersion: boolean): string {
  return /* wgsl */ `
${bindingsWgsl(3, TARGETS_GROUP)}
// Each tap gets the same roughness, colour conversion and optional volume transport (volume-glass.wgsl.ts).
fn glassBackground(in: VsOut, pixel: vec2f, lod: f32, display: bool) -> vec3f {
  // With dynamic resolution only the viewport-sized rectangle of the allocation holds this frame.
  let p = clamp(pixel, vec2f(0.5), frame.viewport.xy - 0.5);
  let size = vec2f(textureDimensions(opaqueColor, 0));
  var background: vec3f;
  if (lod >= 1.0 || all(size == frame.viewport.xy)) {
    background = textureSampleLevel(opaqueColor, opaqueSampler, p / frame.viewport.xy, lod).rgb;
  } else {
    background = textureSampleLevel(opaqueColor, opaqueSampler, p / size, 0.0).rgb;
    if (lod > 0.0) {
      background = mix(background, textureSampleLevel(opaqueColor, opaqueSampler, p / frame.viewport.xy, 1.0).rgb, lod);
    }
  }
  if (display) { background = linearizeGlassColor(background); }
  return background;
}
${dispersion ? DISPERSION_TAP : ''}
fn refractedColor(in: VsOut, s: Surface, V: vec3f, NoV: f32, display: bool) -> vec3f {
  let weight = s.glass.x * (1.0 - s.metallic);
  if (weight <= 0.0 || s.glass.w == 0.0) { return vec3f(0.0); }

${dispersion ? '  let transmitted = dispersedTransmission(in, s, V, display);' : `${glassRay('s.glass.w')}

${GLASS_ATTENUATION}`}
  // The integrated Fresnel share reflected by the dielectric is unavailable for transmission.
  let reflection = clamp(envBRDFApproxSpecular(s.specular.rgb, s.specular.a, s.roughness, NoV), vec3f(0.0), vec3f(1.0));
  return ${dispersion ? 'transmitted' : 'background * attenuation'} * s.base * (vec3f(1.0) - reflection) * weight;
}

fn linearizeGlassColor(srgb: vec3f) -> vec3f {
  let c = max(srgb, vec3f(0.0));
  return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}
`;
}

/**
 * The glass text of a forward module: `base`, its specular text without glass, with the edits of glass. `fallback`: the
 * blended surface without refraction. `display`: the transmitted light joins in display RGB (display fog). `stretched`:
 * how often the stretch text returns finishVertex (2, or 4 with morph targets), 0 for a module without per-axis scale.
 */
export function forwardGlassWgsl(base: string, fallback: boolean, display: boolean, dispersion: boolean, stretched: number): string {
  const helpers = fallback ? '' : glassRefraction(dispersion);
  const alpha = fallback ? /* wgsl */ `
  if (g.emissive.w == 0.0) { s.alpha = 1.0; }
  if (g.emissive.w == 1.0) { s.alpha = select(0.0, 1.0, s.alpha >= m.emissive.w); }
  let through = s.glass.x * (1.0 - s.metallic) * (1.0 - s.specular.r);
  s.alpha *= 1.0 - through * max(s.attenuation.r, max(s.attenuation.g, s.attenuation.b));` : '';
  const diffuse = fallback ? '1.0' : '(1.0 - s.glass.x)';
  const transmitted = fallback || display ? '' : ' + refractedColor(in, s, V, NoV, false)';
  const fadeField = fallback ? '' : '\n  refractionEdgeFade: f32,';
  const fadeSample = fallback ? '' : '\n  s.refractionEdgeFade = g.emissive.w;';
  const dispersionField = dispersion ? '\n  dispersion: f32,' : '';
  const dispersionSample = dispersion ? `\n  s.dispersion = ${materialFloatsWgsl('g', MG_DISPERSION, 1)};` : '';
  const edits: (readonly [string, string, number])[] = [
    ['override MAP_EMISSIVE: bool = true;', `override MAP_EMISSIVE: bool = true;
override MAP_TRANSMISSION: bool = false;
override MAP_THICKNESS: bool = false;
${bindingsWgsl(1, GLASS_TEXTURES)}`, 1],
    ['  emissive: vec3f,', `  emissive: vec3f,\n  glass: vec4f,\n  transmissionRoughness: f32,\n  attenuation: vec3f,\n  thicknessScale: vec3f,${fadeField}${dispersionField}`, 1],
    [' * specularWeight, specularWeight);', ` * specularWeight, specularWeight);${GLASS_SAMPLE}${fadeSample}${dispersionSample}${alpha}`, 1],
    ['let diffuseColor = s.base * (1.0 - s.metallic);', `let diffuseColor = s.base * (1.0 - s.metallic) * ${diffuse};`, 1],
    ['a, maxMip, indirectDiffuse, s.specular.rgb,', `a, maxMip, indirectDiffuse * ${diffuse}, s.specular.rgb,`, 1],
    ['  var direct = vec3f(0.0);', `  var direct = vec3f(0.0)${transmitted};`, 1],
  ];
  if (!fallback) edits.push(
    ['  @location(5) @interpolate(flat) ids:', '  @location(6) @interpolate(flat) modelScale: vec3f,\n  @location(5) @interpolate(flat) ids:', 1],
    ['  o.ids = ', '  o.modelScale = vec3f(abs(f.ps.w));\n  o.ids = ', 1],
    ['\nfn shadeSurface(', `${helpers}
fn shadeSurface(`, 1],
  );
  if (!fallback && stretched !== 0) {
    edits.push(['  return finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);', `  var out = finishVertex(f, s.local, s.normal, s.tangent, s.sign, v.uv);
  out.modelScale *= abs(stretchRatios(f));
  return out;`, stretched]);
  }
  return editText(base, edits, 'glass');
}
