// Package entry of `zorzajs` (package.json "exports" ".", ARCHITECTURE §10):
// what a game imports as `from 'zorzajs'`. The renderer's surface comes from
// engine.ts unchanged; the pack reader, EngineError and the orbit camera are
// added so a game needs one import for a first scene, with the helpers that tie a
// simulation to it (body bindings, the follow camera, the update sequence), the mesh hit record
// of Scene.pick and the world pose of a selected model node. Animation, audio, input,
// physics, math and meshes built in code have entries of their own
// (zorzajs/anim, zorzajs/audio, zorzajs/input, zorzajs/physics, zorzajs/core,
// zorzajs/geometry) because they run without the renderer; engine.ts also
// exports the last as the namespace `geometry`, with createModel and buildMesh.
//
// Only re-exports: nothing here runs at module load, so the bundler drops
// whatever a game does not import (package.json "sideEffects": false).

export * from './engine.ts';
export { EngineError } from './core/assert.ts';
export { parseRgbe, type RgbeImage } from './asset/rgbe.ts';
export type { MaterialGlass, MaterialSpecular, SecondaryUvSlot } from './render/content-types.ts';
export {
  Pack, PackError, fetchPackStream, openPack, openPackStream, packLevel, placeModel,
  type ClipData, type ClipTarget, type OpenPackOptions, type PackContent, type PackContentOptions, type PackLevel, type PackLines, type PackPlacement, type ReducedClipData,
  type SkeletonData, type StreamPackOptions, type TextureCompression,
} from './asset/pack-reader.ts';
export {
  applyOrbit, attachOrbit, createOrbit, focusOrbit, stopOrbit, updateOrbit, type Orbit, type OrbitOptions,
} from './scene/orbit.ts';
export { createBodyBindings, type BodyBindings, type BodyPoseTarget } from './scene/body-bindings.ts';
export {
  createFollowCamera, resetFollowCamera, updateFollowCamera, type FollowCamera, type FollowCameraOptions, type ObstructionQuery,
} from './scene/follow-camera.ts';
export { createSimulationUpdate, type SimulatedWorld, type SimulationUpdateOptions } from './scene/simulation-update.ts';
export { createMeshHit, resetMeshHit, type MeshHit, type PickOptions } from './scene/mesh-picking.ts';
export { createPrimitiveHit, resetPrimitiveHit, type PickViewport, type PrimitiveHit } from './scene/primitive-picking.ts';
export type { HookDesc, HookParamType } from './render/hooks.ts';
export type { ScreenHookDesc } from './render/screen-hooks.ts';
export type { InstanceFieldDesc, InstanceFieldsDesc } from './render/instance-fields.ts';
export { nodeWorldPose, type NodePlacementSource, type NodePoseSource } from './scene/model-nodes.ts';
