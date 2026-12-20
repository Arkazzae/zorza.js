// KHR_materials_variants import. Validate source indices once, then bind alternatives for every placement.
// The default material still controls the baked UV and tangent streams. Selection is outside the importer.
import type { TocVariantMapping } from '../asset/pack-format.ts';
import { chargeBytes, chargeSteps, GlbError, type Glb } from './glb.ts';
import type { Mat4 } from './math.ts';

const EXT = 'KHR_materials_variants';

interface SourceMappings {
  mappings: { material: number; variants: number[] }[];
  references: number;
}

interface MaterialVariants {
  names: string[];
  byPrimitive: Map<object, SourceMappings>;
}

/** Validate all references at the boundary, including those on meshes outside the selected scene. */
export function readMaterialVariants(glb: Glb): MaterialVariants | undefined {
  const { json, file } = glb;
  const root = json.extensions?.[EXT];
  let result: MaterialVariants | undefined;
  if (root !== undefined || json.extensionsUsed?.includes(EXT)) {
    if (!Array.isArray(root?.variants) || !root.variants.length) {
      throw new GlbError(`${file}: ${EXT} needs a nonempty variants array`);
    }
    const names: string[] = [];
    for (const [i, entry] of root.variants.entries()) {
      if (typeof entry?.name !== 'string') throw new GlbError(`${file}: ${EXT}.variants[${i}].name must be a string`);
      names.push(entry.name);
    }
    result = { names, byPrimitive: new Map() };
  }
  for (const [mesh, def] of (json.meshes ?? []).entries()) {
    if (!Array.isArray(def?.primitives)) continue;
    for (const [index, prim] of def.primitives.entries()) {
      const ext = prim?.extensions?.[EXT];
      if (ext === undefined) continue;
      const path = `meshes[${mesh}].primitives[${index}].extensions.${EXT}`;
      if (!result) throw new GlbError(`${file}: ${path} has no variant definitions at the root`);
      if (!Array.isArray(ext?.mappings) || !ext.mappings.length) {
        throw new GlbError(`${file}: ${path} needs a nonempty mappings array`);
      }
      const materialCount = json.materials?.length ?? 0;
      if (prim.material !== undefined && (!Number.isInteger(prim.material) || prim.material < 0 || prim.material >= materialCount)) {
        throw new GlbError(`${file}: ${path} has an invalid default material`);
      }
      const seen = new Set<number>();
      for (const [i, mapping] of ext.mappings.entries()) {
        const at = `${path}.mappings[${i}]`;
        if (!Number.isInteger(mapping?.material) || mapping.material < 0 || mapping.material >= materialCount) {
          throw new GlbError(`${file}: ${at}.material must index materials`);
        }
        if (!Array.isArray(mapping.variants) || !mapping.variants.length) {
          throw new GlbError(`${file}: ${at}.variants must be a nonempty array`);
        }
        for (const [j, variant] of mapping.variants.entries()) {
          if (!Number.isInteger(variant) || variant < 0 || variant >= result.names.length) {
            throw new GlbError(`${file}: ${at}.variants[${j}] must index the root variants`);
          }
          if (seen.has(variant)) throw new GlbError(`${file}: ${at} repeats variant ${variant} on this primitive`);
          seen.add(variant);
        }
      }
      result.byPrimitive.set(prim, { mappings: ext.mappings, references: seen.size });
    }
  }
  return result;
}

/** Resolve through the ordinary material cache. The scale of this placement can change a glass material. */
export function bindVariants(
  glb: Glb, source: SourceMappings, world: Mat4 | null, materialOf: (index: number, world: Mat4 | null) => { index: number },
): TocVariantMapping[] {
  const { mappings, references } = source;
  // Each placement repeats its mappings and indices in the TOC, even when their materials are shared.
  chargeSteps(glb, mappings.length + references, EXT);
  chargeBytes(glb, 128 * mappings.length + 16 * references, EXT);
  return mappings.map(m => ({ material: materialOf(m.material, world).index, variants: m.variants.slice() }));
}
