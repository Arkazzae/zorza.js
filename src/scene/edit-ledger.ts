// Scene edit ledger (RFC 22): the content of an editable scene by index, what each object refers to and who owns it.
// The edit queue (edits.ts) stages an edit against a copy of the ledger and replays it against the published one when
// the edit reaches the head of the queue. Each operation checks everything before it changes anything and throws an
// EngineError naming the object. CPU only; edits are rare, so plain arrays and maps serve.
//
// References: a mesh's submeshes hold their materials, a material holds its textures, a static holds its mesh and the
// materials it overrides with. A dynamic instance holds its mesh and its items' materials; those references live in the
// renderer and come in as counts (LiveCounts) when an edit is planned and again just before it publishes.
//
// Ownership: the scene's initial content (the default material 0 included), and whatever an edit adds without a
// group, belongs to the scene (SCENE_OWNER on its owner list). Only an explicit release frees it, and that is refused
// while anything refers to it. An asset added for a group belongs to that group; a group that claims an asset becomes
// one more owner, and the scene stays one where it was. Releasing a group removes the group's statics, takes the group
// off each owner list, and frees every asset that list leaves empty unless something still refers to it: another
// group's static, a mesh or material that stays, or a dynamic instance. Such an asset is retained and belongs to the
// scene from then on.
//
// Indices are never reused (edit-plan.ts): a released index, or one reserved by an edit that never published, is null
// here for good.

import { attributeElementBytes } from '../core/attribute-format.ts';
import { fail } from '../core/assert.ts';
import { FEATURE_COLORS, FEATURE_SECONDARY_UV, geometryFeatures } from '../scene-contract/geometry-features.ts';
import type { MaterialDesc, MeshDesc, SceneContent, TextureDesc } from '../scene-contract/content-types.ts';
import { meshAttributes } from '../scene-contract/edit-plan.ts';
import type { EditIndices, EditMeshDesc, EditStaticDesc, EditTextureDesc, EditTextureWrite } from '../scene-contract/edit-plan.ts';
import { BASE_SLOTS, EXTRA_SLOTS, FAMILY_COLOR, FAMILY_DATA, FAMILY_NORMAL } from './material-slots.ts';

const FAMILY_NAMES = ['an sRGB colour texture (color, emissive or specular)', 'a normal texture', 'a linear data texture (orm, transmission or thickness)'];

/** A typed texture (TextureDesc.texels): no 2D slot takes it. */
const FAMILY_TYPED = -1;
const FAMILY_OF: Readonly<Record<string, number>> = {
  color: FAMILY_COLOR, emissive: FAMILY_COLOR, specular: FAMILY_COLOR,
  normal: FAMILY_NORMAL,
  orm: FAMILY_DATA, transmission: FAMILY_DATA, thickness: FAMILY_DATA,
};

const GROUP_MAX = 0x7fffffff;

/** The scene on an owner list: what it owns only an explicit release frees. Groups are non-negative. */
export const SCENE_OWNER = -1;
const SCENE: readonly number[] = [SCENE_OWNER];

const PLURAL: Readonly<Record<string, string>> = { mesh: 'meshes', texture: 'textures', material: 'materials', static: 'statics' };

export interface MeshEntry {
  readonly desc: MeshDesc;
  /** The material of each submesh. */
  readonly materials: readonly number[];
  /** FEATURE_* bits. */
  readonly features: number;
  /** The mesh's vertex attributes as (name, size) pairs, 'name:size,…' ('' for none): a replacement keeps them. */
  readonly attributes: string;
  /** EditMeshDesc.mutable: its vertices can be updated in place. */
  readonly mutable: boolean;
  /** The groups that own it, and SCENE_OWNER where the scene does. */
  readonly owners: readonly number[];
}

export interface TextureEntry {
  readonly desc: TextureDesc;
  readonly family: number;
  /** EditTextureDesc.editable. */
  readonly editable: boolean;
  /** The image's size, or −1 for one decoded from bytes (LedgerContext.textureSize knows it once published). */
  readonly width: number;
  readonly height: number;
  /** The groups that own it, and SCENE_OWNER where the scene does. */
  readonly owners: readonly number[];
}

export interface MaterialEntry {
  readonly desc: MaterialDesc;
  /** Every texture slot that holds one (a texture twice when two slots hold it). */
  readonly textures: readonly number[];
  /** The groups that own it, and SCENE_OWNER where the scene does. */
  readonly owners: readonly number[];
}

export interface StaticEntry {
  readonly desc: EditStaticDesc;
  readonly group: number;
}

export interface EditLedger {
  /** By content index; null where released or never published. */
  readonly meshes: (MeshEntry | null)[];
  readonly textures: (TextureEntry | null)[];
  readonly materials: (MaterialEntry | null)[];
  /** Live statics by content index (sparse: statics come and go by the thousand under streaming). */
  readonly statics: Map<number, StaticEntry>;
  /** Static indices ever used in this ledger. */
  staticCount: number;
  /** The live statics of each group that has any. */
  readonly groups: Map<number, Set<number>>;
  /** References held by content: statics per mesh; submeshes and static overrides per material; material slots per texture. */
  readonly meshRefs: number[];
  readonly materialRefs: number[];
  readonly textureRefs: number[];
}

