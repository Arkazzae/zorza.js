// PlayCanvas chunks for the shared punctual light convention. Both backends
// keep the stock material, cluster traversal, Fresnel and tone mapping.
import type * as PC from 'playcanvas';
import type { HemisphereLight } from '../shared/lighting.ts';

const glslFalloff = `
float getFalloffWindow(float radius, vec3 lightDir) {
    float scaledDistance2 = dot(lightDir, lightDir) / (radius * radius);
    float window = max(1.0 - scaledDistance2 * scaledDistance2, 0.0);
    return window * window;
}
float getFalloffInvSquared(float radius, vec3 lightDir) {
    return 16.0 * getFalloffWindow(radius, lightDir) / max(dot(lightDir, lightDir), 0.0001);
}
`;
const wgslFalloff = `
fn getFalloffWindow(radius: f32, lightDir: vec3f) -> f32 {
    let scaledDistance2 = dot(lightDir, lightDir) / (radius * radius);
    let window = max(1.0 - scaledDistance2 * scaledDistance2, 0.0);
    return window * window;
}
fn getFalloffInvSquared(radius: f32, lightDir: vec3f) -> f32 {
    return 16.0 * getFalloffWindow(radius, lightDir) / max(dot(lightDir, lightDir), 0.0001);
}
`;

const glslLambert = `
float getLightDiffuse(vec3 normal, vec3 viewDir, vec3 lightDir) {
    return max(dot(normal, -lightDir), 0.0) * 0.3183098861837907;
}
`;
const wgslLambert = `
fn getLightDiffuse(normal: vec3f, viewDir: vec3f, lightDir: vec3f) -> f32 {
    return max(dot(normal, -lightDir), 0.0) * 0.3183098861837907;
}
`;

// Evaluate the GGX distribution and correlated Smith visibility with the same
// squared alpha. PlayCanvas multiplies both lobes by the normalized Lambert
// factor, so its shared 1/pi supplies the GGX distribution normalization too.
const glslSpecular = `
float getLightSpecular(vec3 halfDir, vec3 reflDir, vec3 normal, vec3 viewDir, vec3 lightDir, float gloss, mat3 tbn) {
    float alpha = max((1.0 - gloss) * (1.0 - gloss), 0.001);
    float alpha2 = alpha * alpha;
    float noH = clamp(dot(normal, halfDir), 0.0, 1.0);
    float noV = max(dot(normal, viewDir), 0.0);
    float noL = max(dot(normal, -lightDir), 0.0);
    float distributionDenominator = (1.0 - noH * noH) + noH * noH * alpha2;
    float distribution = alpha2 / (distributionDenominator * distributionDenominator);
    float visibilityDenominator = noL * sqrt(noV * noV * (1.0 - alpha2) + alpha2)
        + noV * sqrt(noL * noL * (1.0 - alpha2) + alpha2);
    return distribution * 0.5 / max(visibilityDenominator, 0.00001);
}
`;
const wgslSpecular = `
fn getLightSpecular(halfDir: vec3f, reflDir: vec3f, normal: vec3f, viewDir: vec3f, lightDir: vec3f, gloss: f32, tbn: mat3x3f) -> f32 {
    let alpha = max((1.0 - gloss) * (1.0 - gloss), 0.001);
    let alpha2 = alpha * alpha;
    let noH = clamp(dot(normal, halfDir), 0.0, 1.0);
    let noV = max(dot(normal, viewDir), 0.0);
    let noL = max(dot(normal, -lightDir), 0.0);
    let distributionDenominator = (1.0 - noH * noH) + noH * noH * alpha2;
    let distribution = alpha2 / (distributionDenominator * distributionDenominator);
    let visibilityDenominator = noL * sqrt(noV * noV * (1.0 - alpha2) + alpha2)
        + noV * sqrt(noL * noL * (1.0 - alpha2) + alpha2);
    return distribution * 0.5 / max(visibilityDenominator, 0.00001);
}
`;

export function useSharedPunctualLighting(pc: typeof PC, device: PC.GraphicsDevice): void {
  const glsl = pc.ShaderChunks.get(device, pc.SHADERLANGUAGE_GLSL);
  glsl.set('falloffInvSquaredPS', glslFalloff);
  glsl.set('lightDiffuseLambertPS', glslLambert);
  glsl.set('lightSpecularGGXPS', glslSpecular);
  const wgsl = pc.ShaderChunks.get(device, pc.SHADERLANGUAGE_WGSL);
  wgsl.set('falloffInvSquaredPS', wgslFalloff);
  wgsl.set('lightDiffuseLambertPS', wgslLambert);
  wgsl.set('lightSpecularGGXPS', wgslSpecular);
}

/** Use the same unit grazing reflectance as the other S6 opaque adapters. */
export function useSchlickFresnel(pc: typeof PC, device: PC.GraphicsDevice): void {
  for (const [language, vector] of [[pc.SHADERLANGUAGE_GLSL, 'vec3'], [pc.SHADERLANGUAGE_WGSL, 'vec3f']] as const) {
    const chunks = pc.ShaderChunks.get(device, language);
    const stock: string | undefined = chunks.get('fresnelSchlickPS');
    const grazing = `max(${vector}(glossSq * specIntensity), specularity)`;
    if (!stock?.includes(grazing)) throw new Error('PlayCanvas Fresnel chunk has an unexpected grazing term');
    chunks.set('fresnelSchlickPS', stock.replace(grazing, `${vector}(1.0)`));
  }
}

/** Add the hemisphere to the stock ambient path, including any diffuse IBL. */
export function useSharedHemisphere(pc: typeof PC, device: PC.GraphicsDevice, spec: HemisphereLight): void {
  const [x, y, z] = spec.direction;
  const norm = Math.hypot(x, y, z);
  const direction = [x / norm, y / norm, z / norm];
  const irradiance = spec.intensity / Math.PI;
  const ground = spec.ground.map(channel => channel * irradiance);
  const sky = spec.sky.map(channel => channel * irradiance);
  for (const [language, vector, signature] of [
    [pc.SHADERLANGUAGE_GLSL, 'vec3', 'void addAmbient(vec3 worldNormal)'],
    [pc.SHADERLANGUAGE_WGSL, 'vec3f', 'fn addAmbient(worldNormal: vec3f)'],
  ] as const) {
    const chunks = pc.ShaderChunks.get(device, language);
    const stock: string | undefined = chunks.get('ambientPS');
    if (!stock?.includes(signature)) throw new Error('PlayCanvas ambient chunk has an unexpected signature');
    const vec = (values: number[]): string => `${vector}(${values.map(value => value.toFixed(8)).join(', ')})`;
    chunks.set('ambientPS', `${stock.replace(signature, signature.replace('addAmbient', 'addStockAmbient'))}
${signature} {
    addStockAmbient(worldNormal);
    dDiffuseLight += mix(${vec(ground)}, ${vec(sky)}, clamp(dot(worldNormal, ${vec(direction)}) * 0.5 + 0.5, 0.0, 1.0));
}
`);
  }
}

/** Undo PlayCanvas's intensity curve below one, where it applies gamma to the scalar. */
export function playCanvasIntensity(candela: number, stock: boolean): number {
  // Keep the stock 16x packing scale so the cluster's pre-intensity
  // attenuation cutoff still accepts long-range lights.
  const intensity = candela / (stock ? 16 * Math.PI : 16);
  return intensity >= 1 ? intensity : Math.pow(intensity, 1 / 2.2);
}
