// SceneOptions.materialPairs as a list: which materials a scene has programs for, on which kinds of mesh. A program
// belongs to (material, kind of mesh), so every mesh of a kind draws with what one of them asked for. Both renderers
// load this only for a list; 'all', the default, never reads it.

import { fail } from '../core/assert.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import type { PairCheck } from './dynamic-draws.ts';
import { FEATURE_COLORS, FEATURE_MIRROR, FEATURE_MORPH, FEATURE_SECONDARY_UV, FEATURE_STRETCH, geometryFeatures, type MaterialSet } from './materials.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC, type MeshArena } from './meshes.ts';

/** A mesh and a material, each by index or name. */
export type MaterialPair = readonly [mesh: number | string, material: number | string];

/** By material: kinds of mesh (forward-variants.ts meshKinds). */
export type Kinds = Map<number, Set<number>>;

/** The kinds of mesh `m` draws as, as forwardVariantsFor numbers them: its geometry's half of the word, the layout in bit 0. */
function meshKinds(m: MeshDesc, twin: boolean): number[] {
  const plain = geometryFeatures(m) | (m.layout === 'skinned' ? LAYOUT_SKINNED : LAYOUT_STATIC);
  return twin ? [plain, plain | FEATURE_STRETCH, plain | FEATURE_STRETCH | FEATURE_MIRROR] : [plain];
}

type Names = readonly (string | undefined)[];
interface PairMesh { readonly name?: string; readonly layout: string; readonly submeshes: readonly { readonly material?: number }[] }
interface PairContent {
  readonly meshes: readonly MeshDesc[];
  readonly materials?: readonly { readonly name?: string }[];
  readonly statics: readonly { readonly mesh: number; readonly materials?: readonly number[] }[];
}

/** The index `ref` names among `names`; fails on one out of range, unknown, or shared by two. */
export function pairIndex(names: Names, ref: number | string, what: string, where: string): number {
  if (typeof ref === 'number') {
    if (!(Number.isInteger(ref) && ref >= 0 && ref < names.length)) fail(`${where}: ${what} ${ref} does not exist (there are ${names.length})`);
    return ref;
  }
  const first = names.indexOf(ref);
  if (first < 0) fail(`${where}: no ${what} is named '${ref}'`);
  const second = names.indexOf(ref, first + 1);
  if (second >= 0) fail(`${where}: the name '${ref}' is that of ${what} ${first} and of ${what} ${second}; give the index`);
  return first;
}

function ask(into: Kinds, material: number, mesh: MeshDesc | PairMesh, twin: boolean): void {
  let kinds = into.get(material);
  if (kinds === undefined) into.set(material, kinds = new Set());
  for (const k of meshKinds(mesh as MeshDesc, twin)) kinds.add(k);
}

/** A mesh's own materials, and those of a placement's overrides. */
function askOwn(into: Kinds, mesh: MeshDesc, twin: boolean): void {
  for (const s of mesh.submeshes) ask(into, s.material ?? 0, mesh, twin);
}

/** "skinned, with vertex colours": the kind of a geometry row, in words. */
function kindWords(kind: number): string {
  const words = [(kind & 1) === LAYOUT_SKINNED ? 'skinned' : 'static', `${kind & FEATURE_COLORS ? 'with' : 'without'} vertex colours`];
  if (kind & FEATURE_MORPH) words.push('with morph targets');
  if (kind & FEATURE_SECONDARY_UV) words.push('with a second UV set');
  if (kind & FEATURE_STRETCH) words.push('stretched');
  return words.join(', ');
}

export class Pairs implements PairCheck {
  /** The kinds of mesh each material has programs for: the build's and every published edit's. */
  readonly used: Kinds = new Map();
  /** Both by content index, as given: a default name is not one an edit resolves. */
  readonly meshNames: (string | undefined)[];
  readonly materialNames: (string | undefined)[];
  /** An edited scene's indices: where its content's meshes and materials lie. A released one is at -1. */
  ids: { readonly meshArena: readonly number[]; readonly materialSlot: readonly number[] } | null = null;

