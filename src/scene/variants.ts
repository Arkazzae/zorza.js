// Material variants of imported models (zorzajs/variants; glTF KHR_materials_variants): list, select and reset the
// finish of one object. The mappings are read from the pack (src/pack/material-variants.ts wrote them).
//
// Pipelines and textures are made only when a scene is built, so the alternative materials have to be in its content.
// withVariants puts them there: it wraps the loaded model so that reading its content also reads every material a
// variant maps to. Selecting is then the per-submesh material swap of Scene.setMaterial, and compiles nothing. What a
// swap cannot express (UVs written into the vertices for another material) is refused by withVariants, by name.
//
// An entry of its own: nothing here is in the download of a game that does not use variants.

import { fail } from '../core/assert.ts';
import type { AuthoredModel } from '../asset/authored-visibility.ts';
import type { LoadedModel } from '../asset/loaded-model.ts';
import type { Pack, PackContent, PackContentOptions } from '../asset/pack-reader.ts';
import type { PackToc, TocModel } from '../asset/pack-toc.ts';
import { hasNormalMap, slotRefs } from '../asset/texture-transform.ts';
import type { ModelInstance } from '../engine-models.ts';
import { Instance } from './instance.ts';
import { indexByName } from './instance-transform.ts';

/** What a variant is chosen for: an object of scene.add(model), or a hierarchy passed through linkVariants. */
export type VariantTarget = ModelInstance | AuthoredModel;

/** Per submesh of a pack mesh: the pack material of the default and of each variant. Null where no variant maps it. */
type Rows = readonly (Int32Array | null)[];

interface VariantData {
  readonly model: number;
  /** By pack mesh index. Row entry 0 is the default, entry v + 1 the material of variant v. */
  readonly meshes: ReadonlyMap<number, Rows>;
  /** Every material a variant maps to. */
  readonly materials: readonly number[];
  /** Pack material to its index among the materials the scene read; filled when the content is read. */
  local: ReadonlyMap<number, number>;
  /** For zorzajs/snapshot: chooses `name` on a model object, false when the model has none of that name. */
  select(object: Instance, name: string): boolean;
  /** For zorzajs/snapshot: the scene materials that only variants of this object use. */
  only(object: Instance): readonly number[];
}

export type VariantPack = Pack & { readonly _variants?: VariantData };

/** What a content read from withVariants carries, for hierarchies: an AuthoredModel holds no pack. */
export type VariantContent = PackContent & {
  readonly _variants?: {
    readonly pack: VariantPack;
    /** For zorzajs/snapshot: links a restored hierarchy, and chooses `name` on one of its parts. */
    link(hierarchy: AuthoredModel, model: string): void;
    select(part: Instance, model: string, name: string): boolean;
  };
};

interface Choice {
  readonly name: string;
  /** How a prefab copy takes the same choice (src/scene/prefabs.ts). */
  copy(to: VariantTarget): void;
}

interface Chosen {
  /** The choice of a model object, or of a part of a linked hierarchy (zorzajs/snapshot and prefabs read it). */
  _variant?: Choice;
  /** The scene materials only variants of this hierarchy part use (zorzajs/snapshot). */
  _variantOnly?: readonly number[];
  /** Set by engine-models.ts on a model object. */
  readonly _packed?: readonly [LoadedModel, readonly number[]];
  readonly _modelParts?: readonly Instance[];
}

interface Link {
  readonly content: PackContent;
  readonly model: string;
}

const links = new WeakMap<AuthoredModel, Link>();

