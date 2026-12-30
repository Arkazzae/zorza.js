// Scene edits' engine half (RFC 22): the editor of a scene created with SceneOptions.editable and the queue that
// publishes edits in commit order. engine.ts loads this module with a dynamic import when the first editable scene is
// created, so a scene that edits nothing loads none of the editor, the ledger, the description checks or the backends'
// appliers (tools/check-architecture.ts LAZY).

import { EngineError } from './core/assert.ts';
import type { PreparedEdit, RenderBackend, SceneCore } from './render/backend.ts';
import type { GlBackend } from './render/gl/renderer.ts';
import type { WebGpuBackend } from './render/webgpu-backend.ts';
import type { SceneContent } from './scene-contract/content-types.ts';
import { forgetReleasedItems } from './render/edit-dynamic.ts';
import { editDescChecks } from './render/edit-checks.ts';
import { heldTextureConflict } from './render/view-edits.ts';
import type { MaterialEntry, Material } from './scene/material-object.ts';
import { indexByName, type NamedObjects } from './scene/instance-transform.ts';
import { ledgerFromContent } from './scene/edit-ledger.ts';
import { countDynamicReferences } from './scene/edit-references.ts';
import { createSceneEditor, type EditApplier, type EditQueue, type SceneEditor } from './scene/edits.ts';

export { createEditQueue, publishEdits } from './scene/edits.ts';

/**
 * The editor of a scene created with SceneOptions.editable: the engine's queue, the backend's prepare, publish and
 * discard for this scene, and the game's references counted from its dynamic set (the statics a renderer spawned
 * there are the ledger's, not the game's).
 */
export function createEditor(backend: RenderBackend, internal: SceneCore, content: SceneContent, queue: EditQueue): SceneEditor {
  const applier: EditApplier<PreparedEdit> = {
    prepare: async (plan) => {
      if (!internal.dynamic.clusterDraws &&
          (plan.addMeshes.descs.some(m => m.clusterLod) || plan.replaceMeshes.some(r => r.desc.clusterLod))) {
        internal.dynamic.clusterDraws = new (await import('./render/cluster-draws.ts')).ClusterDraws([]);
      }
      internal.dynamic.clusterDraws?.stage(plan);
      return backend.prepareEdit(internal, plan);
    },
    publish: (prepared, plan) => {
      // The statics the edit places take released slots too: none keeps the record of a mesh the edit replaces.
      if (plan.replaceMeshes.length > 0) forgetReleasedItems(internal.dynamic);
      backend.publishEdit(internal, prepared, plan);
      internal.dynamic.clusterDraws?.publish(plan, internal.meshArena);
      // A released material's slot, or a released mesh's arena index and rows, may go to another, and a replaced mesh's
      // rows draw other vertices: no released instance slot keeps items drawn with them.
      if (plan.release.materials.length > 0 || plan.release.meshes.length > 0 || plan.replaceMeshes.length > 0) forgetReleasedItems(internal.dynamic);
    },
    // The game may have spawned instances or bound a texture while the edit prepared.
    conflict: (prepared, plan) => {
      const set = internal.dynamic, need = prepared.spawns ?? 0;
      return need > set.maxSlots - set.count + set.freeCount
        ? new EngineError(`scene edit: no instance slot for ${need} statics drawn as instances; raise SceneOptions.maxInstances`)
        : heldTextureConflict(plan, internal.textures);
    },
    discard: (prepared) => backend.discardEdit(prepared),
    uploadBytes: (prepared) => prepared.uploadBytes,
    slices: (prepared) => ({ count: prepared.slices ?? 1, longestMs: prepared.longestSliceMs ?? 0 }),
  };
  return createSceneEditor(queue, ledgerFromContent(content), applier, {
    // createScene's checks of each description, at the call that stages it.
    sceneCore: internal, checks: editDescChecks(internal),
    countLive: (meshes, materials) => {
      const map = internal.meshArena, slots = internal.materialSlot;
      if (map === undefined || slots === undefined) {
        countDynamicReferences(internal.dynamic, internal.dynamic.staticSlot, meshes, materials);
        return;
      }
      // The dynamic set names arena meshes and material slots; the ledger counts content meshes and materials
      // (SceneCore.meshArena, materialSlot).
      const byArena = new Uint32Array(internal.arena.submeshCount.length), bySlot = new Uint32Array(internal.materials.count);
      countDynamicReferences(internal.dynamic, internal.dynamic.staticSlot, byArena, bySlot);
      for (let c = 0; c < meshes.length && c < map.length; c++) if (map[c] >= 0) meshes[c] += byArena[map[c]];
      for (let c = 0; c < materials.length && c < slots.length; c++) if (slots[c] >= 0) materials[c] += bySlot[slots[c]];
    },
    textureSize: (index) => {
      const size = backend.textureSize(internal, index);
      return size === null ? null : { width: size[0], height: size[1] };
    },
    // An error of an edit published without a frame that no commit carries (a listener's): EngineOptions.onError,
    // else the console, as a problem found during a frame that must not throw there.
    onError: (error) => {
      const sink = backend.backend === 'webgpu' ? (backend as WebGpuBackend).gpu.onError : (backend as GlBackend).gl.onError;
      const message = error instanceof Error ? error.message : String(error);
      if (sink !== null) sink(message);
      else console.error('[zorza]', message);
    },
  });
}

/** Material access for an editable scene. Other scenes use the fixed list in material-object.ts. */
export function editableMaterials(
  core: () => SceneCore, editor: SceneEditor, map: readonly number[], Entry: typeof MaterialEntry,
): NamedObjects<Material> {
  // Edits append content indices and reuse renderer slots. Keep identity by content index, resolving each use afresh.
  const entries = new Map<number, MaterialEntry>();
  editor.onPublished(plan => {
    for (const index of plan.release.materials) entries.delete(index);
  });
  function read(i: number): MaterialEntry {
    let entry = entries.get(i);
    if (!entry) {
      entry = new Entry(core, i);
      entry.slot();
      entries.set(i, entry);
    }
    return entry;
  }
  function* iterate() {
    for (let i = 0; i < map.length; i++) if (map[i] >= 0) yield read(i);
  }
  return new Proxy(Object.create(null) as NamedObjects<Material>, {
    get(_, key) {
      if (key === Symbol.iterator) return iterate;
      if (typeof key !== 'string') return undefined;
      if (/^(0|[1-9]\d*)$/.test(key)) return read(Number(key));
      const names = core().materials.names;
      const live = map.map(slot => names[slot]);
      if ((key === 'then' || key === 'toJSON') && !live.includes(key)) return undefined;
      return read(indexByName(live, key, 'material'));
    },
  });
}
