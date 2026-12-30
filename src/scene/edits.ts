// Scene edits (RFC 22): staging, the engine's serial edit queue and the publish point between frames.
//
// An edit is staged on a copy of the scene's ledger (edit-ledger.ts): each call checks everything synchronously and
// throws an EngineError without changing anything, and indices are reserved in staging order. One edit of a scene is
// open at a time, so an edit's reservations of each kind are consecutive. `commit` seals the edit and queues it; edits
// of every scene of the engine then run one at a time:
//
//   1. at the head of the queue the edit is replayed against the published ledger, with the game's live references,
//      which gives the plan (edit-plan.ts), the next ledger and the report;
//   2. the backend prepares the plan (the load phase: buffers, textures, pipelines; nothing that draws changes);
//   3. at the next publish point (publishEdits, called by the engine between frames) the live references are checked
//      once more, the backend publishes the prepared edit, the ledger flips to the next revision, listeners hear of it
//      and the commit resolves. A release that a dynamic instance took up meanwhile fails the edit instead.
//
// A frame's publish point is the usual one. While frames come (one within the last PUBLISH_WITHOUT_FRAME_MS), a
// prepared edit waits for the next, and arms a timer of that length in case none does. With no frame (a loading screen,
// a stopped loop, a hidden tab, an application that draws on demand) nothing is waited for: it publishes as soon as it
// is prepared. Both go through publishEdits, between two frames. The timer lives exactly while the head is prepared
// (abort, a failed publish and destroy clear it), and the next edit arms its own.
//
// A failed edit (its prepare rejected, its replay found a dependency gone, or a release was taken up) keeps its
// reservations: `commit` again retries it with the same indices, `abort` gives them up for good. `abort` also cancels
// a committed edit until it publishes (a request streaming no longer wants): its commit rejects, a prepared edit is
// discarded at once. A running prepare stops at its next checkpoint, and the queue moves on. Destroying the scene
// fails its queued edits the same way.

import { attributeElementBytes } from '../core/attribute-format.ts';
import { EngineError, fail } from '../core/assert.ts';
import { indexByName } from './instance-transform.ts';
import type { Instance } from './instance.ts';
import type { MaterialDesc, MeshDesc, NamedMesh, NamedStatic, TextureDesc } from '../scene-contract/content-types.ts';
import {
  addMaterials, addMeshes, addStatics, addTextures, captureTextureWrite, checkGroup, checkWriteTarget, claim, cloneLedger, release,
  releaseGroup, liveMaterial, liveMesh, removeStatics, replaceMesh, replaceTexture, SCENE_OWNER, updateMesh,
  type EditDescChecks, type EditKind, type EditLedger, type LedgerContext, type LiveCounts, type TextureRegion, type TextureSourceLayout,
} from './edit-ledger.ts';
import { meshAttributes } from '../scene-contract/edit-plan.ts';
import type { EditIndices, EditMeshDesc, EditMeshUpdate, EditPlan, EditReplace, EditStaticDesc, EditTextureDesc, EditTextureWrite } from '../scene-contract/edit-plan.ts';

/** How the renderer backend applies a plan to its scene (RenderBackend's prepareEdit, publishEdit, discardEdit). */
export interface EditApplier<P = unknown> {
  /** The load phase: makes what the plan needs without changing what draws. Rejects after freeing what it made. */
  prepare(plan: EditPlan): Promise<P>;
  /** Installs a prepared edit between frames. Synchronous; does not fail. */
  publish(prepared: P, plan: EditPlan): void;
  /** At the publish point: why the scene can no longer accept this prepared edit, or null. */
  conflict?(prepared: P, plan: EditPlan): EngineError | null;
  /** Frees a prepared edit that will not be published; safe after the scene was released. */
  discard(prepared: P): void;
  /** The bytes a prepared edit wrote to the GPU (EditReport.uploadBytes); 0 when left out. */
  uploadBytes?(prepared: P): number;
  /** The slices its prepare ran in and the longest (EditReport.slices, longestSliceMs); one slice of 0 ms when left out. */
  slices?(prepared: P): { readonly count: number; readonly longestMs: number };
}

/**
 * A scene's own work with each edit beside its backend's (picking's copies, mesh-picking.ts), made while the edit is
 * prepared. It returns the install that publishing runs, at once or from steps that pause between units of work, which
 * then run in slices of the edit's budget. Nothing may change before the install: an edit that will not publish drops it.
 */
export type EditFollower = (plan: EditPlan) => Generator<unknown, () => void, void> | (() => void);

/**
 * Adds the game's references to each mesh and material: dynamic instances the game spawned (not the engine's static
 * slots) per mesh, their items per material. Arrays are zeroed and sized to the scene's indices.
 */
export type CountLiveReferences = (meshes: Uint32Array, materials: Uint32Array) => void;

export interface EditReport {
  /** The revision the edit published. */
  readonly revision: number;
  /** Statics removed by removeStatics and releaseGroup. */
  readonly removedStatics: number;
  readonly released: EditIndices;
  /** Assets a released group owned that something still uses: they stay, and belong to the scene now. */
  readonly retained: EditIndices;
  /** Bytes the backend's prepare wrote to the GPU for this edit: buffers, texture levels, region texels. */
  readonly uploadBytes: number;
  /**
   * The slices of CommitOptions.budgetMs the prepare's CPU work ran in, one a frame while the engine draws (those of
   * picking copies follow each other in tasks), and the longest slice in ms: a unit of work (a step of a chunk's merge or recording, or of a picking copy) is never cut,
   * so one past the budget shows here.
   * Timing starts once the prepare has loaded what the edit adds (textures decoded and uploaded, pipelines compiled,
   * materials and added meshes written): that load awaits the GPU and is neither sliced nor counted.
   */
  readonly slices: number;
  readonly longestSliceMs: number;
}

export type EditState = 'open' | 'queued' | 'preparing' | 'ready' | 'published' | 'failed' | 'aborted';

export interface EditAddOptions {
  /** The group that owns what is added (default: the scene). */
  readonly group?: number;
}

export interface CommitOptions {
  /**
   * Milliseconds of CPU merge and encoding work the edit may take of each frame the engine draws (default 4). With no
   * frame for 100 ms the work runs at full speed (EditPlan.budgetMs). Picking copies are cut to the same length, but
   * their slices follow each other in tasks.
   */
  readonly budgetMs?: number;
}

