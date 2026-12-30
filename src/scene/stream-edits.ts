// The scene side of world streaming (streaming.ts): a StreamTarget that swaps a region's levels in and out of a scene
// through scene edits (RFC 22, edits.ts). The swaps and releases the streamer hands over in one update go into one
// edit, published between frames, so a region never shows a gap or two levels at once:
//
//   1. each new level's group (a fresh group id) claims the shared textures it uses that the scene holds already;
//   2. the groups of the levels replaced or hidden are released: their statics go, and every asset only they owned;
//   3. each new level's textures, materials, meshes and statics are added under its group.
//
// One batch is in flight at a time (the edit queue publishes one edit at a time); what arrives meanwhile goes in the
// next. A step given up (its AbortSignal) aborts its batch, which is never published, and the batch's other steps are
// staged again in the next one. A batch that fails fails each of its steps, which keep the levels they drew.
//
// Shared textures: a level names a texture with a key (equal keys, the same texture: see packLevel). The first level
// to add one owns it; later levels claim it, so it stays while any level using it is drawn, and goes with the last.
// Meshes and materials belong to their level.
//
// Dynamic instances the game spawns from a level's meshes or materials hold them: a release would keep them (retained,
// owned by the scene from then on). `beforeRelease` lets the game despawn them first; whatever is retained anyway is
// listed, and releaseRetained() frees it once nothing uses it.

import { EngineError, fail } from '../core/assert.ts';
import type { MaterialDesc, MeshDesc, StaticInstanceDesc, TextureDesc } from '../scene-contract/content-types.ts';
import { mapMaterialTextures } from './material-slots.ts';
import type { EditIndices } from '../scene-contract/edit-plan.ts';
import type { EditReport, SceneEdit, SceneEditor } from './edits.ts';
import type { StreamTarget } from './streaming.ts';
import { bakeScaledStatics, needsBake, scaledCopies } from '../render/scaled-statics.ts';

/** One level of a region as scene records, with indices into its own lists. */
export interface StreamLevelContent {
  readonly textures: readonly TextureDesc[];
  /** Texture slots index `textures`. */
  readonly materials: readonly MaterialDesc[];
  /** Submesh materials index `materials`. */
  readonly meshes: readonly MeshDesc[];
  /** `mesh` indexes `meshes`, `materials` overrides index `materials`. */
  readonly statics: readonly StaticInstanceDesc[];
  /** Per texture, the key it is shared by across regions and levels, or null for one of this level's own. */
  readonly textureKeys?: readonly (string | null)[];
  /**
   * Per texture, the bytes it takes on the GPU (packLevel gives them). Without them, uploadBytes counts compressed
   * levels and decoded images by their size, and an encoded image by its encoded length.
   */
  readonly textureBytes?: readonly number[];
}

/** Where a published level's records are in the scene. */
export interface StreamPlacement {
  readonly group: number;
  readonly textures: readonly number[];
  readonly materials: readonly number[];
  readonly meshes: readonly number[];
  readonly firstStatic: number;
  readonly staticCount: number;
}

export interface EditStreamTargetOptions {
  /** The first group id the target takes; it uses ids upward from here (default 2³⁰). Keep the game's groups below it. */
  readonly firstGroup?: number;
  /** Milliseconds of CPU work each edit may take of a frame (CommitOptions.budgetMs). */
  readonly budgetMs?: number;
  /** When a release of a region's level is staged: despawn the dynamic instances the game made from it. */
  readonly beforeRelease?: (region: number, level: number) => void;
  /** When a swap whose release was staged fails or is given up: the level stays, and the game may spawn them again. */
  readonly onKept?: (region: number, level: number) => void;
  /** After a level published. */
  readonly onShown?: (region: number, level: number, placement: StreamPlacement) => void;
}

export interface EditStreamTarget extends StreamTarget<StreamLevelContent> {
  /** The shared textures in the scene, by key. */
  readonly shared: ReadonlyMap<string, number>;
  /** Assets releases kept because something still used them; releaseRetained() frees those nothing uses any more. */
  readonly retained: EditIndices;
  /** The placement of the level a region draws, or null. */
  placement(region: number): StreamPlacement | null;
  /** Frees the retained assets nothing refers to any more, in one edit; resolves with how many it freed. */
  releaseRetained(): Promise<number>;
  /**
   * The bytes `content` uploads if it is shown now, for the streamer's budget (StreamSource.uploadBytes): its meshes'
   * vertex, index, attribute and morph data and its textures, less those whose key a level in the scene already brought.
   */
  uploadBytes(content: StreamLevelContent): number;
}