/** The game's references, which the ledger cannot see: dynamic instances per mesh, their items per material. */
export interface LiveCounts {
  readonly meshes: ArrayLike<number>;
  readonly materials: ArrayLike<number>;
}

/**
 * Checks of a description's own contents (vertex bytes, index ranges, factors), which the renderer owns: run once when
 * an object is staged. The ledger checks references, ranges and ownership itself.
 */
export interface EditDescChecks {
  /** The added materials as the scene will draw them: what the edit stages and prepares. */
  drawn?(materials: readonly MaterialDesc[]): readonly MaterialDesc[];
  /** At commit: takes, in place, the second UV set from the added meshes that nothing needs it on. */
  settle?(
    meshes: Map<number, MeshDesc>, materials: Map<number, MaterialDesc>, statics: readonly EditStaticDesc[],
    materialAt: (i: number) => MaterialDesc | undefined,
  ): void;
  mesh?(desc: MeshDesc, index: number, materialCount: number): void;
  texture?(desc: TextureDesc, index: number): void;
  /** The description with what the scene adds to it (SceneOptions.hookShared), before anything reads it. */
  share?(desc: MaterialDesc): MaterialDesc;
  /** `textureAt`: the live texture at an index, for what a slot's texture has to be. */
  material?(desc: MaterialDesc, index: number, textureCount: number, textureAt: (t: number) => TextureDesc | undefined): void;
  static?(desc: EditStaticDesc, index: number, meshCount: number, materialCount: number): void;
}

export type EditKind = 'mesh' | 'texture' | 'material' | 'static';

export interface LedgerContext {
  /** Present while staging; left out when an edit is replayed, as its descriptions were checked then. */
  readonly checks?: EditDescChecks;
  /** Why an index is dead, when its edit knows better than "released" (an edit that failed or was aborted). */
  readonly whyDead?: (kind: EditKind, index: number) => string | undefined;
  /**
   * The size of texture `index` decoded from bytes, as the renderer decoded it: null unless `desc` is the published
   * image (one an edit replaces or adds is decoded when that edit is prepared).
   */
  readonly textureSize?: (index: number, desc: TextureDesc) => { readonly width: number; readonly height: number } | null;
}

/** A rectangle of texels; the source layout as the 2D API's writeTextureRegion takes it. */
export interface TextureRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TextureSourceLayout {
  /** Byte offset into the source array (default 0). */
  readonly offset?: number;
  /** Bytes from one source row to the next (default width × 4). */
  readonly bytesPerRow?: number;
}

/** What releasing a group did. */
export interface GroupRelease {
  readonly removedStatics: readonly number[];
  readonly released: EditIndices;
  readonly retained: EditIndices;
}

// ---------------------------------------------------------------------------
// Building and copying

/** The ledger of a scene built from `content` (already validated by the scene build). */
export function ledgerFromContent(content: SceneContent): EditLedger {
  const l: EditLedger = {
    meshes: [], textures: [], materials: [], statics: new Map(), staticCount: 0, groups: new Map(),
    meshRefs: [], materialRefs: [], textureRefs: [],
  };
  for (const t of content.textures ?? []) placeTexture(l, l.textures.length, t, SCENE);
  for (const m of content.materials ?? [{}]) placeMaterial(l, l.materials.length, m, SCENE);
  for (const m of content.meshes) placeMesh(l, l.meshes.length, m, SCENE);
  for (const s of content.statics ?? []) placeStatic(l, l.staticCount, s, groupOf(s));
  return l;
}

/** A copy that can change without changing `l` (entries are immutable, so they are shared). */
export function cloneLedger(l: EditLedger): EditLedger {
  const groups = new Map<number, Set<number>>();
  for (const [g, set] of l.groups) groups.set(g, new Set(set));
  return {
    meshes: l.meshes.slice(), textures: l.textures.slice(), materials: l.materials.slice(),
    statics: new Map(l.statics), staticCount: l.staticCount, groups,
    meshRefs: l.meshRefs.slice(), materialRefs: l.materialRefs.slice(), textureRefs: l.textureRefs.slice(),
  };
}

/** The references the ledger's content holds, counted from scratch: what the incremental counts must equal. */
export function countReferences(l: EditLedger): { meshRefs: number[]; materialRefs: number[]; textureRefs: number[] } {
  const meshRefs = l.meshes.map(() => 0), materialRefs = l.materials.map(() => 0), textureRefs = l.textures.map(() => 0);
  for (const m of l.meshes) if (m) for (const k of m.materials) materialRefs[k]++;
  for (const m of l.materials) if (m) for (const t of m.textures) textureRefs[t]++;
  for (const s of l.statics.values()) {
    meshRefs[s.desc.mesh]++;
    for (const k of overridesOf(s.desc)) materialRefs[k]++;
  }
  return { meshRefs, materialRefs, textureRefs };
}