/** A staged edit of one scene. */
type EditableMesh = NamedMesh & Pick<EditMeshDesc, 'mutable'>;
type MeshRef = number | string | Instance;
type StaticInput = Omit<EditStaticDesc, 'mesh' | 'materials'> & Omit<NamedStatic, 'mesh'> & { readonly mesh: MeshRef };

function meshIndexOf(ed: EditorState, l: EditLedger, ref: MeshRef): number {
  if (typeof ref === 'number') return ref;
  if (typeof ref === 'string') return indexByName(l.meshes.map(m => m?.desc.name), ref, 'mesh');
  if (ref?._root?.core !== ed.sceneCore || !ed.sceneCore) fail('edit: expected a live instance from this scene');
  const slot = ref._slot(), arena = ref._root.dyn!.mesh[slot];
  return ref._root.core.meshArena?.indexOf(arena) ?? arena;
}

function resolveMaterial(l: EditLedger, value: string | number): number {
  return typeof value === 'string' ? indexByName(l.materials.map(m => m?.desc.name), value, 'material') : value;
}

function meshDesc(l: EditLedger, input: NamedMesh): MeshDesc {
  if (input.material === undefined && !input.submeshes?.some(s => typeof s.material === 'string')) return input as MeshDesc;
  const { material, ...mesh } = input;
  return { ...mesh, submeshes: mesh.submeshes.map(s => ({ ...s, material: resolveMaterial(l, material ?? s.material) })) };
}

export interface SceneEdit {
  /** Numbers the scene's edits from 1, for messages. */
  readonly id: number;
  readonly state: EditState;
  /** Adds meshes; returns the index of the first. Their submeshes' materials must exist (add materials before meshes). */
  addMeshes(descs: readonly EditableMesh[], options?: EditAddOptions): number;
  /** Replaces a mesh's geometry, keeping its name, layout, submesh count and materials and its geometry features. */
  replaceMesh(index: MeshRef, desc: EditableMesh): void;
  /**
   * Updates a mutable mesh's vertices in place: `desc` is the mesh built again with its own ranges (buildMesh's
   * `ranges: mesh` and `mutable: true`), so that only the vertices whose bytes changed are uploaded.
   */
  updateMesh(index: MeshRef, desc: EditableMesh): void;
  addTextures(descs: readonly EditTextureDesc[], options?: EditAddOptions): number;
  /** Replaces a texture's image, keeping its usage. */
  replaceTexture(index: number, desc: EditTextureDesc): void;
  /**
   * Writes a rectangle of RGBA8 texels to an editable texture's base level, as the 2D API's writeTextureRegion does:
   * rows tightly packed by default, or `layout.offset` and `layout.bytesPerRow` in bytes. The texels are copied now, so
   * `data` can be reused at once. Overlapping writes take effect in the order they are staged.
   */
  writeTextureRegion(index: number, region: TextureRegion, data: Uint8Array | Uint8ClampedArray, layout?: TextureSourceLayout): void;
  addMaterials(descs: readonly MaterialDesc[], options?: EditAddOptions): number;
  /** Adds static placements, each in its desc's group (default 0); returns the index of the first. */
  addStatics(descs: readonly StaticInput[]): number;
  /**
   * Asks for the programs of [mesh, material] pairs, each by index or name, in a scene made with a list of
   * SceneOptions.materialPairs: for a combination this edit's meshes and statics do not show. Elsewhere it does nothing.
   */
  materialPairs(pairs: readonly (readonly [MeshRef, number | string])[]): void;
  /** Removes a group's statics; its assets stay. */
  removeStatics(group: number): void;
  /** Makes a group an owner of existing assets too, so they outlive another owner's release. */
  claim(group: number, refs: Partial<EditIndices>): void;
  /** Frees assets nothing refers to (refused while a static, mesh, material or dynamic instance does). */
  release(refs: Partial<EditIndices>): void;
  /** Removes a group's statics and frees the assets only it owned that nothing else uses. */
  releaseGroup(group: number): void;
  /**
   * Queues the edit (or retries a failed one); resolves once it is published between frames: at the next frame's
   * publish point, or without one when no frame came for PUBLISH_WITHOUT_FRAME_MS (at once if already so).
   */
  commit(options?: CommitOptions): Promise<EditReport>;
  /**
   * Gives up the edit unless it has published: an open or failed one, or a committed one, whose commit then rejects
   * (a prepared edit is discarded, a prepare still running when it settles). Its reserved indices stay unused; an edit
   * queued after it that refers to them fails at the head of the queue, naming this one.
   */
  abort(): void;
}

export interface SceneEditor {
  /** Opens an edit; one edit of a scene is open at a time. */
  edit(): SceneEdit;
  /** Published revisions so far (0: the scene as built). */
  readonly revision: number;
  /** The published content by index (read-only). */
  readonly published: EditLedger;
  /** Sets the scene's follower: its installs run at the publish point, before the listeners. */
  follow(follower: EditFollower): void;
  /** Called after each published edit, inside the publish point; returns the unsubscribe. */
  onPublished(listener: (plan: EditPlan) => void): () => void;
  /** Fails the scene's queued edits and discards a prepared one; called when the scene is destroyed. */
  destroy(): void;
}

/**
 * How long after a frame's publish point frames are taken to be coming, in ms, and how long a prepared edit then waits
 * for the next before it publishes without one. A game drawing every frame publishes each edit at its next frame.
 */
export const PUBLISH_WITHOUT_FRAME_MS = 50;
/** With no frame for this long, a prepare does not pace its slices by frames until one comes (edit-slice.ts). */
const NO_LOOP_MS = 1000;

/** What an edit asks the clock. A test that has to see a prepared edit replaces both (test/support/edit-timer.ts). */
export const frameClock = {
  /** Whether no frame came for `ms` before now. */
  quiet: (framed: number, ms: number): boolean => performance.now() - framed > ms,
  /** The budget of a slice, in ms, where a commit names none. */
  budgetMs: 4,
};

/** The engine's queue: one per engine, shared by its scenes. */
export interface EditQueue {
  /** Edits committed and waiting for the head, in commit order. */
  readonly jobs: EditRecord[];
  head: EditRecord | null;
  scheduled: boolean;
  /** The timer that publishes the head without a frame: set exactly while the head is prepared ('ready'). */
  timer: ReturnType<typeof setTimeout> | null;
  /** Called and dropped at the next publish point: a prepare paces its slices by the frames (EditPlan.nextFrame). */
  readonly waiting: (() => void)[];
  /** performance.now() at the last frame's publish point, which the engine writes every frame; -Infinity before one. */
  framed: number;
}