/** GPU bytes of a texture from its description alone (StreamLevelContent.textureBytes). */
function textureDescBytes(t: TextureDesc): number {
  const mipmaps = t.mipmaps !== false;
  if (t.compressed !== undefined) return mipmaps ? t.compressed.levels.reduce((n, l) => n + l.byteLength, 0) : t.compressed.levels[0].byteLength;
  if (t.bytes !== undefined) return t.bytes.byteLength;
  // A view target (TextureDesc.target): its size in the scene colour's format, 8 bytes a texel at most.
  if (t.target !== undefined) return t.target.width * t.target.height * 8;
  // A typed texture: its format's bytes a texel, and with mipmaps: true the chain below, a 3D one halving its depth too.
  if (t.texels !== undefined) {
    const volume = t.texels.dimension === '3d', chain = t.mipmaps === true;
    const format = t.texels.format ?? 'rgba8unorm', size = format === 'r8unorm' ? 1 : format === 'rg8unorm' || format === 'r16float' ? 2 : format === 'rgba16float' ? 8 : 4;
    let bytes = 0;
    for (let w = t.texels.width, h = t.texels.height, d = t.texels.depth; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1), d = volume ? Math.max(1, d >> 1) : d) {
      bytes += w * h * d * size;
      if (!chain || (w === 1 && h === 1 && (!volume || d === 1))) return bytes;
    }
  }
  // Its texels (RGBA8, R and G only for a normal map) and, with mipmaps, the chain below them.
  const texel = t.usage === 'normal' ? 2 : 4;
  let bytes = 0;
  for (let w = t.image.width, h = t.image.height; w > 0 && h > 0; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
    bytes += w * h * texel;
    if (!mipmaps || (w === 1 && h === 1)) break;
  }
  return bytes;
}

/** GPU bytes of a mesh's buffers. */
function meshBytes(m: MeshDesc): number {
  let bytes = m.vertices.byteLength + m.indices.byteLength + (m.secondaryUv?.byteLength ?? 0) + (m.morph?.deltas.byteLength ?? 0);
  for (const a of m.attributes ?? []) bytes += a.data.byteLength;
  return bytes;
}