/** The pack material rows of each mapped mesh, with what a material swap cannot draw refused. */
function readRows(toc: PackToc, entry: TocModel, what: string): Pick<VariantData, 'meshes' | 'materials'> {
  const variants = entry.materialVariants!, count = variants.names.length + 1;
  for (const [i, name] of variants.names.entries()) {
    if (variants.names.indexOf(name) !== i) fail(`${what} has two variants named '${name}'; variants are chosen by name, so give them different ones`);
  }
  const bound = new Map(variants.bindings.map((b) => [`${b.mesh}/${b.part}`, b.mappings]));
  const meshes = new Map<number, (Int32Array | null)[]>(), materials = new Set<number>();
  for (const mesh of new Set(variants.bindings.map((b) => b.mesh))) {
    const toc_ = toc.meshes[mesh], rows: (Int32Array | null)[] = toc_.submeshes.map(() => null);
    const seen: (string | undefined)[] = [];
    for (const [p, part] of toc_.parts.entries()) {
      const def = toc_.submeshes[part.submesh].material, row = new Int32Array(count).fill(def);
      for (const mapping of bound.get(`${mesh}/${p}`) ?? []) {
        for (const v of mapping.variants) row[v + 1] = mapping.material;
      }
      const key = row.join();
      if ((seen[part.submesh] ??= key) !== key) {
        fail(`${what}: the pack draws parts of mesh '${toc_.name}' together that its variants give different materials; repack the model with zorzajs 0.9.0 or later`);
      }
      if (row.some((m) => m !== def)) rows[part.submesh] = row;
    }
    for (const row of rows) if (row !== null) for (let v = 1; v < count; v++) {
      if (row[v] === row[0]) continue;
      checkSwap(toc, row[0], row[v], variants.prepared === true, `${what}: variant '${variants.names[v - 1]}' gives mesh '${toc_.name}'`);
      materials.add(row[v]);
    }
    meshes.set(mesh, rows);
  }
  return { meshes, materials: [...materials] };
}

/** A swap keeps the vertices, which were written for the default material. */
function checkSwap(toc: PackToc, from: number, to: number, prepared: boolean, where: string): void {
  const a = toc.materials[from], b = toc.materials[to], what = `${where} material '${b.name}' in place of '${a.name}'`;
  if (b.secondaryUv && !a.secondaryUv) {
    fail(`${what}, which samples a second UV set that the mesh was not packed with; give both materials the same UV sets`);
  }
  const textured = Object.values(slotRefs(b)).some((ref) => ref !== null);
  if (textured && JSON.stringify(a.uvBake) !== JSON.stringify(b.uvBake)) {
    fail(`${what}, whose texture transform or UV set is written into the vertices and differs from the default's; give both materials the same transform and UV set`);
  }
  if (!prepared && hasNormalMap(b) && !hasNormalMap(a)) {
    fail(`${what}, which has a normal map the pack did not prepare the mesh for; repack the model with zorzajs 0.9.0 or later`);
  }
}

/**
 * The pack with the variant materials in its content. They are listed as extra submeshes of the model's last mesh
 * while the reader collects materials and textures, then taken off again.
 */
function variantPack(pack: Pack, name: string, data: VariantData): Pack {
  const carrier = pack.toc.models[data.model].meshes.at(-1)!;
  const wrapped: Pack = Object.create(pack, {
    _variants: { value: data },
    mesh: {
      async value(ref: number | string) {
        const desc = await pack.mesh(ref);
        if (ref !== carrier) return desc;
        return { ...desc, submeshes: [...desc.submeshes, ...data.materials.map((material) => ({ ...desc.submeshes[0], material }))] };
      },
    },
    content: {
      async value(names?: readonly string[], options?: PackContentOptions) {
        if (names !== undefined && (names.length !== 1 || names[0] !== name)) {
          fail(`withVariants: this pack reads model '${name}' only; read other models from the pack loadModel gave`);
        }
        const content = await pack.content.call(wrapped, [name], options);
        const toc = pack.toc.models[data.model], entry = content.models.get(name)!;
        data.local = new Map(toc.materials.map((m, k) => [m, entry.materials[k]]));
        const at = entry.meshes[toc.meshes.indexOf(carrier)], mesh = content.meshes[at];
        content.meshes[at] = { ...mesh, submeshes: mesh.submeshes.slice(0, -data.materials.length) };
        // Enumerable, so a copy of the content made by spreading it keeps it.
        Object.defineProperty(content, '_variants', { configurable: true, enumerable: true, value: contentHook(wrapped, content) });
        return content;
      },
    },
  });
  return wrapped;
}

function contentHook(pack: VariantPack, content: PackContent): VariantContent['_variants'] {
  return {
    pack,
    link: (hierarchy, model) => void linkVariants(hierarchy, content, model),
    select(part, model, name) {
      const data = pack._variants;
      if (!data) return false;
      const entry = pack.toc.models[data.model];
      const column = entry.materialVariants!.names.indexOf(name) + 1;
      if (entry.name !== model || column === 0) return false;
      const rows = data.meshes.get(packMesh(part, data, pack, content, model));
      if (rows) {
        swap(part, rows, column, data);
        (part as Chosen)._variant = { name, copy: () => {} };
      }
      return true;
    },
  };
}

