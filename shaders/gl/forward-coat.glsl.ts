// The clear coat half of the WebGL 2 forward text (forward.glsl.ts): sampleSurface's coat block and the coat's light.
// Only a scene with a coated material loads it (loadForwardText), so another one never fetches it.
import { MIN_ROUGHNESS } from '../../src/render/material-layout.ts';
import { MC_FACTORS, MC_UV_LINEAR, MC_UV_OFFSET, REGION_CLEARCOAT, materialFloatsWgsl } from '../../src/render/material-layout.ts';

const m = (v: string, at: number, count: 1 | 2 | 4): string => materialFloatsWgsl(v, at, count);
const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** sampleSurface's coat block. */
export const sample = (): string => `#ifdef CLEARCOAT
  {
    // forward.wgsl.ts COAT_SAMPLE: the factors and the coat textures' one placement are the material's coat block,
    // region ${REGION_CLEARCOAT}: ${REGION_CLEARCOAT}·N + slot.
    MaterialParams cc = readMaterial(${REGION_CLEARCOAT}u * blocks + v_ids.x);
    vec4 coatLinear = ${m('cc', MC_UV_LINEAR, 4)};
    vec2 coatUv = vec2(dot(coatLinear.xy, uv), dot(coatLinear.zw, uv)) + ${m('cc', MC_UV_OFFSET, 2)};
    float coatStrength = ${m('cc', MC_FACTORS, 1)};
    float coatRoughness = ${m('cc', MC_FACTORS + 1, 1)};
#ifdef MAP_CLEARCOAT
    coatStrength *= texture(clearcoatTex, coatUv).r;
#endif
#ifdef MAP_CLEARCOAT_ROUGHNESS
    coatRoughness *= texture(clearcoatRoughnessTex, coatUv).g;
#endif
    s.coat = vec2(clamp(coatStrength, 0.0, 1.0), clamp(coatRoughness, ${f(MIN_ROUGHNESS)}, 1.0));
    // Without a normal map of its own the coat follows the geometry, not the material's normal map (the extension's rule).
    s.coatN = s.ng;
#ifdef MAP_CLEARCOAT_NORMAL
    {
      vec2 coatTexel = texture(clearcoatNormalTex, coatUv).xy;
      // The frame the material's normal map takes (the vertex tangents), turned with the face as it is.
      float side = front ? 1.0 : -1.0;
      vec3 n0 = s.ng * side;
      vec3 t0 = normalize(v_tangent.xyz - n0 * dot(n0, v_tangent.xyz));
      vec3 ct = t0 * side;
      vec3 cb = v_tangent.w * cross(n0, t0) * side;
      vec2 cn = coatTexel * 2.0 - 1.0;
      float cz = sqrt(clamp(1.0 - dot(cn, cn), 0.0, 1.0));
      cn *= ${m('cc', MC_FACTORS + 2, 1)};
      s.coatN = normalize(ct * cn.x + cb * cn.y + s.ng * cz);
    }
#endif
  }
#endif
`;

/** coatSpecular, coatEnvironment and coatLayer, with COAT_LAYER for a text with and without a coat. */
export const COAT_GLSL: string = `#ifdef CLEARCOAT
// forward.wgsl.ts COAT_DECLARATIONS: the coat's GGX highlight for one light, f · N·L, with the Fresnel term of the
// coat's IOR 1.5 (f0 = DIELECTRIC_F0).
float coatSpecular(vec3 N, vec3 V, vec3 L, float NoV, float a, float k) {
  float NoL = dot(N, L);
  if (NoL <= 0.0) { return 0.0; }
  vec3 H = halfVector(L, V);
  float F = DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(clamp(dot(V, H), 0.0, 1.0));
  return F * D_GGXFiltered(clamp(dot(N, H), 0.0, 1.0), a, k) * V_SmithGGXCorrelated(NoV, NoL, a) * NoL;
}

// The coat's reflection of the environment: the prefiltered cube at the coat's roughness along its normal's reflection,
// read as the material's own is (a custom environment's GGX levels, customEnvironment), weighted by the split-sum
// response of f0 = DIELECTRIC_F0. Nothing when the environment is off.
vec3 coatEnvironment(Surface s, vec3 V, float NoV, float a, float maxMip) {
  if (frame.exposure.y <= 0.0) { return vec3(0.0); }
  vec3 N = s.coatN;
  float roughness = footprintRoughness(a, s.footprint);
#ifdef CUSTOM_ENV
  float lod = max(0.0, maxMip + log2(roughness));
  vec3 leaned = mix(reflect(-V, N), N, a * a);
  vec3 direction = normalize(dot(leaned, leaned) > 1e-8 ? leaned : N);
#else
  float lod = roughness * maxMip;
  vec3 direction = reflect(-V, N);
#endif
  vec3 prefiltered = textureLod(envCube, direction, lod).rgb * frame.exposure.y;
  return prefiltered * envBRDFApprox(vec3(DIELECTRIC_F0), s.coat.y, NoV).x;
}

// What lies under the coat, dimmed by the coat's Fresnel at the view, and the coat's own light, each by its strength.
vec3 coatLayer(Surface s, float NoV, vec3 under, vec3 coat) {
  float fc = s.coat.x * (DIELECTRIC_F0 + (1.0 - DIELECTRIC_F0) * schlickWeight(NoV));
  return under * (1.0 - fc) + coat * s.coat.x;
}
#define COAT_LAYER(under, coat) coatLayer(s, coatNoV, under, coat)
#else
#define COAT_LAYER(under, coat) (under)
#endif

`;
