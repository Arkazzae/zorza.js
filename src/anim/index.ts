// Public surface of the animation system (ARCHITECTURE §3: src/anim).
//
//   skeleton   createSkeleton(pack.skeleton(i)), joint lookup, masks
//   clips      createClip(skeleton, pack.clip(i) | pack.reducedClip(i)), sampleClip with cursors,
//              clipMask (the joints a clip moves, as a layer mask)
//   poses      SoA local poses; blend, accumulate, additive delta/apply
//   graph      compileGraph(desc, skeleton, clips): layered state machines and blend trees
//   world      createAnimWorld(): instances, batched update, procedural layers, joint output
//   throttle   createAnimThrottle(): fewer poses a second for instances small on screen (world.setInterval)
//   nodes      modelNodes(pack, model), nodeJoint(nodes, name | id): a packed model's selected nodes as joints
//   material   createMaterialTracks(pack.clip(i), materials), sampleMaterialTracks(tracks, time, scene): a clip's
//              texture transform tracks (KHR_animation_pointer) written through Material.setTextureTransform
//   property   loadAnimModel(pack, name, key, events), bindProperties(world, instance, model, targets): clips that move
//              material factors, lights, cameras and node visibility (KHR_animation_pointer), played like any clip

export {
  createMask, createSkeleton, findJoint, invertRows, isAncestorOrSelf, jointIndex, mulRows, rowsToQuat, trsToRows,
  type MaskEntry, type Skeleton, type SkeletonInput,
} from './skeleton.ts';
export {
  POSE_FLOATS_PER_JOINT, accumulatePose, accumulatePoseAt, additiveDelta, applyAdditive, applyAdditiveAt, blendPose,
  blendPoseAt, copyPose, createPose, createPoseIn, normalizePose, poseDistance, restPose, type Pose,
} from './pose.ts';
export {
  ENCODING_REDUCED, ENCODING_SAMPLED, INTERP_CUBIC, INTERP_LINEAR, INTERP_STEP, PATH_MATERIAL_FIRST, PATH_ROTATION,
  PATH_SCALE, PATH_TRANSLATION, PATH_WEIGHTS, clipMask, createClip, createCursors, createReducedClip, createSampledClip,
  decodeKey, sampleClip, sampleClipAt, sampleJointChannel, sampleJointChannelAt, seekF32, seekU16, type AnimClip, type ClipOptions,
} from './clip.ts';
export { loadModelAnimations } from './load-model.ts';
export { modelNodes, nodeJoint, type ModelNodes } from './model-nodes.ts';
export { computeModel, computeModelRange, writeSkin, writeSkinChanged } from './skinning.ts';
export {
  EVENT_CLIP, EVENT_STATE_ENTER, EVENT_STATE_EXIT, createEventQueue, clearEvents, pushEvent as pushAnimEvent, type AnimEventQueue,
} from './events.ts';
export {
  EASE_IN, EASE_IN_OUT, EASE_LINEAR, EASE_OUT, EASE_SMOOTH, FROM_NONE, FROM_SNAPSHOT, PARAM_BOOL, PARAM_FLOAT,
  PARAM_TRIGGER, advanceGraph, advanceGraphStep, blendGraph, compileGraph, createGraphInstance, crossfade, layerPhase,
  sampleGraph, startCrossfade, type AnimGraph, type Blend1dDesc, type Blend2dDesc,
  type BlendDesc, type ClipMotionDesc,
  type ClipSet, type ConditionDesc, type Easing, type EventDesc, type GraphDesc, type GraphInstance, type GraphLayer, type GraphLeaf,
  type GraphState, type GraphTransition, type LayerDesc, type LayerRuntime, type MotionDesc, type ParamDesc,
  type ParamType, type RootMotionDesc, type StateDesc, type TransitionDesc,
} from './graph.ts';
export { createTwoBoneIK, solveTwoBoneIK, type TwoBoneIK, type TwoBoneIKDesc } from './ik.ts';
export { createLookAt, solveLookAt, type LookAt, type LookAtDesc } from './look-at.ts';
export {
  applySpringChain, createSpringChain, resetSpringChain, stepSpringChain, type SpringChain, type SpringChainDesc,
  type SpringColliderDesc,
} from './springs.ts';
export {
  createAnimWorld, type AnimInstance, type AnimInstanceOptions, type AnimStats, type AnimTimings, type AnimWorld,
  type AnimWorldOptions, type JointSink,
} from './world.ts';
export { createAnimThrottle, type AnimThrottle, type AnimThrottleOptions, type AnimThrottleStep, type AnimThrottleTarget, type AnimThrottleView } from './throttle.ts';
export {
  createMaterialTracks, sampleMaterialTracks, PATH_TEXTURE_OFFSET, PATH_TEXTURE_ROTATION, PATH_TEXTURE_SCALE,
  type MaterialTracks, type TextureTransformSink,
} from './material-tracks.ts';
export { loadAnimModel } from './model-anim.ts';
export { createAnimPlayers, type AnimModel, type AnimPlayer, type AnimPlayers } from './player.ts';
export {
  bindProperties, type AnimProperty, type PropertyBinding, type PropertyCamera, type PropertyLight, type PropertyMaterial,
  type PropertyTargets,
} from './property-tracks.ts';
export { shortestArc, rotateJointModel, refreshJoint, chainPath, worldToModel, modelToWorld } from './rig.ts';
