// The KHR_materials_specular half of the WebGL 2 forward text (forward.glsl.ts), which glass draws with too:
// sampleSurface's specular block and the BRDF with the extension's f0 and f90. Only a scene with such a material loads
// it (loadForwardText), so another one never fetches it.
import { MS_COLOR_UV_LINEAR, MS_COLOR_UV_OFFSET, MS_FACTOR, MS_UV_LINEAR, MS_UV_OFFSET, REGION_SPECULAR, UV1_SPECULAR, UV1_SPECULAR_COLOR, materialFloatsWgsl } from '../../src/render/material-layout.ts';

const m = (v: string, at: number, count: 1 | 2 | 4): string => materialFloatsWgsl(v, at, count);

/** sampleSurface's specular block. */
export const sample = (): string => `#ifdef SPECULAR
  {
    // forward.wgsl.ts SPECULAR_SAMPLE: the factors and the textures' placement are the material's specular block,
    // region ${REGION_SPECULAR}: ${REGION_SPECULAR}·N + slot; the clamp is the extension's, before the weight.
    MaterialParams sp = readMaterial(${REGION_SPECULAR}u * blocks + v_ids.x);
    vec4 linear = ${m('sp', MS_UV_LINEAR, 4)};
#ifdef SECONDARY_UV
    vec2 specularInput = (uvSlots & ${UV1_SPECULAR}u) != 0u ? v_secondaryUv : uv;
    vec2 colorInput = (uvSlots & ${UV1_SPECULAR_COLOR}u) != 0u ? v_secondaryUv : uv;
    vec4 colorLinear = ${m('alt', MS_COLOR_UV_LINEAR, 4)};
    vec2 colorUv = vec2(dot(colorLinear.xy, colorInput), dot(colorLinear.zw, colorInput)) + ${m('alt', MS_COLOR_UV_OFFSET, 2)};
#else
    vec2 specularInput = uv;
#endif
    vec2 specularUv = vec2(dot(linear.xy, specularInput), dot(linear.zw, specularInput)) + ${m('sp', MS_UV_OFFSET, 2)};
#ifndef SECONDARY_UV
    vec2 colorUv = specularUv;
#endif
    vec4 factor = ${m('sp', MS_FACTOR, 4)};
    vec3 specularColor = vec3(1.0);
    float specularWeight = factor.w;
#ifdef MAP_SPECULAR_COLOR
    specularColor = texture(specularColorTex, colorUv).rgb;
#endif
#ifdef MAP_SPECULAR
    specularWeight *= texture(specularTex, specularUv).a;
#endif
    s.specular = vec4(min(factor.rgb * specularColor, vec3(1.0)) * specularWeight, specularWeight);
  }
#endif
`;

/** pbr.wgsl.ts PBR_SPECULAR_WGSL: the BRDF and environment terms of a KHR_materials_specular surface. */
export const PBR_SPECULAR_GLSL: string = `
// glTF's mix(dielectric_brdf, metal_brdf, metallic) with KHR_materials_specular (pbr.wgsl.ts brdfTermsSpecular).
vec3 brdfTermsSpecular(float NoV, float NoL, float NoH, float VoH, float a, float k, vec3 f0, float f90, float d0Max, float s, vec3 diffuseColor, vec3 ms) {
  float w = schlickWeight(VoH);
  vec3 F = f0 + (f90 - f0) * w;
  vec3 spec = F * (D_GGXFiltered(NoH, a, k) * V_SmithGGXCorrelated(NoV, NoL, a)) * ms;
  vec3 diff = (1.0 - d0Max - (s - d0Max) * w) * diffuseColor * (1.0 / PI);
  return (diff + spec) * NoL;
}

vec3 brdfSpecular(vec3 N, vec3 V, vec3 L, float NoV, float NoL, float a, float k, vec3 f0, float f90, float d0Max, float s, vec3 diffuseColor, vec3 ms) {
  vec3 H = halfVector(L, V);
  return brdfTermsSpecular(NoV, NoL, clamp(dot(N, H), 0.0, 1.0), clamp(dot(V, H), 0.0, 1.0), a, k, f0, f90, d0Max, s, diffuseColor, ms);
}

// envBRDFApprox is f0 · A + B, B the share of a grazing view; with an f90 below 1 that share scales with it.
vec3 envBRDFApproxSpecular(vec3 f0, float f90, float roughness, float NoV) {
  vec3 b = envBRDFApprox(vec3(0.0), roughness, NoV);
  return envBRDFApprox(f0, roughness, NoV) + (f90 - 1.0) * b;
}
`;