export function createEditQueue(): EditQueue {
  return { jobs: [], head: null, scheduled: false, timer: null, waiting: [], framed: -Infinity };
}

export interface SceneEditorOptions {
  readonly sceneCore?: object;
  readonly checks?: EditDescChecks;
  readonly countLive?: CountLiveReferences;
  /** The size of a published texture the renderer decoded from bytes (null: not known). */
  readonly textureSize?: (index: number) => { readonly width: number; readonly height: number } | null;
  /**
   * Where an error goes that a publication without a frame raised and no commit carries: a listener's, after its edit
   * published (an edit's own failure rejects its commit). Default: the console.
   */
  readonly onError?: (error: unknown) => void;
}

export function createSceneEditor(queue: EditQueue, initial: EditLedger, applier: EditApplier, options: SceneEditorOptions = {}): SceneEditor {
  const ed: EditorState = {
    sceneCore: options.sceneCore, queue, applier, checks: options.checks, countLive: options.countLive ?? null, textureSize: null,
    onError: options.onError ?? ((error) => { console.error('[zorza]', error); }),
    published: initial, revision: 0,
    next: { mesh: initial.meshes.length, texture: initial.textures.length, material: initial.materials.length, static: initial.staticCount },
    open: null, reserved: [], aborted: [], listeners: new Set(), follower: null, destroyed: false, ids: 0,
  };
  const decoded = options.textureSize;
  if (decoded !== undefined) ed.textureSize = (index, desc) => (ed.published.textures[index]?.desc === desc ? decoded(index) : null);
  return {
    edit: () => openEdit(ed),
    get revision() { return ed.revision; },
    get published() { return ed.published; },
    follow(follower) {
      ed.follower = follower;
    },
    onPublished(listener) {
      ed.listeners.add(listener);
      return () => { ed.listeners.delete(listener); };
    },
    destroy: () => destroyEditor(ed),
  };
}

/**
 * The publish point: publishes the edit at the head of the queue if it is prepared. Called between frames: by a frame,
 * or without one by publishAlone. An error from the game's countLive or the
 * backend fails the edit and is thrown once the queue has moved on; an error from a listener is thrown after every
 * listener has heard of the plan.
 */
export function publishEdits(q: EditQueue): void {
  const r = q.head;
  if (q.waiting.length > 0) for (const then of q.waiting.splice(0)) then();
  if (r === null || r.state !== 'ready') return;
  disarm(q);
  const ed = r.editor, plan = r.plan!, prepared = r.prepared;
  q.head = null;
  let taken: EngineError | null;
  try {
    taken = takenReleases(ed, r, plan) ?? ed.applier.conflict?.(prepared, plan) ?? null;
  } catch (e) {
    dropPrepared(q, r, prepared, e);
    throw e;
  }
  if (taken !== null) {
    dropPrepared(q, r, prepared, taken);
    return;
  }
  try {
    ed.applier.publish(prepared, plan);
  } catch (e) {
    // Not discarded: publish may have installed part of it. The backend's publish does not fail by contract.
    failEdit(r, e);
    schedule(q);
    throw e;
  }
  ed.published = r.next!;
  ed.revision = plan.revision;
  const sliced = ed.applier.slices?.(prepared), followed = r.followed;
  const resolve = r.resolve!, report: EditReport = {
    ...r.report!, uploadBytes: ed.applier.uploadBytes?.(prepared) ?? 0,
    slices: (sliced?.count ?? 1) + (followed?.slices ?? 0), longestSliceMs: Math.max(sliced?.longestMs ?? 0, followed?.longestMs ?? 0),
  };
  r.state = 'published';
  r.ops.length = 0;
  r.plan = null; r.next = null; r.prepared = undefined; r.resolve = null; r.reject = null; r.report = null; r.followed = null;
  unreserve(ed, r);
  let error: unknown = null, threw = false;
  try {
    followed?.install();
  } catch (e) {
    error = e; threw = true;
  }
  resolve(report);
  schedule(q);
  for (const listener of ed.listeners) {
    try {
      listener(plan);
    } catch (e) {
      if (!threw) { error = e; threw = true; }
    }
  }
  if (threw) throw error;
}

/** Fails a prepared edit that will not publish and moves the queue on; then frees what it prepared. */
function dropPrepared(q: EditQueue, r: EditRecord, prepared: unknown, error: unknown): void {
  failEdit(r, error);
  schedule(q);
  r.editor.applier.discard(prepared);
}

/**
 * Publishes `r`, the prepared head, without a frame. An edit that fails here rejects its commit, which carries the
 * error; a listener's error, after the edit published, goes to the editor's onError.
 */
function publishAlone(q: EditQueue, r: EditRecord): void {
  if (q.head !== r || r.state !== 'ready') return;
  try {
    publishEdits(q);
  } catch (e) {
    // publishEdits moved the state on before it threw: published (a listener's error) or failed.
    if ((r.state as EditState) === 'published') r.editor.onError(e);
  }
}

/**
 * Arms the timer of `r`, the head, just prepared while frames come: unless a frame's publish point comes first, it
 * publishes `r` PUBLISH_WITHOUT_FRAME_MS from now. It does not keep a Node process alive.
 */
function arm(q: EditQueue, r: EditRecord): void {
  disarm(q);
  const timer = setTimeout(() => {
    if (q.timer === timer) q.timer = null;
    publishAlone(q, r);
  }, PUBLISH_WITHOUT_FRAME_MS);
  // A timer handle where there is one (Node); undefined where a test replaced setTimeout with a recorder.
  (timer as unknown as { unref?: () => void } | undefined)?.unref?.();
  q.timer = timer;
}

/** Clears the head's timer: it published, or it will not (aborted, destroyed). */
function disarm(q: EditQueue): void {
  if (q.timer === null) return;
  clearTimeout(q.timer);
  q.timer = null;
}

// ---------------------------------------------------------------------------
// State

type Counters = Record<EditKind, number>;

interface Reservation {
  readonly id: number;
  readonly base: Counters;
  readonly end: Counters;
}

