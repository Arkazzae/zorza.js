import { BENCH_HEMISPHERE, BENCH_IBL } from '../shared/lighting.ts';
import { readGlb, type SceneSpec } from './fit.ts';
import { glbFromGltf } from './glb-from-gltf.ts';

export type LightingCase = 'hemisphere' | 'diffuse' | 'specular' | 'mixed' | 'rotated';

/** Reuses the Khronos sphere grid and its roughness ramp. Keep geometry and material colours fixed across the cases. */
export function isolateLightingMaterials(bytes: Uint8Array, mode: LightingCase): Uint8Array {
  if (mode === 'mixed') return bytes;
  const { json, bin } = readGlb(bytes);
  if (!bin || json.buffers?.length !== 1 || !json.materials?.length || json.images?.length) {
    throw new Error('lighting fixture needs a GLB with one buffer, materials and no images');
  }
  const conductor = mode === 'specular' || mode === 'rotated';
  for (const material of json.materials) {
    if (material.extensions?.KHR_materials_unlit) continue;
    material.pbrMetallicRoughness ??= {};
    material.pbrMetallicRoughness.metallicFactor = conductor ? 1 : 0;
    if (!conductor) {
      material.extensions ??= {};
      material.extensions.KHR_materials_specular = { specularFactor: 0 };
    }
  }
  if (!conductor) json.extensionsUsed = [...new Set([...(json.extensionsUsed ?? []), 'KHR_materials_specular'])];
  json.buffers[0].uri = 'spheres.bin';
  return glbFromGltf(JSON.stringify(json), () => bin);
}

export function withBenchmarkLighting(scene: SceneSpec, mode: LightingCase): SceneSpec {
  const ibl = mode === 'hemisphere' ? undefined : { ...BENCH_IBL, rotation: mode === 'rotated' ? Math.PI / 2 : 0 };
  const ambient = mode === 'hemisphere' || mode === 'mixed' ? BENCH_HEMISPHERE : undefined;
  return { ...scene, lights: mode === 'mixed' ? scene.lights : [], ...(ibl && { ibl }), ...(ambient && { ambient }) };
}
