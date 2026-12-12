// Values the renderer (src/render) and the standalone diffuse GI producer (src/gi) must agree on. src/gi may import
// only src/core, so each lives here once and src/render/brdf.ts re-exports the BRDF's.

/**
 * Reflectance at normal incidence of the glTF dielectric (ior 1.5). KHR_materials_specular scales it by its
 * colour (materials.ts writes DIELECTRIC_F0 × specularColorFactor); KHR_materials_ior, not read yet, would
 * replace it there by ((ior − 1) / (ior + 1))².
 */
export const DIELECTRIC_F0 = 0.04;

/** Probes in one irradiance grid, for both the producer's solve and the scene receiver's storage. */
export const IRRADIANCE_GRID_MAX_PROBES = 4096;