interface EditorState {
  readonly sceneCore?: object;
  readonly queue: EditQueue;
  readonly applier: EditApplier;
  readonly checks: EditDescChecks | undefined;
  readonly countLive: CountLiveReferences | null;
  /** SceneEditorOptions.textureSize, for the published image only. */
  textureSize: LedgerContext['textureSize'] | null;
  published: EditLedger;
  revision: number;
  /** The next index of each kind: reservations only grow. */
  readonly next: Counters;
  open: EditRecord | null;
  /** Edits holding reservations that have not published (committed or failed), for messages about dead indices. */
  readonly reserved: EditRecord[];
  /** The reservations of aborted edits, for the same messages. */
  readonly aborted: Reservation[];
  readonly listeners: Set<(plan: EditPlan) => void>;
  follower: EditFollower | null;
  /** SceneEditorOptions.onError. */
  readonly onError: (error: unknown) => void;
  destroyed: boolean;
  ids: number;
}

type Op =
  | { readonly op: 'addMeshes'; readonly first: number; readonly descs: readonly MeshDesc[]; readonly owners: readonly number[] }
  | { readonly op: 'replaceMesh'; readonly index: number; readonly desc: MeshDesc }
  | { readonly op: 'updateMesh'; readonly index: number; readonly desc: MeshDesc }
  | { readonly op: 'addTextures'; readonly first: number; readonly descs: readonly TextureDesc[]; readonly owners: readonly number[] }
  | { readonly op: 'replaceTexture'; readonly index: number; readonly desc: TextureDesc }
  | { readonly op: 'writeTexture'; readonly write: EditTextureWrite }
  | { readonly op: 'addMaterials'; readonly first: number; readonly descs: readonly MaterialDesc[]; readonly owners: readonly number[] }
  | { readonly op: 'addStatics'; readonly first: number; readonly descs: readonly EditStaticDesc[] }
  | { readonly op: 'removeStatics'; readonly group: number }
  | { readonly op: 'materialPairs'; readonly pairs: readonly (readonly [number, number])[] }
  | { readonly op: 'claim'; readonly group: number; readonly refs: EditIndices }
  | { readonly op: 'release'; readonly refs: EditIndices }
  | { readonly op: 'releaseGroup'; readonly group: number };

interface EditRecord {
  readonly id: number;
  readonly editor: EditorState;
  state: EditState;
  /** settleAdded() has run, so a retry of a failed edit does not run it again. */
  settled: boolean;
  readonly ops: Op[];
  /** Reservations: [base, end) of each kind (end follows the editor's counters while the edit is open). */
  readonly base: Counters;
  end: Counters | null;
  /** The staging copy, while open. */
  working: EditLedger | null;
  /** Groups this edit adds statics or owned assets to: removing or releasing one must come before. */
  readonly grown: Set<number>;
  budgetMs: number;
  /** What the follower made while this edit prepared: its install, and the slices it took. */
  followed: { readonly install: () => void; readonly slices: number; readonly longestMs: number } | null;
  plan: EditPlan | null;
  next: EditLedger | null;
  report: EditReport | null;
  prepared: unknown;
  resolve: ((report: EditReport) => void) | null;
  reject: ((error: unknown) => void) | null;
}

// ---------------------------------------------------------------------------
// Staging

function openEdit(ed: EditorState): SceneEdit {
  if (ed.destroyed) fail('edit: the scene was destroyed');
  if (ed.open !== null) fail(`edit: edit ${ed.open.id} of this scene is still open; commit or abort it first`);
  const r: EditRecord = {
    id: ++ed.ids, editor: ed, state: 'open', settled: false, ops: [], base: { ...ed.next }, end: null, working: projected(ed), grown: new Set(),
    budgetMs: 4, followed: null, plan: null, next: null, report: null, prepared: undefined, resolve: null, reject: null,
  };
  ed.open = r;
  const ctx: LedgerContext = { checks: ed.checks, whyDead: (kind, i) => whyDead(ed, kind, i), textureSize: ed.textureSize ?? undefined };
  return {
    id: r.id,
    get state() { return r.state; },
    addMeshes(descs, options) {
      const l = staging(r, 'addMeshes'), list = listOf(descs, 'addMeshes').map(m => meshDesc(l, m)), owners = ownersOf(options, 'addMeshes'), first = ed.next.mesh;
      addMeshes(l, first, list, owners, ctx);
      r.ops.push({ op: 'addMeshes', first, descs: list, owners });
      grow(r, owners);
      ed.next.mesh += list.length;
      return first;
    },
    replaceMesh(ref, input) {
      const l = staging(r, 'replaceMesh'), index = meshIndexOf(ed, l, ref), desc = meshDesc(l, input);
      replaceMesh(l, index, desc, ctx);
      r.ops.push({ op: 'replaceMesh', index, desc });
    },
    updateMesh(ref, input) {
      const l = staging(r, 'updateMesh'), index = meshIndexOf(ed, l, ref), desc = meshDesc(l, input);
      updateMesh(l, index, desc, ctx);
      r.ops.push({ op: 'updateMesh', index, desc });
    },
    addTextures(descs, options) {
      const l = staging(r, 'addTextures'), list = listOf(descs, 'addTextures'), owners = ownersOf(options, 'addTextures'), first = ed.next.texture;
      addTextures(l, first, list, owners, ctx);
      r.ops.push({ op: 'addTextures', first, descs: list, owners });
      grow(r, owners);
      ed.next.texture += list.length;
      return first;
    },
    replaceTexture(index, desc) {
      const l = staging(r, 'replaceTexture');
      replaceTexture(l, index, desc, ctx);
      r.ops.push({ op: 'replaceTexture', index, desc });
    },
    writeTextureRegion(index, region, data, layout) {
      const l = staging(r, 'writeTextureRegion');
      r.ops.push({ op: 'writeTexture', write: captureTextureWrite(l, index, region, data, layout, ctx) });
    },
    addMaterials(descs, options) {
      const l = staging(r, 'addMaterials'), given = listOf(descs, 'addMaterials').map((d) => ed.checks?.share?.(d) ?? d);
      const list = ed.checks?.drawn?.(given) ?? given, owners = ownersOf(options, 'addMaterials'), first = ed.next.material;
      addMaterials(l, first, list, owners, ctx);
      r.ops.push({ op: 'addMaterials', first, descs: list, owners });
      grow(r, owners);
      ed.next.material += list.length;
      return first;
    },
    addStatics(descs) {
      const l = staging(r, 'addStatics'), list = listOf(descs, 'addStatics').map(({ mesh, materials, ...s }) => ({
        ...s, mesh: meshIndexOf(ed, l, mesh),
        ...(materials === undefined ? {} : { materials: materials.map(m => resolveMaterial(l, m)) }),
      })), first = ed.next.static;
      addStatics(l, first, list, ctx);
      r.ops.push({ op: 'addStatics', first, descs: list });
      grow(r, list.map(d => d.group ?? 0));
      ed.next.static += list.length;
      return first;
    },
    materialPairs(pairs) {
      const l = staging(r, 'materialPairs');
      const list = listOf(pairs, 'materialPairs').map((pair) => {
        if (!Array.isArray(pair) || pair.length !== 2) fail('materialPairs: each entry is a [mesh, material] pair');
        const mesh = meshIndexOf(ed, l, pair[0]), material = resolveMaterial(l, pair[1]);
        liveMesh(l, mesh, 'materialPairs', ctx);
        liveMaterial(l, material, 'materialPairs', ctx);
        return [mesh, material] as const;
      });
      r.ops.push({ op: 'materialPairs', pairs: list });
    },
    removeStatics(group) {
      const l = staging(r, 'removeStatics');
      checkGroup(group, 'removeStatics');
      notGrown(r, group, 'removeStatics');
      removeStatics(l, group);
      r.ops.push({ op: 'removeStatics', group });
    },
    claim(group, refs) {
      const l = staging(r, 'claim'), all = indicesOf(refs, 'claim');
      claim(l, group, all, ctx);
      r.ops.push({ op: 'claim', group, refs: all });
      r.grown.add(group);
    },
    release(refs) {
      const l = staging(r, 'release'), all = indicesOf(refs, 'release');
      for (const [kind, list] of [['mesh', all.meshes], ['texture', all.textures], ['material', all.materials]] as const) {
        for (const i of list) {
          if (i >= r.base[kind] && i < ed.next[kind]) fail(`release: ${kind} ${i} is added by this edit; leave it out of the edit instead`);
        }
      }
      release(l, all, null, ctx);
      r.ops.push({ op: 'release', refs: all });
    },
    releaseGroup(group) {
      const l = staging(r, 'releaseGroup');
      checkGroup(group, 'releaseGroup');
      notGrown(r, group, 'releaseGroup');
      releaseGroup(l, group, null);
      r.ops.push({ op: 'releaseGroup', group });
    },
    commit(options) {
      return commit(r, options);
    },
    abort() {
      abort(r);
    },
  };
}