  /** The pairs a build uses (every mesh's own materials and every static's overrides) and those `given` names. */
  constructor(given: readonly MaterialPair[], content: PairContent, twins: ArrayLike<number>) {
    const where = 'createScene: materialPairs';
    if (!Array.isArray(given)) fail(`${where} is 'all' or a list of [mesh, material] pairs`);
    const materials = content.materials ?? [{}];
    this.meshNames = content.meshes.map((m) => m.name);
    this.materialNames = materials.map((m) => m.name);
    content.meshes.forEach((m, i) => askOwn(this.used, m, !!twins[i]));
    for (const s of content.statics) {
      s.materials?.forEach((material) => ask(this.used, material, content.meshes[s.mesh], !!twins[s.mesh]));
    }
    for (const [i, pair] of given.entries()) {
      if (!Array.isArray(pair) || pair.length !== 2) fail(`${where}[${i}] is not a [mesh, material] pair`);
      const mesh = pairIndex(this.meshNames, pair[0], 'mesh', `${where}[${i}]`);
      ask(this.used, pairIndex(this.materialNames, pair[1], 'material', `${where}[${i}]`), content.meshes[mesh], !!twins[mesh]);
    }
  }

  check(op: string, arena: MeshArena<unknown>, set: MaterialSet<unknown, unknown>, mesh: number, geometry: number, material: number): void {
    const kind = arena.geometry.features[geometry] | arena.geometry.layout[geometry];
    if (this.used.get(material)?.has(kind)) return;
    // By content index, as SceneEdit.materialPairs takes them: a slot taken again holds another index.
    const { ids } = this;
    const at = ids === null ? mesh : ids.meshArena.indexOf(mesh), own = ids === null ? material : ids.materialSlot.indexOf(material);
    const unique = (names: Names, i: number): string | number => {
      const name = names[i];
      return name !== undefined && names.indexOf(name) === i && names.indexOf(name, i + 1) < 0 ? name : i;
    };
    const entry = [unique(this.meshNames, at), unique(this.materialNames, own)].map((v) => (typeof v === 'string' ? `'${v}'` : String(v)));
    fail(`${op}: material '${set.names[material]}' (${own}) on mesh '${this.meshNames[at]}' (${at}), ${kindWords(kind)}: `
      + `the scene has no program for it; add [${entry.join(', ')}] to materialPairs`);
  }

  /**
   * What an edit asks programs for: the own materials of the meshes it adds, the overrides of the statics it places and
   * the pairs it names. `meshAt` and `twin` are of a mesh index as the edit leaves it; `slot` of a material index.
   */
  ofEdit(plan: EditPlan, meshAt: (mesh: number) => MeshDesc, twin: (mesh: number) => boolean, slot: (material: number) => number): Kinds {
    const used: Kinds = new Map();
    for (const m of plan.addMeshes.descs) askOwn(used, { ...m, submeshes: m.submeshes.map((s) => ({ ...s, material: slot(s.material ?? 0) })) }, false);
    for (const s of plan.addStatics.descs) s.materials?.forEach((material) => ask(used, slot(material), meshAt(s.mesh), twin(s.mesh)));
    for (const [mesh, material] of plan.materialPairs ?? []) ask(used, slot(material), meshAt(mesh), twin(mesh));
    return used;
  }

  /** At an edit's publish point: its programs count, and a slot that took or lost a material starts anew. */
  commit(edit: Kinds, slots: Iterable<number>, plan: EditPlan): void {
    for (const slot of slots) this.used.delete(slot);
    for (const [material, kinds] of edit) {
      const had = this.used.get(material);
      if (had === undefined) this.used.set(material, kinds);
      else for (const k of kinds) had.add(k);
    }
    for (const i of plan.release.meshes) delete this.meshNames[i];
    for (const i of plan.release.materials) delete this.materialNames[i];
    plan.addMaterials.descs.forEach((m, k) => { this.materialNames[plan.addMaterials.first + k] = m.name; });
    plan.addMeshes.descs.forEach((m, k) => { this.meshNames[plan.addMeshes.first + k] = m.name; });
  }
}
