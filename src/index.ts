// Package entry of `zorzajs` (package.json "exports" ".", ARCHITECTURE §10):
// what a game imports as `from 'zorzajs'`. The renderer's surface comes from
// engine.ts unchanged; the pack reader, EngineError and the orbit camera are
// added so a game needs one import for a first scene, with the helpers that tie a
// simulation to it (body bindings, the follow camera, the update sequence), the mesh hit record
// of Scene.pick, the world pose of a selected model node, the types of Scene.edit (RFC 22) and
// the world streamer with its target on an editable scene (RFC 24). Animation, audio, input,
// physics, math and meshes built in code have entries of their own
// (zorzajs/anim, zorzajs/audio, zorzajs/input, zorzajs/physics, zorzajs/core,
// zorzajs/geometry) because they run without the renderer; engine.ts also
// exports the last as the namespace `geometry`, with createModel and buildMesh.
//
// Only re-exports: nothing here runs at module load, so the bundler drops
// whatever a game does not import (package.json "sideEffects": false).

export * from './engine.ts';
export { createApp3D, type App3D, type AppObject3D, type AppOptions3D } from './app.ts';
export { EngineError } from './core/assert.ts';
export { createRenderLoop } from './core/render-loop.ts';
export { parseRgbe, type RgbeImage } from './asset/rgbe.ts';
export type { MaterialGlass, MaterialImpostor, MaterialSpecular, SecondaryUvSlot } from './scene-contract/content-types.ts';
export {
  Pack, PackError, authoredCameras, fetchPackStream, openPack, openPackStream, packLevel, placeModel, placeSharedModel,
  type TocAuthoredCamera, type TocAuthoredExtras, type TocAuthoredLight, type TocAuthoredNode, type TocAuthoredScene,
  type ClipData, type ClipTarget, type OpenPackOptions, type PackContent, type PackContentOptions, type PackedVolumeDensity, type PackLevel, type PackLines, type PackPlacement, type ReducedClipData,
  type SkeletonData, type StreamPackOptions, type TextureCompression,
} from './asset/pack-reader.ts';
export { addAuthoredModel, type AuthoredModel, type AuthoredNode } from './asset/authored-visibility.ts';
export { loadModel, type LoadModelOptions, type ModelSceneContent, type ModelStaticDesc } from './asset/load-model.ts';
export type { LoadedModel, ModelEvent } from './asset/loaded-model.ts';
export { createOrbit, type Orbit, type OrbitOptions } from './scene/orbit.ts';
export type { PointerClaim } from './scene/pointer-claim.ts';
export { createBodyBindings, type BodyBindings, type BodyPoseTarget } from './scene/body-bindings.ts';
export {
  createFollowCamera, resetFollowCamera, updateFollowCamera, type FollowCamera, type FollowCameraOptions, type ObstructionQuery,
} from './scene/follow-camera.ts';
export { createSimulationUpdate, type SimulatedWorld, type SimulationUpdateOptions } from './scene/simulation-update.ts';
export type { MeshHit } from './scene/mesh-picking.ts';
export { createMeshHit, resetMeshHit, createPrimitiveHit, resetPrimitiveHit } from './scene/instance-transform.ts';
export type { PickViewport, PrimitiveHit } from './scene/primitive-picking.ts';
export type { HookAttributeDesc, HookDesc, HookParamType } from './render/hooks.ts';
export type { ShaderDesc } from './render/material-shaders.ts';
export type { ScreenHookDesc } from './render/screen-hooks.ts';
export type { ScreenPassDesc, ScreenPassFormat, ScreenPassOutput, ScreenStage } from './render/hook-core.ts';
export type { InstanceFieldDesc, InstanceFieldsDesc } from './render/instance-fields.ts';
export { nodeWorldPose, type NodePlacementSource, type NodePoseSource } from './scene/model-nodes.ts';
export type {
  AddOptions, Instance, InstanceEventType, InstancePointerEvent, InstancePointerListener, Params, Position, Quaternion, Rotation, Scale, Tint, UserValues,
  UvPair, WorldPosition,
} from './scene/instance.ts';
export type {
  GroupOptions, Linkable, LinkOptions, NodePosition, NodeQuaternion, NodeRotation, NodeScale, NodeWorldPosition, SceneNode, Taggable, TagQuery, Tags,
} from './engine.ts';
export { addMany, type Many } from './scene/many.ts';
export type { CommitOptions, EditAddOptions, EditReport, EditState, SceneEdit } from './scene/edits.ts';
export type { EditIndices, EditMeshDesc, EditStaticDesc, EditTextureDesc } from './scene-contract/edit-plan.ts';
export {
  createWorldStreamer, distancePolicy, heightPolicy, type HeightThresholds, type StreamOptions, type StreamPolicy, type StreamRegionDesc,
  type StreamRegionView, type StreamSource, type StreamStats, type StreamTarget, type WorldStreamer,
} from './scene/streaming.ts';
export { createSceneStreamTarget } from './scene/stream-scene.ts';
export { joinLevels } from './scene/join-levels.ts';
export type { EditStreamTarget, EditStreamTargetOptions, StreamLevelContent, StreamPlacement } from './scene/stream-edits.ts';
export { createLabels, type Label3D as Label, type Labels3D as Labels, type LabelOptions, type LabelTarget } from './ui/labels-3d.ts';
export type { LabelPosition, LabelsOptions } from './ui/labels.ts';
export {
  checkBackendSupport, type Backend, type BackendFailure, type BackendPreference, type BackendSupport,
  type WebGL2Status, type WebGL2Support,
} from './gpu/backend.ts';
export type { Caps } from './gpu/caps.ts';
export type { GpuOptions } from './gpu/gpu.ts';
export type {
  AlphaMode, DirectionalShadow, IndexFormat, LightmapPlacement, LightOptions, LocalLight, MaterialClearcoat, MaterialSheen, MaterialDiffuseRoughness, MaterialIridescence, MaterialAnisotropy, MaterialOcclusion, MaterialBump,
  TextureOptions, VertexAttributeDesc, VertexLayoutName, ViewTargetSize,
} from './scene-contract/content-types.ts';
export type { ViewDesc, ViewPlan } from './scene-contract/views.ts';
export type { TextureRegion, TextureSourceLayout } from './scene/edit-ledger.ts';
export type { MeshRanges } from './asset/mesh-builder.ts';
export type { VertexAttributeInput } from './asset/vertex-attributes.ts';
export type { ParticleStats } from './render/stats.ts';
export { createWater, type Water, type WaterOptions } from './render/water.ts';
export { createAtmosphere, type Atmosphere, type AtmosphereFront, type AtmosphereOptions } from './render/atmosphere.ts';