function staging(r: EditRecord, what: string): EditLedger {
  if (r.editor.destroyed) fail(`${what}: the scene was destroyed`);
  if (r.state !== 'open') fail(`${what}: edit ${r.id} is ${r.state}; stage changes in a new edit`);
  return r.working!;
}

function listOf<T>(descs: readonly T[], what: string): readonly T[] {
  if (!Array.isArray(descs)) fail(`${what}: expected an array of descriptions`);
  // The caller may reuse its array; the objects in it are the content from now on, as they are in a scene build.
  return descs.slice();
}

const SCENE: readonly number[] = [SCENE_OWNER];

function ownersOf(options: EditAddOptions | undefined, what: string): readonly number[] {
  if (options === undefined || options.group === undefined) return SCENE;
  checkGroup(options.group, what);
  return [options.group];
}

function indicesOf(refs: Partial<EditIndices>, what: string): EditIndices {
  if (refs === null || typeof refs !== 'object') fail(`${what}: expected { meshes, textures, materials } index lists`);
  const list = (a: readonly number[] | undefined, key: string): readonly number[] => {
    if (a === undefined) return [];
    if (!Array.isArray(a)) fail(`${what}: ${key} must be an array of indices`);
    return a.slice();
  };
  return { meshes: list(refs.meshes, 'meshes'), textures: list(refs.textures, 'textures'), materials: list(refs.materials, 'materials') };
}

function grow(r: EditRecord, groups: readonly number[]): void {
  for (const g of groups) if (g !== SCENE_OWNER) r.grown.add(g);
}

function notGrown(r: EditRecord, group: number, what: string): void {
  if (r.grown.has(group)) {
    fail(`${what}: group ${group} gains statics or assets earlier in this edit; remove or release a group before adding to it`);
  }
}

/**
 * The scene as the edits queued so far will leave it: the base a new edit stages on. The head of the queue was planned
 * with the game's live references (what its group releases retain), so its next ledger is the base; edits queued after
 * it are replayed without them, which can only make an asset look released, never alive.
 */
function projected(ed: EditorState): EditLedger {
  const q = ed.queue, head = q.head !== null && q.head.editor === ed && q.head.next !== null ? q.head : null;
  let l = cloneLedger(head !== null ? head.next! : ed.published);
  for (const r of q.jobs) {
    if (r.editor !== ed) continue;
    const next = cloneLedger(l);
    try {
      replay(ed, r, next, null, null);
      l = next;
    } catch {
      // That edit will fail at the head of the queue; what it adds is not there to build on.
    }
  }
  return l;
}

function whyDead(ed: EditorState, kind: EditKind, i: number): string | undefined {
  for (const r of ed.reserved) {
    const end = r.end ?? ed.next;
    if (i < r.base[kind] || i >= end[kind]) continue;
    if (r.state === 'failed') return `is reserved by edit ${r.id}, which failed; retry or abort it first`;
    return `is added by edit ${r.id}, which has not been published`;
  }
  for (const a of ed.aborted) {
    if (i >= a.base[kind] && i < a.end[kind]) return `was reserved by edit ${a.id}, which was aborted`;
  }
  return undefined;
}

function unreserve(ed: EditorState, r: EditRecord): void {
  const at = ed.reserved.indexOf(r);
  if (at >= 0) ed.reserved.splice(at, 1);
}

// ---------------------------------------------------------------------------
// Commit, the queue and publication

/** One by one: push(...list) puts every element on the stack, which 125,000 of them overflow (WebKit: 65,536). */
function append<T>(to: T[] | undefined, list: readonly T[]): void {
  if (to !== undefined) for (const item of list) to.push(item);
}

