// The editors of editable scenes (RFC 22), by scene, for what drives their edits besides Scene.edit: world streaming's
// scene target (stream-scene.ts). The engine registers a scene's editor when it creates the scene; not part of the
// package's surface.

import type { SceneEditor } from './edits.ts';

export const sceneEditors = new WeakMap<object, SceneEditor>();
