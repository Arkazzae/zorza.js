// Optional imported material mappings. Only run after the base TOC has checked meshes, parts and line sets.
import type { TocFields } from './pack-toc-check.ts';
import type { PackToc } from './pack-toc.ts';

export function checkMaterialVariants({ arr, fail, int, obj, str }: TocFields, toc: PackToc, modelIndex: number): void {
  const model = toc.models[modelIndex];
  const path = `models[${modelIndex}].materialVariants`;
  const data = obj(model.materialVariants, path);
  const names = arr(data.names, `${path}.names`);
  if (!names.length) fail(`${path}.names`, 'expected at least one variant');
  names.forEach((v, j) => str(v, `${path}.names[${j}]`));
  const materials = new Set(model.materials), meshes = new Set(model.meshes);
  function material(value: unknown, p: string): void {
    const index = int(value, p, 0, toc.materials.length - 1);
    if (!materials.has(index) || toc.materials[index].model !== modelIndex) fail(p, 'material does not belong to this model');
  }
  function mappings(value: unknown, p: string): void {
    const list = arr(value, p), seen = new Set<number>();
    if (!list.length) fail(p, 'expected at least one mapping');
    for (const [j, value] of list.entries()) {
      const q = `${p}[${j}]`, mapping = obj(value, q);
      material(mapping.material, `${q}.material`);
      const indices = arr(mapping.variants, `${q}.variants`);
      if (!indices.length) fail(`${q}.variants`, 'expected at least one variant');
      for (const [k, item] of indices.entries()) {
        const at = `${q}.variants[${k}]`, index = int(item, at, 0, names.length - 1);
        if (seen.has(index)) fail(at, 'variant already mapped on this primitive');
        seen.add(index);
      }
    }
  }

  const parts = new Set<string>();
  for (const [i, value] of arr(data.bindings, `${path}.bindings`).entries()) {
    const p = `${path}.bindings[${i}]`, binding = obj(value, p);
    const index = int(binding.mesh, `${p}.mesh`, 0, toc.meshes.length - 1), mesh = toc.meshes[index];
    if (!meshes.has(index) || mesh.model !== modelIndex) fail(`${p}.mesh`, 'mesh does not belong to this model');
    const part = int(binding.part, `${p}.part`, 0, mesh.parts.length - 1);
    const key = `${index}/${part}`;
    if (parts.has(key)) fail(p, 'part already has a binding');
    parts.add(key);
    material(mesh.submeshes[mesh.parts[part].submesh].material, p);
    mappings(binding.mappings, `${p}.mappings`);
  }
  if (data.lines !== undefined) {
    const lines = new Set<number>();
    for (const [i, value] of arr(data.lines, `${path}.lines`).entries()) {
      const p = `${path}.lines[${i}]`, binding = obj(value, p);
      const line = int(binding.line, `${p}.line`, 0, (model.lines?.length ?? 0) - 1);
      if (lines.has(line)) fail(p, 'line set already has a binding');
      lines.add(line);
      material(binding.material, `${p}.material`);
      mappings(binding.mappings, `${p}.mappings`);
    }
  }
}