// ---------------------------------------------------------------------------
// Operations. Each checks first and changes `l` only once nothing can fail.

export function addMeshes(l: EditLedger, first: number, descs: readonly MeshDesc[], owners: readonly number[], ctx: LedgerContext): void {
  checkFree('mesh', l.meshes, first, descs.length);
  for (const [k, d] of descs.entries()) {
    const i = first + k, where = `mesh ${i} (${describeName(d)})`;
    if (d === null || typeof d !== 'object') fail(`${where}: not a mesh description`);
    if (!Array.isArray(d.submeshes) || d.submeshes.length === 0) fail(`${where}: no submeshes`);
    for (const [s, sm] of d.submeshes.entries()) liveMaterial(l, sm?.material, `${where} submesh ${s}`, ctx);
    checkNoStretch(d, where);
    ctx.checks?.mesh?.(d, i, l.materials.length);
  }
  for (const [k, d] of descs.entries()) placeMesh(l, first + k, d, owners);
}

/** The stretch twins of a mesh are made at createScene only, so one an edit brought could not be scaled per axis. */
function checkNoStretch(desc: MeshDesc, where: string): void {
  if (desc.stretch === true) fail(`${where} has stretch: true, which an edit does not add yet; give the scene the mesh at createScene, or leave stretch off`);
}

export function replaceMesh(l: EditLedger, index: number, desc: MeshDesc, ctx: LedgerContext): void {
  const old = liveMesh(l, index, 'replaceMesh', ctx), where = `replaceMesh: mesh ${index} (${describeName(old.desc)})`;
  checkKeeps(old, desc, where);
  if (old.desc.stretch !== true) checkNoStretch(desc, where);
  ctx.checks?.mesh?.(desc, index, l.materials.length);
  l.meshes[index] = { ...old, desc, mutable: (desc as EditMeshDesc).mutable === true };
}

/**
 * New vertices for a mutable mesh: the mesh built again with its own ranges (buildMesh's `ranges` and `mutable`), so
 * that its triangles, vertex count, box and uv0 range are the mesh's. Refused while a merged static places the mesh,
 * as merging bakes its vertices into the static geometry.
 */
export function updateMesh(l: EditLedger, index: number, desc: MeshDesc, ctx: LedgerContext): void {
  const old = liveMesh(l, index, 'updateMesh', ctx), where = `updateMesh: mesh ${index} (${describeName(old.desc)})`;
  if (!old.mutable) fail(`${where} was not built with mutable vertices (buildMesh's mutable: true); replace it with replaceMesh instead`);
  checkKeeps(old, desc, where);
  if ((desc as EditMeshDesc).mutable !== true) fail(`${where}: the update is not built with mutable: true`);
  const o = old.desc;
  if (desc.vertexCount !== o.vertexCount || desc.vertices.byteLength !== o.vertices.byteLength) {
    fail(`${where}: the update has ${desc.vertexCount} vertices, the mesh ${o.vertexCount}; an update keeps the vertices (replaceMesh takes another count)`);
  }
  if (desc.indexFormat !== o.indexFormat || !sameBytes(desc.indices, o.indices)) {
    fail(`${where}: the update's triangles differ from the mesh's; an update keeps the triangles (replaceMesh changes them)`);
  }
  for (const [s, sm] of desc.submeshes.entries()) {
    const was = o.submeshes[s];
    if (sm.firstIndex !== was.firstIndex || sm.indexCount !== was.indexCount) {
      fail(`${where}: submesh ${s} covers indices ${sm.firstIndex} + ${sm.indexCount}, the mesh's ${was.firstIndex} + ${was.indexCount}; an update keeps the submeshes (replaceMesh changes them)`);
    }
  }
  for (const [key, n] of [['aabbMin', 3], ['aabbMax', 3], ['uvMin', 2], ['uvMax', 2]] as const) {
    const a = desc[key], b = o[key];
    for (let k = 0; k < n; k++) {
      if (a?.[k] !== b[k]) {
        fail(`${where}: the update's ${key} is [${Array.from(a ?? []).join(', ')}], the mesh's [${Array.from(b).join(', ')}]; build it with the mesh as its ranges (buildMesh's ranges)`);
      }
    }
  }
  if ((desc.secondaryUv?.byteLength ?? 0) !== (o.secondaryUv?.byteLength ?? 0)) fail(`${where}: the update's secondary UV stream has another size than the mesh's`);
  for (const a of meshAttributes(desc)) {
    const bytes = attributeElementBytes(a.size, a.format);
    if (a.data.byteLength !== desc.vertexCount * bytes) fail(`${where}: the update's attribute '${a.name}' holds ${a.data.byteLength} bytes, not ${bytes} for each of its ${desc.vertexCount} vertices`);
  }
  // A mutable mesh with vertex attributes, or one with morph targets, is never merged.
  const merged = old.attributes !== '' ? '' : describeStaticsOf(l, s => s.desc.mesh === index && s.desc.merge !== false);
  if (merged !== '') fail(`${where} is merged into static geometry (${merged}); place it with merge: false to update its vertices`);
  // A mesh on a shared grid is culled by the box of its vertices, which an update keeps as it keeps the other boxes.
  const step = o.positionStep;
  let kept = desc;
  if (step) {
    const lo = desc.boundsMin, hi = desc.boundsMax;
    if (!lo || !hi || !o.boundsMin || !o.boundsMax || [0, 1, 2].some((k) => lo[k] < o.boundsMin![k] || hi[k] > o.boundsMax![k])) {
      fail(`${where}: the vertices leave the box the mesh is culled by (boundsMin to boundsMax); give the mesh wider bounds when you add it, or use replaceMesh`);
    }
    kept = { ...desc, positionStep: step, boundsMin: o.boundsMin, boundsMax: o.boundsMax };
  }
  ctx.checks?.mesh?.(kept, index, l.materials.length);
  l.meshes[index] = { ...old, desc: kept };
}