export function createEditStreamTarget(editor: SceneEditor, options: EditStreamTargetOptions = {}): EditStreamTarget {
  if (editor === null || typeof editor !== 'object' || typeof editor.edit !== 'function') fail('createEditStreamTarget: expected a scene editor');
  const firstGroup = options.firstGroup ?? 2 ** 30;
  if (!(Number.isInteger(firstGroup) && firstGroup >= 1 && firstGroup < 2 ** 31)) fail(`createEditStreamTarget: firstGroup ${firstGroup} is not a group id from 1 to 2³¹ − 1`);
  let nextGroup = firstGroup;
  const placements = new Map<number, StreamPlacement>();
  const shared = new Map<string, number>();
  const retained = { meshes: new Set<number>(), textures: new Set<number>(), materials: new Set<number>() };
  /** Steps waiting for the next batch, and the batch in flight (one at a time: the queue publishes one edit at a time). */
  let queued: Step[] = [];
  let flight: Batch | null = null;
  let scheduled = false;
  /** The materials already reported as drawn without a map on a second UV set. */
  const warned = new Set<string>();

  const forget = (report: EditReport): void => {
    const gone = new Set([...report.released.textures, ...report.retained.textures]);
    // A retained texture is the scene's now: no later level claims it by its key.
    for (const [key, index] of shared) if (gone.has(index)) shared.delete(key);
    for (const i of report.retained.meshes) retained.meshes.add(i);
    for (const i of report.retained.textures) retained.textures.add(i);
    for (const i of report.retained.materials) retained.materials.add(i);
  };

  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      flush();
    });
  };

  const settle = (step: Step, error: unknown): void => {
    step.signal.removeEventListener('abort', step.onAbort);
    if (error === undefined) step.resolve();
    else {
      if (step.releaseStaged) options.onKept?.(step.region, step.previous);
      step.reject(error);
    }
  };

  /** Stages every queued step into one edit: claims first, then releases, then additions; commits it. */
  const flush = (): void => {
    if (flight !== null) return;
    const steps = queued.filter((s) => !s.signal.aborted);
    for (const s of queued) if (s.signal.aborted) settle(s, abandoned(s));
    queued = [];
    if (steps.length === 0) return;
    let edit: SceneEdit;
    try {
      edit = editor.edit();
    } catch (e) {
      for (const s of steps) settle(s, e);
      return;
    }
    let current: Step | null = null;
    try {
      // Claims: shared textures the scene holds, before any release could free them.
      for (const s of steps) {
        current = s;
        if (s.kind !== 'show') continue;
        const keys = s.content!.textureKeys ?? [];
        s.group = nextGroup++;
        if (s.group > 0x7fffffff) fail('stream: the target has used every group id from firstGroup on');
        s.textureIndex = new Array<number>(s.content!.textures.length).fill(-1);
        const claimed: number[] = [];
        keys.forEach((key, k) => {
          const held = key === null ? undefined : shared.get(key);
          if (held === undefined) return;
          s.textureIndex![k] = held;
          if (!claimed.includes(held)) claimed.push(held);
        });
        if (claimed.length > 0) edit.claim(s.group, { textures: claimed });
      }
      // Releases: the levels replaced or hidden.
      for (const s of steps) {
        current = s;
        const old = placements.get(s.region);
        if (old === undefined) continue;
        if (!s.releaseStaged) options.beforeRelease?.(s.region, s.previous);
        s.releaseStaged = true;
        edit.releaseGroup(old.group);
      }
      // Additions: each new level under its group; a key an earlier level of this batch added is shared with it.
      const added = new Map<string, number>();
      for (const s of steps) {
        current = s;
        if (s.kind !== 'show') continue;
        const c = withoutSecondUvMaps(s.content!, warned), keys = c.textureKeys ?? [], group = s.group!, index = s.textureIndex!;
        const fresh: TextureDesc[] = [], freshAt: number[] = [], again: number[] = [];
        c.textures.forEach((t, k) => {
          if (index[k] >= 0) return;
          const key = keys[k] ?? null, earlier = key === null ? undefined : added.get(key);
          if (earlier !== undefined) {
            index[k] = earlier;
            if (!again.includes(earlier)) again.push(earlier);
          } else {
            fresh.push(t);
            freshAt.push(k);
          }
        });
        if (again.length > 0) edit.claim(group, { textures: again });
        const firstTexture = fresh.length > 0 ? edit.addTextures(fresh, { group }) : 0;
        s.keys = [];
        freshAt.forEach((k, j) => {
          index[k] = firstTexture + j;
          const key = keys[k] ?? null;
          if (key !== null && !added.has(key)) {
            added.set(key, index[k]);
            s.keys!.push(key);
          }
        });
        const firstMaterial = c.materials.length > 0 ? edit.addMaterials(c.materials.map((m) => mapMaterialTextures(m, (i) => index[i])), { group }) : 0;
        const firstMesh = c.meshes.length > 0
          ? edit.addMeshes(c.meshes.map((m) => ({ ...m, submeshes: m.submeshes.map((sm) => ({ ...sm, material: firstMaterial + sm.material })) })), { group })
          : 0;
        const firstStatic = c.statics.length > 0
          ? edit.addStatics(c.statics.map((st) => ({ ...st, mesh: firstMesh + st.mesh, group, ...(st.materials === undefined ? {} : { materials: st.materials.map((m) => firstMaterial + m) }) })))
          : 0;
        s.placement = {
          group, textures: index.slice(), materials: range(firstMaterial, c.materials.length), meshes: range(firstMesh, c.meshes.length),
          firstStatic, staticCount: c.statics.length,
        };
      }
    } catch (e) {
      // The step that could not be staged fails; the others go in a batch of their own.
      if (edit.state === 'open') edit.abort();
      for (const s of steps) if (s !== current) queued.push(s);
      if (current !== null) settle(current, e);
      schedule();
      return;
    }
    const batch: Batch = { edit, steps, restage: false };
    flight = batch;
    edit.commit(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }).then(
      (report) => {
        flight = null;
        for (const s of steps) {
          if (s.kind === 'show') {
            for (const key of s.keys!) shared.set(key, s.textureIndex![s.content!.textureKeys!.indexOf(key)]);
            placements.set(s.region, s.placement!);
          } else placements.delete(s.region);
        }
        forget(report);
        for (const s of steps) {
          if (s.kind === 'show') options.onShown?.(s.region, s.level, s.placement!);
          settle(s, undefined);
        }
        if (queued.length > 0) schedule();
      },
      (error) => {
        flight = null;
        if (edit.state === 'failed') edit.abort();
        for (const s of steps) {
          // Given up for one of its steps: that one ends, the rest are staged again in the next batch.
          if (s.signal.aborted) settle(s, abandoned(s));
          else if (batch.restage) queued.push(s);
          else settle(s, error);
        }
        if (queued.length > 0) schedule();
      },
    );
  };

  const enqueue = (step: Step): Promise<void> => {
    const promise = new Promise<void>((resolve, reject) => {
      step.resolve = resolve;
      step.reject = reject;
    });
    // A step still queued is dropped when its batch is staged; one in flight aborts its batch.
    step.onAbort = () => {
      if (flight !== null && flight.steps.includes(step) && flight.edit.state !== 'published' && flight.edit.state !== 'aborted') {
        flight.restage = true;
        flight.edit.abort();
      }
    };
    step.signal.addEventListener('abort', step.onAbort);
    queued.push(step);
    schedule();
    return promise;
  };

  return {
    shared,
    get retained() {
      return { meshes: [...retained.meshes].sort((a, b) => a - b), textures: [...retained.textures].sort((a, b) => a - b), materials: [...retained.materials].sort((a, b) => a - b) };
    },
    placement: (region) => placements.get(region) ?? null,

    uploadBytes(content) {
      checkContent(content, 'stream: uploadBytes');
      let bytes = 0;
      for (const m of content.meshes) bytes += meshBytes(m);
      for (const { mesh } of scaledCopies(content)) bytes += meshBytes(mesh);
      const keys = content.textureKeys ?? [], counted = new Set<string>();
      content.textures.forEach((t, k) => {
        const key = keys[k] ?? null;
        if (key !== null && (shared.has(key) || counted.has(key))) return;
        if (key !== null) counted.add(key);
        bytes += content.textureBytes?.[k] ?? textureDescBytes(t);
      });
      return bytes;
    },

    show(region, level, content, previous, signal) {
      if (signal.aborted) return Promise.reject(new EngineError(`stream: the swap of region ${region} was given up`));
      checkContent(content, `stream: region ${region} level ${level}`);
      if (placements.has(region) !== previous >= 0) fail(`stream: region ${region} draws ${placements.has(region) ? 'a level' : 'nothing'} here, not level ${previous}`);
      // A scale per axis is baked into the mesh first, in slices; content without one is queued at once.
      const queue = (c: StreamLevelContent): Promise<void> => {
        if (signal.aborted) return Promise.reject(new EngineError(`stream: the swap of region ${region} was given up`));
        return enqueue(newStep('show', region, level, previous, signal, c));
      };
      if (!needsBake(content)) return queue(content);
      return bakeScaledStatics(content, options.budgetMs ?? 4, signal).then(queue, (e: unknown) => {
        throw signal.aborted ? new EngineError(`stream: the swap of region ${region} was given up`) : e;
      });
    },

    hide(region, level, signal) {
      if (!placements.has(region)) return Promise.resolve();
      if (signal.aborted) return Promise.reject(new EngineError(`stream: the release of region ${region} was given up`));
      return enqueue(newStep('hide', region, level, level, signal, undefined));
    },

    releaseRetained() {
      const l = editor.published;
      for (const i of retained.meshes) if (!l.meshes[i]) retained.meshes.delete(i);
      for (const i of retained.materials) if (!l.materials[i]) retained.materials.delete(i);
      for (const i of retained.textures) if (!l.textures[i]) retained.textures.delete(i);
      // All together: a retained mesh holds its retained materials, and they their textures. The ledger refuses the
      // edit while anything else refers to one, and a dynamic instance still using one fails it at the head of the queue.
      const meshes = [...retained.meshes], materials = [...retained.materials], textures = [...retained.textures];
      if (meshes.length + materials.length + textures.length === 0) return Promise.resolve(0);
      const edit = editor.edit();
      try {
        edit.release({ meshes, materials, textures });
      } catch (e) {
        edit.abort();
        return Promise.reject(e);
      }
      return edit.commit().then(
        (report) => {
          for (const i of report.released.meshes) retained.meshes.delete(i);
          for (const i of report.released.materials) retained.materials.delete(i);
          for (const i of report.released.textures) retained.textures.delete(i);
          forget(report);
          return report.released.meshes.length + report.released.materials.length + report.released.textures.length;
        },
        (error) => {
          if (edit.state === 'failed') edit.abort();
          throw error;
        },
      );
    },
  };
}

