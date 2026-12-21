// The glass half of the WebGL 2 forward text (forward.glsl.ts): sampleSurface's glass block and the refraction. Only a
// scene with a glass material loads it (loadForwardText), so another one never fetches it.
import {
  MG_DISPERSION, MG_THICKNESS_LINEAR, MG_THICKNESS_OFFSET, MG_TRANSMISSION_LINEAR, MG_TRANSMISSION_OFFSET, materialFloatsWgsl,
  REGION_GLASS, REGION_GLASS_PLACEMENT, UV1_THICKNESS, UV1_TRANSMISSION,
} from '../../src/render/material-layout.ts';
import type { ForwardGlslOptions } from './forward.glsl.ts';

const m = (v: string, at: number, count: 1 | 2 | 4): string => materialFloatsWgsl(v, at, count);

// Each glass map selects its own stream before applying the two rows of its placement.
function glassUv(secondary: boolean, bit: number): string {
  const coord = secondary ? `(uvSlots & ${bit}u) != 0u ? v_secondaryUv : uv` : 'uv';
  return `vec2(dot(l.xy, ${coord}), dot(l.zw, ${coord}))`;
}

/** sampleSurface's glass block. */
export const sample = (o: ForwardGlslOptions): string => `#ifdef GLASS
  {
    // forward.wgsl.ts GLASS_SAMPLE: the material's glass block, region ${REGION_GLASS}·N + slot, and its maps' placements,
    // region ${REGION_GLASS_PLACEMENT}·N + slot, sampled before the mask test.
    MaterialParams g = readMaterial(${REGION_GLASS}u * blocks + v_ids.x);
    s.glass = g.baseColor;
    s.transmissionRoughness = clamp(mp.pbr.x * orm.g, 0.0, 1.0);
    s.attenuation = g.emissive.rgb;
    s.thicknessScale = g.pbr.xyz;
#ifdef GLASS_EXACT
    s.refractionEdgeFade = g.emissive.w;
#endif
#ifdef DISPERSION
    s.dispersion = ${m('g', MG_DISPERSION, 1)};
#endif
#if defined(MAP_TRANSMISSION) || defined(MAP_THICKNESS)
    MaterialParams gp = readMaterial(${REGION_GLASS_PLACEMENT}u * blocks + v_ids.x);
#endif
#ifdef MAP_TRANSMISSION
    {
      vec4 l = ${m('gp', MG_TRANSMISSION_LINEAR, 4)};
      s.glass.x *= texture(transmissionTex, ${glassUv(o.secondaryUv && o.mapTransmission, UV1_TRANSMISSION)} + ${m('gp', MG_TRANSMISSION_OFFSET, 2)}).r;
    }
#endif
#ifdef MAP_THICKNESS
    {
      vec4 l = ${m('gp', MG_THICKNESS_LINEAR, 4)};
      s.glass.y *= texture(thicknessTex, ${glassUv(o.secondaryUv && o.mapThickness, UV1_THICKNESS)} + ${m('gp', MG_THICKNESS_OFFSET, 2)}).g;
    }
#endif
#ifdef GLASS_FALLBACK
    // A blended surface whose alpha is what it does not let through, from the alpha its own mode gives (the glass
    // block's w: materials.ts writes the material's alpha class there under the fallback).
    if (g.emissive.w == 0.0) { s.alpha = 1.0; }
    if (g.emissive.w == 1.0) { s.alpha = s.alpha >= mp.emissive.w ? 1.0 : 0.0; }
    float through = s.glass.x * (1.0 - s.metallic) * (1.0 - s.specular.r);
    s.alpha *= 1.0 - through * max(s.attenuation.r, max(s.attenuation.g, s.attenuation.b));
#endif
  }
#endif
`;