/** What a replacement or an update keeps: name, layout, submeshes and their materials, geometry features; no morph. */
function checkKeeps(old: MeshEntry, desc: MeshDesc, where: string): void {
  if (desc === null || typeof desc !== 'object') fail(`${where}: not a mesh description`);
  if (old.desc.morph || desc.morph) fail(`${where}: a mesh with morph targets cannot be replaced yet; add a new mesh instead`);
  if (desc.name !== old.desc.name) fail(`${where}: the replacement is named '${desc.name}'; a replacement keeps the mesh's name`);
  if (desc.layout !== old.desc.layout) fail(`${where}: the replacement has layout ${desc.layout}, the mesh ${old.desc.layout}; a replacement keeps the layout`);
  if (!Array.isArray(desc.submeshes) || desc.submeshes.length !== old.materials.length) {
    fail(`${where}: the replacement has ${Array.isArray(desc.submeshes) ? desc.submeshes.length : 'no'} submeshes, the mesh ${old.materials.length}; a replacement keeps the submesh count`);
  }
  for (const [s, sm] of desc.submeshes.entries()) {
    if (sm?.material !== old.materials[s]) fail(`${where}: submesh ${s} has material ${sm?.material}, the mesh ${old.materials[s]}; a replacement keeps the materials`);
  }
  const features = geometryFeatures(desc);
  if (features !== old.features) {
    fail(`${where}: the replacement ${describeFeatures(features)}, the mesh ${describeFeatures(old.features)}; a replacement keeps vertex colours and the secondary UV set as they are`);
  }
  const attributes = attributeSignature(desc);
  if (attributes !== old.attributes) {
    fail(`${where}: the replacement has vertex attributes [${attributes}], the mesh [${old.attributes}]; a replacement keeps the mesh's attributes, their names and sizes`);
  }
}