/** The maps whose second UV set a level can lose: packs kept neither before 0.9.0, so the region looks as it did. */
const SECOND_UV_DROPS: ReadonlySet<string> = new Set(['occlusion', 'bump']);

/**
 * `c` without the separate occlusion and height maps that read TEXCOORD_1, and without the second UV stream of a mesh
 * nothing then reads it on: an edit adds no mesh with a stream of its own, so the region would never show.
 */
function withoutSecondUvMaps(c: StreamLevelContent, warned: Set<string>): StreamLevelContent {
  const dropped = new Set<number>();
  const materials = c.materials.map((m, i) => {
    const slots = m.secondaryUv;
    // With another slot on the second set the mesh needs its stream all the same.
    if (slots === undefined || slots.length === 0 || !slots.every((s) => SECOND_UV_DROPS.has(s))) return m;
    dropped.add(i);
    if (!warned.has(m.name ?? '')) {
      warned.add(m.name ?? '');
      console.warn(`[zorza] stream: material '${m.name}' is drawn without its ${slots.join(' and ')} map, which reads TEXCOORD_1, as an edit adds no mesh with a second UV set; put the map on TEXCOORD_0, or give the model to createScene`);
    }
    return { ...m, ...Object.fromEntries(slots.map((s) => [s, undefined])), secondaryUv: undefined };
  });
  if (dropped.size === 0) return c;
  const meshes = c.meshes.map((mesh) => {
    if (mesh.secondaryUv === undefined || !mesh.submeshes.some((s) => dropped.has(s.material))) return mesh;
    if (mesh.submeshes.some((s) => materials[s.material]?.secondaryUv?.length)) return mesh;
    const { secondaryUv: _, ...rest } = mesh;
    return rest;
  });
  return { ...c, materials, meshes };
}