/** The refraction through opaqueColor, under GLASS_EXACT. */
export const GLASS_GLSL: string = `#ifdef GLASS_EXACT
uniform sampler2D opaqueColor;

#ifdef DISPLAY_COLOR
// forward.wgsl.ts linearizeGlassColor: opaqueColor holds display RGB under display-space fog.
vec3 linearizeGlassColor(vec3 srgb) {
  vec3 c = max(srgb, vec3(0.0));
  return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, lessThanEqual(c, vec3(0.04045)));
}
#endif

vec3 glassBackground(vec2 pixel, float lod);

// forward.wgsl.ts glassRay and GLASS_ATTENUATION: refract at the front interface with ior, travel the declared
// thickness to the far side and read opaqueColor where that point lands, attenuated over the distance. GL's window
// rows count up from the bottom, as do opaqueColor's (a blit of the scene target) and gl_FragCoord's, so the exit
// pixel is NDC · ½ + ½ without WebGPU's turned-over y.
vec3 transmissionTap(Surface s, vec3 V, float ior) {
  vec3 direction = refract(-V, s.n, 1.0 / ior);
  vec3 ray = direction * (s.glass.y * v_modelScale * s.thicknessScale);
  vec4 exitClip = frame.viewProj * vec4(v_world + ray, 1.0);
  vec2 pixel = gl_FragCoord.xy;
  float weightExit = 1.0;
  if (s.glass.y > 0.0 && exitClip.w > 0.0) {
    pixel = (exitClip.xy / exitClip.w * 0.5 + 0.5) * frame.viewport.xy;
    if (s.refractionEdgeFade > 0.0) {
      vec2 margin = min(pixel, frame.viewport.xy - pixel);
      float edge = min(margin.x, margin.y) - 0.5;
      float width = s.refractionEdgeFade * min(frame.viewport.x, frame.viewport.y);
      if (edge <= 0.0) { pixel = gl_FragCoord.xy; }
      else if (edge < width) { weightExit = smoothstep(0.0, width, edge); }
    }
  }
  float lod = log2(float(textureSize(opaqueColor, 0).x)) * s.transmissionRoughness * clamp(2.0 * ior - 2.0, 0.0, 1.0);
  vec3 background = glassBackground(pixel, lod);
  if (weightExit < 1.0) {
    background = mix(glassBackground(gl_FragCoord.xy, lod), background, weightExit);
  }
  vec3 attenuation = vec3(1.0);
  float distance = length(ray);
  if (distance > 0.0 && s.glass.z > 0.0) {
    attenuation = pow(s.attenuation, vec3(min(distance * s.glass.z, 1e20)));
  }
  return background * attenuation;
}

// Both taps include the same optional transport (volume-glass.glsl.ts).
vec3 glassBackground(vec2 pixel, float lod) {
  vec2 p = clamp(pixel, vec2(0.5), frame.viewport.xy - 0.5);
  vec2 size = vec2(textureSize(opaqueColor, 0));
  vec3 background;
  if (lod >= 1.0 || all(equal(size, frame.viewport.xy))) {
    background = textureLod(opaqueColor, p / frame.viewport.xy, lod).rgb;
  } else {
    background = textureLod(opaqueColor, p / size, 0.0).rgb;
    if (lod > 0.0) background = mix(background, textureLod(opaqueColor, p / frame.viewport.xy, 1.0).rgb, lod);
  }
#ifdef DISPLAY_COLOR
  background = linearizeGlassColor(background);
#endif
  return background;
}

#ifdef DISPERSION
// forward.wgsl.ts dispersedTransmission: red, green and blue each through its own ior.
vec3 dispersedTransmission(Surface s, vec3 V) {
  float ior = s.glass.w;
  // A thickness map can reduce an otherwise dispersive material to a thin surface.
  if (s.glass.y <= 0.0 || s.dispersion <= 0.0 || ior <= 1.0) { return transmissionTap(s, V, ior); }
  float spread = s.dispersion * 0.025;
  // Red clamps at one. Use the spread relative to (IOR - 1) to avoid subtracting two overflowing IORs.
  float redIor = spread < 1.0 ? 1.0 + (ior - 1.0) * (1.0 - spread) : 1.0;
  float red = transmissionTap(s, V, redIor).r;
  float green = transmissionTap(s, V, ior).g;
  float blue = transmissionTap(s, V, ior + (ior - 1.0) * spread).b;
  return vec3(red, green, blue);
}
#endif

// forward.wgsl.ts glassRefraction refractedColor: the light the glass lets through.
vec3 refractedColor(Surface s, vec3 V, float NoV) {
  float weight = s.glass.x * (1.0 - s.metallic);
  if (weight <= 0.0 || s.glass.w == 0.0) { return vec3(0.0); }
#ifdef DISPERSION
  vec3 transmitted = dispersedTransmission(s, V);
#else
  vec3 transmitted = transmissionTap(s, V, s.glass.w);
#endif
  // The integrated Fresnel share reflected by the dielectric is unavailable for transmission.
  vec3 reflection = clamp(envBRDFApproxSpecular(s.specular.rgb, s.specular.a, s.roughness, NoV), vec3(0.0), vec3(1.0));
  return transmitted * s.base * (vec3(1.0) - reflection) * weight;
}

#ifdef DISPLAY_COLOR
// forward.wgsl.ts composeDisplayGlass: the transmitted light is added to the display colour in linear light.
vec3 composeDisplayGlass(Surface s, vec3 surface) {
  vec3 V = viewDirection(v_world);
  vec3 transmitted = refractedColor(s, V, max(dot(s.n, V), 1e-4));
  return linearToSrgb(clamp(linearizeGlassColor(surface) + transmitted, vec3(0.0), vec3(1.0)));
}
#endif
#endif

`;