/** A mesh description's vertex attributes as 'name:size,…'. */
function attributeSignature(desc: MeshDesc): string {
  return meshAttributes(desc).map((a) => `${a.name}:${a.size}${a.format === undefined || a.format === 'float32' ? '' : `:${a.format}`}`).join(',');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function addTextures(l: EditLedger, first: number, descs: readonly TextureDesc[], owners: readonly number[], ctx: LedgerContext): void {
  checkFree('texture', l.textures, first, descs.length);
  for (const [k, d] of descs.entries()) {
    const i = first + k;
    if (d === null || typeof d !== 'object') fail(`texture ${i}: not a texture description`);
    familyOf(d, `texture ${i} (${describeName(d)})`);
    ctx.checks?.texture?.(d, i);
  }
  for (const [k, d] of descs.entries()) placeTexture(l, first + k, d, owners);
}

export function replaceTexture(l: EditLedger, index: number, desc: TextureDesc, ctx: LedgerContext): void {
  const old = liveTexture(l, index, 'replaceTexture', ctx), where = `replaceTexture: texture ${index} (${describeName(old.desc)})`;
  if (desc === null || typeof desc !== 'object') fail(`${where}: not a texture description`);
  familyOf(desc, where);
  if (desc.usage !== old.desc.usage) fail(`${where}: the replacement's usage is ${desc.usage}, the texture's ${old.desc.usage}; a replacement keeps the usage`);
  ctx.checks?.texture?.(desc, index);
  l.textures[index] = { ...old, ...textureFacts(desc), desc };
}

/**
 * Checks a staged write of a rectangle to texture `index` and captures its texels, tightly packed, so the caller can
 * reuse its array at once.
 */
export function captureTextureWrite(
  l: EditLedger, index: number, region: TextureRegion, data: Uint8Array | Uint8ClampedArray, layout: TextureSourceLayout | undefined, ctx: LedgerContext,
): EditTextureWrite {
  if (region === null || typeof region !== 'object') fail('writeTextureRegion: expected a region { x, y, width, height }');
  const { x, y, width, height } = region;
  const where = checkWriteTarget(l, index, x, y, width, height, ctx);
  const row = width * 4, stride = layout?.bytesPerRow ?? row, offset = layout?.offset ?? 0;
  if (!(data instanceof Uint8Array || data instanceof Uint8ClampedArray)) fail(`${where}: the texels must be a Uint8Array or Uint8ClampedArray`);
  if (!Number.isSafeInteger(offset) || offset < 0) fail(`${where}: offset ${String(offset)} is not a non-negative integer`);
  if (!Number.isInteger(stride) || stride < row || stride > 0xffffffff) {
    fail(`${where}: bytesPerRow ${String(stride)} is not an integer from ${row} (the rectangle's ${width} texels × 4 bytes) to 2^32 − 1`);
  }
  const need = offset + stride * (height - 1) + row;
  if (need > data.byteLength) fail(`${where}: the source layout reads ${need} bytes (offset ${offset}, ${height} rows ${stride} bytes apart) from ${data.byteLength}`);
  const out = new Uint8Array(row * height);
  for (let r = 0; r < height; r++) out.set(data.subarray(offset + r * stride, offset + r * stride + row), r * row);
  return { texture: index, x, y, width, height, data: out };
}

/** Checks that a rectangle can be written to texture `index` as the ledger has it now; returns the message prefix. */
export function checkWriteTarget(l: EditLedger, index: number, x: number, y: number, width: number, height: number, ctx: LedgerContext): string {
  const t = liveTexture(l, index, 'writeTextureRegion', ctx), where = `writeTextureRegion: texture ${index} (${describeName(t.desc)})`;
  if (!t.editable) fail(`${where} is not editable; create it with editable: true to write to it`);
  if (t.family === FAMILY_NORMAL) fail(`${where} is a normal texture, stored in two channels; only RGBA8 textures take written rectangles`);
  let w = t.width, h = t.height;
  if (w < 0) {
    const size = ctx.textureSize?.(index, t.desc) ?? null;
    if (size === null) fail(`${where} is decoded from bytes and its size is not known yet; write to it once its edit has published`);
    w = size.width; h = size.height;
  }
  for (const [key, v] of [['x', x], ['y', y], ['width', width], ['height', height]] as const) {
    if (typeof v !== 'number' || !Number.isInteger(v)) fail(`${where}: ${key} ${String(v)} is not an integer`);
  }
  if (x < 0 || y < 0 || width < 1 || height < 1 || x + width > w || y + height > h) {
    fail(`${where}: the rectangle ${width} × ${height} at (${x}, ${y}) does not lie inside the ${w} × ${h} image`);
  }
  return where;
}

export function addMaterials(l: EditLedger, first: number, descs: readonly MaterialDesc[], owners: readonly number[], ctx: LedgerContext): void {
  checkFree('material', l.materials, first, descs.length);
  for (const [k, d] of descs.entries()) {
    const i = first + k, where = `material ${i} (${describeName(d)})`;
    if (d === null || typeof d !== 'object') fail(`material ${i}: not a material description`);
    for (const [slot, family] of BASE_SLOTS) {
      const t = d[slot];
      if (t === undefined || t === null) continue;
      const e = liveTexture(l, t, `${where} ${slot}`, ctx);
      if (e.family !== family) fail(`${where}: ${slot} is texture ${t} (${describeName(e.desc)}, usage ${e.desc.usage}); the slot takes ${FAMILY_NAMES[family]}`);
    }
    for (const [slot, t] of extraSlots(d)) if (t !== undefined && t !== null) {
      // A typed texture (usage 'data') goes only into a hook's typed slot, whose shape ctx.checks.material compares.
      if (liveTexture(l, t, `${where} ${slot}`, ctx).family === FAMILY_TYPED && !slot.startsWith('hookTextures.')) {
        fail(`${where}: ${slot} is texture ${t}, a typed texture; the slot takes a 2D one`);
      }
    }
    ctx.checks?.material?.(d, i, l.textures.length, (t) => l.textures[t]?.desc);
  }
  for (const [k, d] of descs.entries()) placeMaterial(l, first + k, d, owners);
}

export function addStatics(l: EditLedger, first: number, descs: readonly EditStaticDesc[], ctx: LedgerContext): void {
  for (let i = first; i < first + descs.length; i++) if (l.statics.has(i)) fail(`internal: static ${i} is added twice`);
  for (const [k, d] of descs.entries()) {
    const i = first + k, where = `static ${i}`;
    if (d === null || typeof d !== 'object') fail(`${where}: not a static description`);
    liveMesh(l, d.mesh, `${where} mesh`, ctx);
    if (d.materials !== undefined) {
      if (!Array.isArray(d.materials)) fail(`${where}: materials must be an array of material indices`);
      for (const [s, m] of d.materials.entries()) if (m !== undefined && m !== null) liveMaterial(l, m, `${where} materials[${s}]`, ctx);
    }
    if (d.group !== undefined) checkGroup(d.group, `${where} group`);
    if (d.merge !== undefined && typeof d.merge !== 'boolean') fail(`${where}: merge must be a boolean`);
    ctx.checks?.static?.(d, i, l.meshes.length, l.materials.length);
  }
  for (const [k, d] of descs.entries()) placeStatic(l, first + k, d, groupOf(d));
}

/** Removes the group's statics; returns their indices, ascending (none for a group without statics). */
export function removeStatics(l: EditLedger, group: number): number[] {
  checkGroup(group, 'removeStatics');
  const set = l.groups.get(group);
  if (set === undefined) return [];
  const removed = [...set].sort((a, b) => a - b);
  for (const i of removed) dropStatic(l, i);
  return removed;
}

/** Makes `group` an owner of the assets named (a no-op where it is one already). */
export function claim(l: EditLedger, group: number, refs: Partial<EditIndices>, ctx: LedgerContext): void {
  checkGroup(group, 'claim');
  const meshes = refs.meshes ?? [], textures = refs.textures ?? [], materials = refs.materials ?? [];
  for (const i of meshes) liveMesh(l, i, 'claim', ctx);
  for (const i of textures) liveTexture(l, i, 'claim', ctx);
  for (const i of materials) liveMaterial(l, i, 'claim', ctx);
  for (const i of meshes) l.meshes[i] = withOwner(l.meshes[i]!, group);
  for (const i of textures) l.textures[i] = withOwner(l.textures[i]!, group);
  for (const i of materials) l.materials[i] = withOwner(l.materials[i]!, group);
}

/**
 * Releases the assets named, whoever owns them. Refused while anything outside the release refers to one: a static, a
 * mesh or material that stays, or (when `live` is given) a dynamic instance.
 */
export function release(l: EditLedger, refs: Partial<EditIndices>, live: LiveCounts | null, ctx: LedgerContext): EditIndices {
  const meshes = unique(refs.meshes ?? [], 'mesh'), textures = unique(refs.textures ?? [], 'texture'), materials = unique(refs.materials ?? [], 'material');
  for (const i of meshes) liveMesh(l, i, 'release', ctx);
  for (const i of textures) liveTexture(l, i, 'release', ctx);
  for (const i of materials) liveMaterial(l, i, 'release', ctx);
  // The references that remain once the named objects are gone.
  const materialRefs = new Map<number, number>(), textureRefs = new Map<number, number>();
  for (const i of materials) materialRefs.set(i, l.materialRefs[i]);
  for (const i of textures) textureRefs.set(i, l.textureRefs[i]);
  for (const i of meshes) for (const k of l.meshes[i]!.materials) if (materialRefs.has(k)) materialRefs.set(k, materialRefs.get(k)! - 1);
  for (const i of materials) for (const t of l.materials[i]!.textures) if (textureRefs.has(t)) textureRefs.set(t, textureRefs.get(t)! - 1);
  for (const i of meshes) {
    const where = `release: mesh ${i} (${describeName(l.meshes[i]!.desc)})`;
    if (l.meshRefs[i] > 0) fail(`${where} is placed by ${plural(l.meshRefs[i], 'static')} (${describeStaticsOf(l, s => s.desc.mesh === i)}); remove them first`);
    const n = live === null ? 0 : live.meshes[i] ?? 0;
    if (n > 0) fail(`${where} is drawn by ${plural(n, 'dynamic instance')}; despawn them first`);
  }
  for (const i of materials) {
    const where = `release: material ${i} (${describeName(l.materials[i]!.desc)})`;
    if (materialRefs.get(i)! > 0) fail(`${where} is used by ${describeMaterialUsers(l, i, meshes)}; release or remove them first`);
    const n = live === null ? 0 : live.materials[i] ?? 0;
    if (n > 0) fail(`${where} is drawn by ${plural(n, 'dynamic instance item')}; despawn them or change their material first`);
  }
  for (const i of textures) {
    if (textureRefs.get(i)! > 0) {
      const users = l.materials.flatMap((m, k) => m !== null && !materials.includes(k) && m.textures.includes(i) ? [k] : []);
      fail(`release: texture ${i} (${describeName(l.textures[i]!.desc)}) is used by material${users.length > 1 ? 's' : ''} ${users.join(', ')}; release them first`);
    }
  }
  for (const i of meshes) dropMesh(l, i);
  for (const i of materials) dropMaterial(l, i);
  for (const i of textures) dropTexture(l, i);
  return { meshes: sorted(meshes), textures: sorted(textures), materials: sorted(materials) };
}

/**
 * Releases a group: removes its statics, takes it off every owner list and frees each asset left without an owner and
 * without a reference. `live` (dynamic references) is null while staging, where only the content can be seen.
 */
export function releaseGroup(l: EditLedger, group: number, live: LiveCounts | null): GroupRelease {
  checkGroup(group, 'releaseGroup');
  const removedStatics = removeStatics(l, group);
  const meshes: number[] = [], textures: number[] = [], materials: number[] = [];
  const kept = { meshes: [] as number[], textures: [] as number[], materials: [] as number[] };
  // Meshes first: one that goes stops holding its materials, a material that goes stops holding its textures.
  for (const [i, m] of l.meshes.entries()) {
    if (m === null || !m.owners.includes(group)) continue;
    l.meshes[i] = withoutOwner(m, group);
    if (l.meshes[i]!.owners.length > 0) continue;
    if (l.meshRefs[i] > 0 || (live !== null && (live.meshes[i] ?? 0) > 0)) { kept.meshes.push(i); l.meshes[i] = sceneOwned(m); }
    else { dropMesh(l, i); meshes.push(i); }
  }
  for (const [i, m] of l.materials.entries()) {
    if (m === null || !m.owners.includes(group)) continue;
    l.materials[i] = withoutOwner(m, group);
    if (l.materials[i]!.owners.length > 0) continue;
    if (l.materialRefs[i] > 0 || (live !== null && (live.materials[i] ?? 0) > 0)) { kept.materials.push(i); l.materials[i] = sceneOwned(m); }
    else { dropMaterial(l, i); materials.push(i); }
  }
  for (const [i, t] of l.textures.entries()) {
    if (t === null || !t.owners.includes(group)) continue;
    l.textures[i] = withoutOwner(t, group);
    if (l.textures[i]!.owners.length > 0) continue;
    if (l.textureRefs[i] > 0) { kept.textures.push(i); l.textures[i] = sceneOwned(t); }
    else { dropTexture(l, i); textures.push(i); }
  }
  return { removedStatics, released: { meshes, textures, materials }, retained: kept };
}

// ---------------------------------------------------------------------------
// Lookups that name what is wrong

export function liveMesh(l: EditLedger, i: unknown, where: string, ctx: LedgerContext): MeshEntry {
  return live(l.meshes, 'mesh', i, where, ctx);
}

export function liveTexture(l: EditLedger, i: unknown, where: string, ctx: LedgerContext): TextureEntry {
  return live(l.textures, 'texture', i, where, ctx);
}

export function liveMaterial(l: EditLedger, i: unknown, where: string, ctx: LedgerContext): MaterialEntry {
  return live(l.materials, 'material', i, where, ctx);
}

function live<T>(list: readonly (T | null)[], kind: EditKind, i: unknown, where: string, ctx: LedgerContext): T {
  if (typeof i !== 'number' || !Number.isInteger(i) || i < 0) fail(`${where}: ${String(i)} is not a ${kind} index (a non-negative integer)`);
  const e = i < list.length ? list[i] : null, why = e === null ? ctx.whyDead?.(kind, i) : undefined;
  if (why !== undefined) fail(`${where}: ${kind} ${i} ${why}`);
  if (i >= list.length) fail(`${where}: ${kind} ${i} does not exist; the scene has ${list.length} ${kind} indices`);
  if (e === null) fail(`${where}: ${kind} ${i} was released`);
  return e;
}

export function checkGroup(group: unknown, where: string): void {
  if (typeof group !== 'number' || !Number.isInteger(group) || group < 0 || group > GROUP_MAX) {
    fail(`${where}: group ${String(group)} is not an integer in [0, ${GROUP_MAX}]`);
  }
}

// ---------------------------------------------------------------------------
// Internals

/** The materials a static's override list names (a nullish entry keeps the submesh's own). */
function overridesOf(s: EditStaticDesc): number[] {
  const out: number[] = [];
  for (const m of s.materials ?? []) if (m !== undefined && m !== null) out.push(m);
  return out;
}

function groupOf(s: EditStaticDesc): number {
  return s.group ?? 0;
}

function describeFeatures(f: number): string {
  const parts = [(f & FEATURE_COLORS) !== 0 ? 'has vertex colours' : 'has no vertex colours', (f & FEATURE_SECONDARY_UV) !== 0 ? 'a secondary UV set' : 'no secondary UV set'];
  return parts.join(' and ');
}

function familyOf(d: TextureDesc, where: string): number {
  const f = FAMILY_OF[d.usage as string];
  if (f === undefined) fail(`${where}: unknown usage ${String(d.usage)} (color, normal, orm, emissive, specular, transmission or thickness)`);
  return f;
}

function extraSlots(d: MaterialDesc): [string, number | undefined][] {
  const slots: [string, number | undefined][] = EXTRA_SLOTS.map(([record, field]) => [`${record}.${field}`, (d[record] as Record<string, number | undefined> | undefined)?.[field]]);
  // The textures a material's hook samples (MaterialDesc.hookTextures), by the names the hook gives them.
  for (const [name, t] of Object.entries(d.hookTextures ?? {})) slots.push([`hookTextures.${name}`, t]);
  return slots;
}

function texturesOf(d: MaterialDesc): number[] {
  const out: number[] = [];
  for (const [slot] of BASE_SLOTS) {
    const t = d[slot];
    if (t !== undefined && t !== null) out.push(t);
  }
  for (const [, t] of extraSlots(d)) if (t !== undefined && t !== null) out.push(t);
  return out;
}

/**
 * An added range takes indices its edit reserved: past the end, or (an edit retried after a later one published) holes
 * below it that only this edit could have reserved.
 */
function checkFree(kind: EditKind, list: readonly unknown[], first: number, count: number): void {
  for (let i = first; i < Math.min(first + count, list.length); i++) {
    if (list[i] !== null) fail(`internal: ${kind} ${i} is added while it is in use`);
  }
}

/** Puts `entry` at index i, the indices skipped on the way being holes. */
function place<T>(list: (T | null)[], refs: number[], i: number, entry: T): void {
  while (list.length <= i) { list.push(null); refs.push(0); }
  list[i] = entry;
  refs[i] = 0;
}

function placeMesh(l: EditLedger, i: number, d: MeshDesc, owners: readonly number[]): void {
  const materials = d.submeshes.map(s => s.material);
  for (const k of materials) l.materialRefs[k]++;
  place(l.meshes, l.meshRefs, i, { desc: d, materials, features: geometryFeatures(d), attributes: attributeSignature(d), mutable: (d as EditMeshDesc).mutable === true, owners });
}

function placeTexture(l: EditLedger, i: number, d: TextureDesc, owners: readonly number[]): void {
  place(l.textures, l.textureRefs, i, { desc: d, ...textureFacts(d), owners });
}

/** What the ledger keeps of a texture description: its format family, editability and image size. */
function textureFacts(d: TextureDesc): { family: number; editable: boolean; width: number; height: number } {
  const image = d.image as { readonly width?: unknown; readonly height?: unknown } | undefined;
  const sized = image !== undefined && image !== null && typeof image.width === 'number' && typeof image.height === 'number';
  return {
    family: d.usage === 'data' ? FAMILY_TYPED : FAMILY_OF[d.usage as string] ?? FAMILY_COLOR,
    editable: d.usage !== 'data' && (d as EditTextureDesc).editable === true,
    width: sized ? image.width as number : -1,
    height: sized ? image.height as number : -1,
  };
}

function placeMaterial(l: EditLedger, i: number, d: MaterialDesc, owners: readonly number[]): void {
  const textures = texturesOf(d);
  for (const t of textures) l.textureRefs[t]++;
  place(l.materials, l.materialRefs, i, { desc: d, textures, owners });
}

function placeStatic(l: EditLedger, i: number, d: EditStaticDesc, group: number): void {
  l.statics.set(i, { desc: d, group });
  l.staticCount = Math.max(l.staticCount, i + 1);
  let set = l.groups.get(group);
  if (set === undefined) { set = new Set(); l.groups.set(group, set); }
  set.add(i);
  l.meshRefs[d.mesh]++;
  for (const k of overridesOf(d)) l.materialRefs[k]++;
}

function dropStatic(l: EditLedger, i: number): void {
  const s = l.statics.get(i)!;
  l.statics.delete(i);
  const set = l.groups.get(s.group)!;
  set.delete(i);
  if (set.size === 0) l.groups.delete(s.group);
  l.meshRefs[s.desc.mesh]--;
  for (const k of overridesOf(s.desc)) l.materialRefs[k]--;
}

function dropMesh(l: EditLedger, i: number): void {
  for (const k of l.meshes[i]!.materials) l.materialRefs[k]--;
  l.meshes[i] = null;
}

function dropMaterial(l: EditLedger, i: number): void {
  for (const t of l.materials[i]!.textures) l.textureRefs[t]--;
  l.materials[i] = null;
}

function dropTexture(l: EditLedger, i: number): void {
  l.textures[i] = null;
}

function withOwner<T extends { readonly owners: readonly number[] }>(e: T, group: number): T {
  return e.owners.includes(group) ? e : { ...e, owners: [...e.owners, group] };
}

function withoutOwner<T extends { readonly owners: readonly number[] }>(e: T, group: number): T {
  return { ...e, owners: e.owners.filter(g => g !== group) };
}

function sceneOwned<T extends { readonly owners: readonly number[] }>(e: T): T {
  return { ...e, owners: SCENE };
}

function unique(list: readonly number[], kind: EditKind): readonly number[] {
  if (!Array.isArray(list)) fail(`release: ${PLURAL[kind]} must be an array of indices`);
  const seen = new Set<number>();
  for (const i of list) {
    if (seen.has(i)) fail(`release: ${kind} ${i} is named twice`);
    seen.add(i);
  }
  return list;
}

function sorted(list: readonly number[]): number[] {
  return [...list].sort((a, b) => a - b);
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function describeName(d: { readonly name?: string } | null | undefined): string {
  return d !== null && typeof d === 'object' && typeof d.name === 'string' ? `'${d.name}'` : 'unnamed';
}

function describeStaticsOf(l: EditLedger, pick: (s: StaticEntry) => boolean): string {
  const hits: string[] = [];
  for (const [i, s] of l.statics) {
    if (!pick(s)) continue;
    if (hits.length === 3) { hits.push('…'); break; }
    hits.push(`static ${i} in group ${s.group}`);
  }
  return hits.join(', ');
}

function describeMaterialUsers(l: EditLedger, material: number, releasing: readonly number[]): string {
  const meshes = l.meshes.flatMap((m, k) => m !== null && !releasing.includes(k) && m.materials.includes(material) ? [k] : []);
  const statics = describeStaticsOf(l, s => overridesOf(s.desc).includes(material));
  return [meshes.length > 0 ? `mesh${meshes.length > 1 ? 'es' : ''} ${meshes.join(', ')}` : '', statics].filter(s => s !== '').join(' and ');
}