/** A swap or release the streamer asked for, staged in the next batch. */
interface Step {
  readonly kind: 'show' | 'hide';
  readonly region: number;
  readonly level: number;
  readonly previous: number;
  readonly signal: AbortSignal;
  readonly content: StreamLevelContent | undefined;
  resolve(): void;
  reject(e: unknown): void;
  onAbort(): void;
  /** beforeRelease was called for the level it replaces (once, however often it is staged). */
  releaseStaged: boolean;
  group?: number;
  textureIndex?: number[];
  /** Shared keys this step's level adds. */
  keys?: string[];
  placement?: StreamPlacement;
}

interface Batch {
  readonly edit: SceneEdit;
  readonly steps: readonly Step[];
  /** Aborted because one of its steps was given up: the others go again. */
  restage: boolean;
}

function newStep(kind: 'show' | 'hide', region: number, level: number, previous: number, signal: AbortSignal, content: StreamLevelContent | undefined): Step {
  return { kind, region, level, previous, signal, content, resolve: () => {}, reject: () => {}, onAbort: () => {}, releaseStaged: false };
}

function abandoned(s: Step): Error {
  return new EngineError(`stream: the ${s.kind === 'show' ? 'swap' : 'release'} of region ${s.region} was given up`);
}

function checkContent(c: StreamLevelContent, where: string): void {
  if (c === null || typeof c !== 'object') fail(`${where}: expected the level's content`);
  for (const k of ['textures', 'materials', 'meshes', 'statics'] as const) if (!Array.isArray(c[k])) fail(`${where}: ${k} must be an array`);
  if (c.textureKeys !== undefined && (!Array.isArray(c.textureKeys) || c.textureKeys.length !== c.textures.length)) {
    fail(`${where}: textureKeys must hold one key (or null) per texture`);
  }
  if (c.textureBytes !== undefined && (!Array.isArray(c.textureBytes) || c.textureBytes.length !== c.textures.length || !c.textureBytes.every((b) => b >= 0 && b < Infinity))) {
    fail(`${where}: textureBytes must hold a byte count per texture`);
  }
}

function range(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => first + i);
}