const markedPacks = new WeakSet<Pack>();

/**
 * For a model that needs no variant materials and so keeps its pack: the contents read from it say which pack they came
 * from, as those of a wrapped one do, so a hierarchy built from one answers like any other object.
 */
function markPack(pack: VariantPack): void {
  if (markedPacks.has(pack)) return;
  markedPacks.add(pack);
  const read = pack.content;
  pack.content = async function (this: Pack, names?: readonly string[], options?: PackContentOptions) {
    const content = await read.call(this, names, options);
    Object.defineProperty(content, '_variants', { configurable: true, enumerable: true, value: contentHook(pack, content) });
    return content;
  };
}

/** A hierarchy's parts are plain instances: the scene's mesh names say which pack mesh each draws. */
function packMesh(part: Instance, data: VariantData, pack: Pack, content: PackContent, model: string): number {
  const index = part._root.dyn!.mesh[part._slot()];
  for (const [name, i] of part._root.core.arena.names!) {
    if (i !== index) continue;
    const at = content.models.get(model)!.meshes.findIndex((local) => content.meshes[local].name === name);
    if (at >= 0) return pack.toc.models[data.model].meshes[at];
  }
  return -1;
}

/** The scene material `row[column]` on submesh `s`: the scene's materials lie as the reader returned them. */
function materialAt(part: Instance, rows: Int32Array, s: number, column: number, data: VariantData): number {
  const root = part._root, { geometry, firstGeometry } = root.core.arena;
  const first = firstGeometry[root.dyn!.mesh[part._slot()]];
  return geometry.material[first + s] + data.local.get(rows[column])! - data.local.get(rows[0])!;
}

function swap(part: Instance, rows: Rows, column: number, data: VariantData): void {
  rows.forEach((row, s) => {
    // A model object refuses setMaterial on itself; the prototype's is the instance's own.
    if (row !== null) Instance.prototype.setMaterial.call(part, materialAt(part, row, s, column, data), s);
  });
}

function onlyOf(part: Instance, rows: Rows, data: VariantData): number[] {
  return rows.flatMap((row, s) => row === null ? [] : Array.from(row.keys())
    .filter((column) => row[column] !== row[0]).map((column) => materialAt(part, row, s, column, data)));
}

/**
 * The model, loading every material its variants use. Call it before createScene and give the scene what it returns:
 * `createScene({ models: { chair: withVariants(await loadModel(url)) } })`, or read `.pack.content()` of it for
 * addAuthoredModel. It costs the variant materials' parameters and bind groups, their textures (decoded and uploaded
 * whether or not a variant is ever chosen) and their pipelines. A model without variants is returned as it is.
 * @throws {EngineError} When a variant cannot be drawn on the packed meshes (a second UV set or a texture transform
 * unlike the default material's), when two variants share a name, and for a pack whose meshes must be packed again.
 */
export function withVariants(model: LoadedModel): LoadedModel {
  const pack = model.pack as VariantPack;
  if (pack._variants !== undefined) return model;
  const index = pack.modelIndex(model.name), entry = pack.toc.models[index];
  const read = entry.materialVariants && readRows(pack.toc, entry, `withVariants: model '${model.name}'`);
  if (!read?.materials.length) {
    markPack(pack);
    return model;
  }
  const data: VariantData = {
    model: index, ...read, local: new Map(),
    select(object, name) {
      if (!entry.materialVariants!.names.includes(name)) return false;
      selectVariant(object as ModelInstance, name);
      return true;
    },
    only: (object) => partsOf(object as ModelInstance & Chosen, data, wrapped).flatMap(([part, rows]) => onlyOf(part, rows, data)),
  };
  const wrapped = variantPack(pack, model.name, data);
  return { ...model, pack: wrapped };
}

/**
 * Lets the other functions here take a hierarchy of addAuthoredModel. `content` is what the scene was built from and
 * `model` the name given to addAuthoredModel. Returns the hierarchy. restoreScene and addSubtree link what they place.
 */
export function linkVariants(hierarchy: AuthoredModel, content: PackContent, model: string): AuthoredModel {
  if (!content.models.has(model)) fail(`linkVariants: model '${model}' is missing from this content`);
  links.set(hierarchy, { content, model });
  const pack = (content as VariantContent)._variants?.pack;
  const data = pack?._variants;
  // A snapshot marks the materials only variants use, so a scene without them can still be restored.
  if (data && pack!.toc.models[data.model].name === model) {
    for (const [part, rows] of partsOf(hierarchy as AuthoredModel & Chosen, data, pack!)) (part as Chosen)._variantOnly = onlyOf(part, rows, data);
  }
  return hierarchy;
}

