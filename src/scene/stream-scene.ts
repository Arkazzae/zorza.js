// World streaming's scene side on an engine scene (RFC 24): createEditStreamTarget (stream-edits.ts) on the editor of
// a scene created with SceneOptions.editable. Not exported from the package until both renderers apply the scene edits
// streaming stages (RFC 22's table); WebGPU does.

import { fail } from '../core/assert.ts';
import { sceneEditors } from './scene-editors.ts';
import { createEditStreamTarget, type EditStreamTarget, type EditStreamTargetOptions } from './stream-edits.ts';

/**
 * The target a world streamer (streaming.ts createWorldStreamer) shows and hides region levels through, each a batch
 * of scene edits published between frames. Pass `target.uploadBytes` as the streamer's source's uploadBytes. Throws
 * unless `scene` was created with SceneOptions.editable and is not destroyed.
 */
export function createSceneStreamTarget(scene: { readonly destroyed: boolean }, options?: EditStreamTargetOptions): EditStreamTarget {
  if (scene.destroyed) fail('createSceneStreamTarget: the scene was destroyed');
  const editor = sceneEditors.get(scene) ?? fail('createSceneStreamTarget: the scene was created without SceneOptions.editable');
  return createEditStreamTarget(editor, options);
}
