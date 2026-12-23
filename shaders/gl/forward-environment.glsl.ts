// The custom environment half of the WebGL 2 forward text (forward.glsl.ts): the split sum with its BRDF table. Only a
// scene with a custom environment loads it (loadForwardText), so another one never fetches it.
import { ENVIRONMENT_BRDF_SIZE, MIN_ROUGHNESS } from '../../src/render/material-layout.ts';

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** environmentScatter and customEnvironment, under CUSTOM_ENV. */
export const CUSTOM_ENV_GLSL: string = `#ifdef CUSTOM_ENV
// forward.wgsl.ts environmentScatter and customEnvironment (frame.post.w 1: a custom environment, RFC 23): the
// energy-compensated split sum (Fdez-Agüera 2019), the table giving E and the grazing Fresnel share B.
struct EnvironmentScatter {
  vec3 single;
  vec3 multiple;
};

EnvironmentScatter environmentScatter(vec3 f0, float f90, float e, float b) {
  vec3 single = f0 * (e - b) + f90 * b;
  vec3 fAvg = f0 + (vec3(f90) - f0) * (1.0 / 21.0);
  vec3 bounce = (1.0 - e) * fAvg;
  return EnvironmentScatter(single, single * bounce / max(vec3(1.0) - bounce, vec3(1e-4)));
}

vec3 customEnvironment(Surface s, vec3 N, vec3 V, float NoV, float alpha, float maxMip, vec3 indirectDiffuse, vec3 d0, float d90) {
  vec2 coords = vec2(sqrt(NoV), (s.roughness - ${f(MIN_ROUGHNESS)}) / (1.0 - ${f(MIN_ROUGHNESS)}));
  vec2 tuv = (coords * ${f(ENVIRONMENT_BRDF_SIZE - 1)} + vec2(0.5)) / ${f(ENVIRONMENT_BRDF_SIZE)};
  vec2 dfg = textureLod(envBrdf, tuv, 0.0).rg;
  float e = clamp(dfg.x, 0.0, 1.0);
  float b = clamp(dfg.y, 0.0, e);
  EnvironmentScatter dielectric = environmentScatter(d0, d90, e, b);
  vec3 reflected = dielectric.single + dielectric.multiple;
  float diffuseWeight = max(0.0, 1.0 - max(reflected.x, max(reflected.y, reflected.z)));
  vec3 indirect = s.base * (1.0 - s.metallic) * diffuseWeight * indirectDiffuse;
  if (frame.exposure.y > 0.0) {
    EnvironmentScatter metal = environmentScatter(clamp(s.base, vec3(0.0), vec3(1.0)), 1.0, e, b);
    float roughness = footprintRoughness(alpha, s.footprint);
    float lod = max(0.0, maxMip + log2(roughness));
    // At high roughness the visible reflection lobe leans towards the normal.
    vec3 reflection = mix(reflect(-V, N), N, alpha * alpha);
    vec3 direction = normalize(dot(reflection, reflection) > 1e-8 ? reflection : N);
    vec3 sharp = textureLod(envCube, direction, lod).rgb;
    // At roughness 1 the GGX prefilter is the environment's cosine-weighted irradiance / π.
    vec3 broad = textureLod(envCube, N, maxMip).rgb;
    vec3 single = sharp * mix(dielectric.single, metal.single, s.metallic);
    vec3 multiple = broad * mix(dielectric.multiple, metal.multiple, s.metallic);
    indirect += (single + multiple) * frame.exposure.y;
  }
  return indirect;
}
#endif

`;