/** Hands the meshes and materials the edit adds to the checks' settle(), and keeps what it leaves of them. */
function settleAdded(r: EditRecord): void {
  const ed = r.editor, meshes = new Map<number, MeshDesc>(), materials = new Map<number, MaterialDesc>(), statics: EditStaticDesc[] = [];
  for (const o of r.ops) {
    if (o.op === 'addMeshes') o.descs.forEach((d, k) => meshes.set(o.first + k, d));
    else if (o.op === 'addMaterials') o.descs.forEach((d, k) => materials.set(o.first + k, d));
    else if (o.op === 'addStatics') append(statics, o.descs);
  }
  if (![...meshes.values()].some(m => m.secondaryUv !== undefined)) return;
  ed.checks?.settle?.(meshes, materials, statics, i => materials.get(i) ?? ed.published.materials[i]?.desc);
  r.ops.forEach((o, j) => {
    if (o.op === 'addMeshes') r.ops[j] = { ...o, descs: o.descs.map((_, k) => meshes.get(o.first + k)!) };
    else if (o.op === 'addMaterials') r.ops[j] = { ...o, descs: o.descs.map((_, k) => materials.get(o.first + k)!) };
  });
}

function commit(r: EditRecord, options: CommitOptions | undefined): Promise<EditReport> {
  const ed = r.editor;
  if (r.state !== 'open' && r.state !== 'failed') fail(`commit: edit ${r.id} is ${r.state}`);
  const budgetMs = options?.budgetMs ?? frameClock.budgetMs;
  if (!(typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs > 0)) fail(`commit: budgetMs ${String(budgetMs)} is not a positive number of milliseconds`);
  if (ed.destroyed) return Promise.reject(new EngineError(`commit: edit ${r.id}: the scene was destroyed`));
  if (r.state === 'open') {
    ed.open = null;
    r.working = null;
    r.end = { ...ed.next };
    if (!ed.reserved.includes(r)) ed.reserved.push(r);
  }
  // Closed first: what throws from here leaves a failed edit, never an open one that refuses the scene's next edit.
  if (!r.settled) {
    try {
      settleAdded(r);
    } catch (e) {
      r.state = 'failed';
      return Promise.reject(e);
    }
    r.settled = true;
  }
  r.budgetMs = budgetMs;
  r.state = 'queued';
  const promise = new Promise<EditReport>((resolve, reject) => { r.resolve = resolve; r.reject = reject; });
  ed.queue.jobs.push(r);
  schedule(ed.queue);
  return promise;
}

function abort(r: EditRecord): void {
  const ed = r.editor, q = ed.queue;
  if (r.state === 'published' || r.state === 'aborted') fail(`abort: edit ${r.id} is ${r.state}`);
  if (r.state === 'open') {
    ed.open = null;
    r.working = null;
    r.end = { ...ed.next };
  }
  const reject = r.reject, ready = r.state === 'ready', prepared = r.prepared;
  if (r.state === 'queued') {
    q.jobs.splice(q.jobs.indexOf(r), 1);
  } else if ((r.state === 'preparing' || ready) && q.head === r) {
    // A prepare still running is discarded when it settles (start()); a prepared one takes its timer with it.
    q.head = null;
    disarm(q);
    schedule(q);
  }
  unreserve(ed, r);
  ed.aborted.push({ id: r.id, base: r.base, end: r.end! });
  r.state = 'aborted';
  r.plan?.cancellation.abort();
  r.ops.length = 0;
  r.grown.clear();
  r.plan = null; r.next = null; r.report = null; r.prepared = undefined; r.resolve = null; r.reject = null; r.followed = null;
  reject?.(new EngineError(`edit ${r.id} was aborted before it was published`));
  if (ready) ed.applier.discard(prepared);
}

function schedule(q: EditQueue): void {
  if (q.scheduled) return;
  q.scheduled = true;
  queueMicrotask(() => pump(q));
}

function pump(q: EditQueue): void {
  q.scheduled = false;
  while (q.head === null && q.jobs.length > 0) start(q, q.jobs.shift()!);
}

function start(q: EditQueue, r: EditRecord): void {
  const ed = r.editor;
  try {
    plan(ed, r);
  } catch (e) {
    // What the edit staged on is gone: an edit it builds on failed, or a release is still in use.
    failEdit(r, e instanceof EngineError ? new EngineError(`edit ${r.id}: ${e.message}`) : e);
    return;
  }
  r.state = 'preparing';
  q.head = r;
  const planned = r.plan!;
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(ed.applier.prepare(planned));
    if (ed.follower !== null) pending = pending.then(prepared => follow(r, planned, prepared));
  } catch (e) {
    q.head = null;
    failEdit(r, e);
    return;
  }
  pending.then(
    prepared => {
      // The scene was destroyed meanwhile: its commit already failed.
      if (r.state !== 'preparing') { ed.applier.discard(prepared); return; }
      r.prepared = prepared;
      r.state = 'ready';
      // Nothing to wait for without frames; a timer would wait 50 ms, and a hidden tab's a second.
      if (frameClock.quiet(q.framed, PUBLISH_WITHOUT_FRAME_MS)) publishAlone(q, r);
      else arm(q, r);
    },
    (e: unknown) => {
      if (r.state !== 'preparing') return;
      q.head = null;
      failEdit(r, e);
      schedule(q);
    },
  );
}

/** The follower's part of preparing `r`; `prepared` is the backend's, which is discarded if this fails. */
async function follow(r: EditRecord, planned: EditPlan, prepared: unknown): Promise<unknown> {
  const ed = r.editor;
  if (r.state !== 'preparing') return prepared;
  try {
    const made = ed.follower!(planned);
    r.followed = typeof made === 'function' ? { install: made, slices: 0, longestMs: 0 }
      : await inSlices(made, planned.budgetMs, planned.cancellation.signal);
  } catch (e) {
    ed.applier.discard(prepared);
    throw e;
  }
  return prepared;
}

/**
 * Runs `steps` a slice of `budgetMs` at a time, each in a task of its own so that a frame can be drawn between two,
 * the first too: it must not be the tail of the backend's last one. Not edit-slice.ts's slicer: an import of it here
 * would give it a file of its own, in the preload list of every 3D start.
 */