function modelOf(target: VariantTarget & Chosen, what: string): { pack: VariantPack; index: number; name: string } {
  const packed = target._packed, link = links.get(target as AuthoredModel);
  if (packed) {
    const [model] = packed;
    (target as Instance)._slot();
    return { pack: model.pack as VariantPack, index: model.pack.modelIndex(model.name), name: model.name };
  }
  if (!link) fail(`${what}: expected an object of scene.add(model), or an addAuthoredModel hierarchy passed through linkVariants`);
  const pack = (link.content as VariantContent)._variants?.pack;
  const index = pack?.toc.models.findIndex((m) => m.name === link.model) ?? -1;
  if (!pack || index < 0) fail(`${what}: the content of model '${link.model}' was not read from withVariants(model)`);
  return { pack, index, name: link.model };
}

/**
 * The names of the model's variants, in the file's order. Empty for a model without them. A model loaded without
 * withVariants lists them too, and selectVariant says what is missing.
 */
export function variantNames(target: VariantTarget): readonly string[] {
  const { pack, index } = modelOf(target as VariantTarget & Chosen, 'variantNames');
  return [...(pack.toc.models[index].materialVariants?.names ?? [])];
}

/** The variant chosen for this object, or null for the materials the file authored as default. */
export function activeVariant(target: VariantTarget): string | null {
  const link = links.get(target as AuthoredModel);
  if (!link) return (target as Chosen)._variant?.name ?? null;
  // A hierarchy's choice is kept by its parts, which restoreScene writes one by one.
  for (const node of link.content.models.get(link.model)!.authored!.nodes) {
    for (const part of (target as AuthoredModel).instances(node.source)) {
      const choice = (part as Chosen)._variant;
      if (choice) return choice.name;
    }
  }
  return null;
}

/** Each part with the rows of its mesh. */
function partsOf(target: VariantTarget & Chosen, data: VariantData, pack: Pack): [Instance, Rows][] {
  const out: [Instance, Rows][] = [];
  const add = (part: Instance, mesh: number): void => {
    const rows = data.meshes.get(mesh);
    if (rows) out.push([part, rows]);
  };
  if (target._packed) {
    const meshes = target._packed[1];
    target._modelParts!.forEach((part, i) => add(part, meshes[i]));
    return out;
  }
  const hierarchy = target as AuthoredModel, { content, model } = links.get(hierarchy)!;
  for (const node of content.models.get(model)!.authored!.nodes) {
    for (const part of hierarchy.instances(node.source)) add(part, packMesh(part, data, pack, content, model));
  }
  return out;
}

/**
 * Draws this object with the materials of variant `name`, or with the authored defaults for null. Submeshes the variant
 * does not map return to their default; other objects of the model, the material objects and the mesh are untouched.
 * Nothing is compiled or loaded. Instances of an addAuthoredModel hierarchy that set materials of their own on a
 * submesh the variants map are overwritten.
 * @throws {EngineError} For an unknown name (with the close ones), a model without variants or loaded without
 * withVariants, and a removed object.
 */
export function selectVariant(target: VariantTarget, name: string | null): void {
  const chosen = target as VariantTarget & Chosen;
  const { pack, index, name: modelName } = modelOf(chosen, 'selectVariant');
  const names = pack.toc.models[index].materialVariants?.names;
  if (name !== null && !names) fail(`selectVariant: model '${modelName}' has no material variants`);
  const column = name === null ? 0 : indexByName(names!, name, 'material variant') + 1;
  const data = pack._variants;
  if (!data) {
    // Without the option only the defaults are drawn, and they already are.
    if (name === null || !names) return;
    fail(`selectVariant: model '${modelName}' was loaded without its variant materials; give createScene withVariants(model)`);
  }
  const choice = name === null ? undefined : { name, copy: (to: VariantTarget) => selectVariant(to, name) };
  for (const [part, rows] of partsOf(chosen, data, pack)) {
    swap(part, rows, column, data);
    if (!chosen._packed) (part as Chosen)._variant = choice;
  }
  if (chosen._packed) chosen._variant = choice;
}