async function inSlices(steps: Generator<unknown, () => void, void>, budgetMs: number, signal: AbortSignal): Promise<NonNullable<EditRecord['followed']>> {
  let slices = 0, longestMs = 0;
  for (;;) {
    await new Promise<void>((resolve) => {
      // A message is a task without the delay a browser puts on a timer.
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
      channel.port2.postMessage(0);
    });
    signal.throwIfAborted();
    const start = performance.now();
    let step = steps.next();
    while (!step.done && performance.now() - start < budgetMs) step = steps.next();
    slices++;
    longestMs = Math.max(longestMs, performance.now() - start);
    if (step.done) return { install: step.value, slices, longestMs };
  }
}

/** Replays the edit against the published ledger with the game's live references: its plan, next ledger and report. */
function plan(ed: EditorState, r: EditRecord): void {
  const next = cloneLedger(ed.published);
  const releases = r.ops.some(o => o.op === 'release' || o.op === 'releaseGroup');
  const live = releases ? countLive(ed) : null;
  const acc = newAccumulator(r);
  replay(ed, r, next, live, acc);
  const isReleased = (kind: 'meshes' | 'textures', i: number): boolean => acc.released[kind].has(i);
  const replaced = <T>(map: Map<number, T>, kind: 'meshes' | 'textures'): EditReplace<T>[] =>
    [...map].filter(([i]) => !isReleased(kind, i)).sort((a, b) => a[0] - b[0]).map(([index, desc]) => ({ index, desc }));
  const released: EditIndices = { meshes: sorted(acc.released.meshes), textures: sorted(acc.released.textures), materials: sorted(acc.released.materials) };
  r.plan = {
    cancellation: new AbortController(),
    revision: ed.revision + 1,
    budgetMs: r.budgetMs,
    nextFrame: (then) => { ed.queue.waiting.push(then); },
    noLoop: frameClock.quiet(ed.queue.framed, NO_LOOP_MS),
    addMeshes: { first: r.base.mesh, descs: acc.meshes },
    replaceMeshes: replaced(acc.replaceMeshes, 'meshes'),
    updateMeshes: [...acc.updates].filter(([i]) => !isReleased('meshes', i)).sort((a, b) => a[0] - b[0]).map(([index, u]) => meshUpdate(index, u.before, u.after)),
    addTextures: { first: r.base.texture, descs: acc.textures },
    replaceTextures: replaced(acc.replaceTextures, 'textures'),
    addMaterials: { first: r.base.material, descs: acc.materials },
    writeTextures: acc.writes.filter(w => !isReleased('textures', w.texture)),
    addStatics: { first: r.base.static, descs: acc.statics },
    removeStatics: sorted(acc.removedStatics),
    materialPairs: acc.pairs,
    release: released,
  };
  r.next = next;
  r.report = {
    revision: ed.revision + 1,
    // Known once the edit is prepared; publishEdits fills them in.
    uploadBytes: 0, slices: 1, longestSliceMs: 0,
    removedStatics: acc.removedStatics.size,
    released,
    retained: {
      meshes: sorted(acc.retained.meshes, acc.released.meshes),
      textures: sorted(acc.retained.textures, acc.released.textures),
      materials: sorted(acc.retained.materials, acc.released.materials),
    },
  };
}

interface Accumulator {
  readonly meshes: MeshDesc[];
  readonly textures: TextureDesc[];
  readonly materials: MaterialDesc[];
  readonly statics: EditStaticDesc[];
  readonly pairs: (readonly [number, number])[];
  readonly replaceMeshes: Map<number, MeshDesc>;
  /** Mesh updates: the mesh as published, and as the edit leaves it. */
  readonly updates: Map<number, { readonly before: MeshDesc; after: MeshDesc }>;
  readonly replaceTextures: Map<number, TextureDesc>;
  /** Texture writes in staging order; a replacement of a texture drops the writes staged before it. */
  writes: EditTextureWrite[];
  readonly removedStatics: Set<number>;
  readonly released: { readonly meshes: Set<number>; readonly textures: Set<number>; readonly materials: Set<number> };
  readonly retained: { readonly meshes: Set<number>; readonly textures: Set<number>; readonly materials: Set<number> };
}

function newAccumulator(r: EditRecord): Accumulator & { readonly base: Counters } {
  return {
    base: r.base, meshes: [], textures: [], materials: [], statics: [], pairs: [], replaceMeshes: new Map(), updates: new Map(), replaceTextures: new Map(), writes: [],
    removedStatics: new Set(),
    released: { meshes: new Set(), textures: new Set(), materials: new Set() },
    retained: { meshes: new Set(), textures: new Set(), materials: new Set() },
  };
}

/** Applies an edit's operations to `l`; with `acc`, also collects the plan. Throws, naming the cause, if one no longer applies. */
function replay(ed: EditorState, r: EditRecord, l: EditLedger, live: LiveCounts | null, acc: (Accumulator & { readonly base: Counters }) | null): void {
  const ctx: LedgerContext = { whyDead: (kind, i) => whyDead(ed, kind, i), textureSize: ed.textureSize ?? undefined };
  for (const o of r.ops) {
    switch (o.op) {
      case 'addMeshes': addMeshes(l, o.first, o.descs, o.owners, ctx); append(acc?.meshes, o.descs); break;
      case 'addTextures': addTextures(l, o.first, o.descs, o.owners, ctx); append(acc?.textures, o.descs); break;
      case 'addMaterials': addMaterials(l, o.first, o.descs, o.owners, ctx); append(acc?.materials, o.descs); break;
      case 'addStatics': addStatics(l, o.first, o.descs, ctx); append(acc?.statics, o.descs); break;
      case 'replaceMesh':
        replaceMesh(l, o.index, o.desc, ctx);
        if (acc !== null) {
          if (o.index >= acc.base.mesh) acc.meshes[o.index - acc.base.mesh] = o.desc;
          else { acc.replaceMeshes.set(o.index, o.desc); acc.updates.delete(o.index); }
        }
        break;
      case 'updateMesh': {
        const before = l.meshes[o.index]?.desc;
        updateMesh(l, o.index, o.desc, ctx);
        if (acc !== null) {
          // A mesh this edit adds or replaces is uploaded whole anyway: the update becomes its description.
          if (o.index >= acc.base.mesh) acc.meshes[o.index - acc.base.mesh] = o.desc;
          else if (acc.replaceMeshes.has(o.index)) acc.replaceMeshes.set(o.index, o.desc);
          else {
            const u = acc.updates.get(o.index);
            if (u !== undefined) u.after = o.desc;
            else acc.updates.set(o.index, { before: before!, after: o.desc });
          }
        }
        break;
      }
      case 'replaceTexture':
        replaceTexture(l, o.index, o.desc, ctx);
        if (acc !== null) {
          if (o.index >= acc.base.texture) acc.textures[o.index - acc.base.texture] = o.desc;
          else acc.replaceTextures.set(o.index, o.desc);
          acc.writes = acc.writes.filter(w => w.texture !== o.index);
        }
        break;
      case 'writeTexture': {
        // The texels were checked and captured when staged; the target may have changed since (another edit replaced it).
        const w = o.write;
        checkWriteTarget(l, w.texture, w.x, w.y, w.width, w.height, ctx);
        acc?.writes.push(w);
        break;
      }
      case 'materialPairs':
        for (const pair of o.pairs) {
          liveMesh(l, pair[0], 'materialPairs', ctx);
          liveMaterial(l, pair[1], 'materialPairs', ctx);
          acc?.pairs.push(pair);
        }
        break;
      case 'removeStatics':
        for (const i of removeStatics(l, o.group)) acc?.removedStatics.add(i);
        break;
      case 'claim': claim(l, o.group, o.refs, ctx); break;
      case 'release': {
        const out = release(l, o.refs, live, ctx);
        if (acc !== null) addAll(acc.released, out);
        break;
      }
      case 'releaseGroup': {
        const out = releaseGroup(l, o.group, live);
        if (acc !== null) {
          for (const i of out.removedStatics) acc.removedStatics.add(i);
          addAll(acc.released, out.released);
          addAll(acc.retained, out.retained);
        }
        break;
      }
    }
  }
}

/** The plan entry of a mesh update: the runs of vertices whose bytes differ between the published and the new mesh. */
function meshUpdate(index: number, before: MeshDesc, after: MeshDesc): EditMeshUpdate {
  const stride = after.vertexCount > 0 ? after.vertices.byteLength / after.vertexCount : 0;
  const secondary = before.secondaryUv !== undefined && after.secondaryUv !== undefined ? changedRuns(before.secondaryUv, after.secondaryUv, 8) : new Uint32Array(0);
  const was = meshAttributes(before);
  const attributes = meshAttributes(after).map((a, k) => ({ name: a.name, runs: changedRuns(was[k].data, a.data, attributeElementBytes(a.size, a.format)) }));
  return { index, desc: after, vertices: changedRuns(before.vertices, after.vertices, stride), secondaryUv: secondary, attributes };
}

/** Runs (first record, record count) of the `stride`-byte records that differ between two arrays of equal length. */
export function changedRuns(a: Uint8Array, b: Uint8Array, stride: number): Uint32Array {
  const runs: number[] = [];
  const n = stride > 0 ? Math.floor(Math.min(a.byteLength, b.byteLength) / stride) : 0;
  let open = -1;
  for (let v = 0; v < n; v++) {
    let differs = false;
    for (let k = v * stride, e = k + stride; k < e; k++) if (a[k] !== b[k]) { differs = true; break; }
    if (differs && open < 0) open = v;
    else if (!differs && open >= 0) { runs.push(open, v - open); open = -1; }
  }
  if (open >= 0) runs.push(open, n - open);
  return Uint32Array.from(runs);
}

function addAll(into: { readonly meshes: Set<number>; readonly textures: Set<number>; readonly materials: Set<number> }, from: EditIndices): void {
  for (const i of from.meshes) into.meshes.add(i);
  for (const i of from.textures) into.textures.add(i);
  for (const i of from.materials) into.materials.add(i);
}

function countLive(ed: EditorState): LiveCounts | null {
  if (ed.countLive === null) return null;
  const meshes = new Uint32Array(ed.next.mesh), materials = new Uint32Array(ed.next.material);
  ed.countLive(meshes, materials);
  return { meshes, materials };
}

/** Why the prepared edit can no longer publish: a mesh or material it releases was taken up by a dynamic instance. */
function takenReleases(ed: EditorState, r: EditRecord, plan: EditPlan): EngineError | null {
  if (plan.release.meshes.length === 0 && plan.release.materials.length === 0) return null;
  const live = countLive(ed);
  if (live === null) return null;
  for (const i of plan.release.meshes) {
    const n = live.meshes[i];
    if (n > 0) return new EngineError(`edit ${r.id}: mesh ${i} is drawn by ${n} dynamic instance${n === 1 ? '' : 's'} spawned while the edit was prepared; it was not published`);
  }
  for (const i of plan.release.materials) {
    const n = live.materials[i];
    if (n > 0) return new EngineError(`edit ${r.id}: material ${i} is drawn by ${n} dynamic instance item${n === 1 ? '' : 's'} given it while the edit was prepared; it was not published`);
  }
  return null;
}

function failEdit(r: EditRecord, error: unknown): void {
  const reject = r.reject;
  r.state = 'failed';
  r.plan = null; r.next = null; r.report = null; r.prepared = undefined; r.resolve = null; r.reject = null; r.followed = null;
  reject?.(error);
}

function destroyEditor(ed: EditorState): void {
  if (ed.destroyed) return;
  ed.destroyed = true;
  const q = ed.queue, gone = (r: EditRecord): EngineError => new EngineError(`edit ${r.id}: the scene was destroyed before the edit was published`);
  if (ed.open !== null) {
    ed.open.state = 'aborted';
    ed.open.working = null;
    ed.open = null;
  }
  for (let k = q.jobs.length - 1; k >= 0; k--) {
    const r = q.jobs[k];
    if (r.editor !== ed) continue;
    q.jobs.splice(k, 1);
    failEdit(r, gone(r));
  }
  ed.listeners.clear();
  ed.follower = null;
  const head = q.head;
  if (head !== null && head.editor === ed) {
    q.head = null;
    disarm(q);
    const ready = head.state === 'ready', prepared = head.prepared;
    // The running prepare stops at its next checkpoint and cleans up its own resources.
    head.plan?.cancellation.abort();
    failEdit(head, gone(head));
    schedule(q);
    if (ready) ed.applier.discard(prepared);
  }
}

function sorted(set: ReadonlySet<number>, without?: ReadonlySet<number>): number[] {
  return [...set].filter(i => without === undefined || !without.has(i)).sort((a, b) => a - b);
}
