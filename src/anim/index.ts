// Public surface of the animation system (ARCHITECTURE §3: src/anim).
//
//   skeleton   createSkeleton(pack.skeleton(i)), joint lookup, masks
//   clips      createClip(skeleton, pack.clip(i) | pack.reducedClip(i)), sampleClip with cursors,
//              clipMask (the joints a clip moves, as a layer mask)
//   poses      SoA local poses; blend, accumulate, additive delta/apply
//   graph      compileGraph(desc, skeleton, clips): layered state machines and blend trees
//   world      createAnimWorld(): instances, batched update, procedural layers, joint output
//   nodes      modelNodes(pack, model), nodeJoint(nodes, name | id): a packed model's selected nodes as joints
//   compress   compressClip(...): the packer's keyframe reduction and quantisation
//   material   createMaterialTracks(pack.clip(i), materials), sampleMaterialTracks(tracks, time, scene): a clip's
//              texture transform tracks (KHR_animation_pointer) written through Scene.setTextureTransform

export * from './skeleton.ts';
export * from './pose.ts';
export * from './clip.ts';
export { loadModelAnimations } from './load-model.ts';
export { modelNodes, nodeJoint, type ModelNodes } from './model-nodes.ts';
export * from './skinning.ts';
export {
  EVENT_CLIP, EVENT_STATE_ENTER, EVENT_STATE_EXIT, createEventQueue, clearEvents, pushEvent as pushAnimEvent, type AnimEventQueue,
} from './events.ts';
export * from './graph.ts';
export * from './ik.ts';
export * from './look-at.ts';
export * from './springs.ts';
export * from './world.ts';
export {
  createMaterialTracks, sampleMaterialTracks, PATH_TEXTURE_OFFSET, PATH_TEXTURE_ROTATION, PATH_TEXTURE_SCALE,
  type MaterialTracks, type TextureTransformSink,
} from './material-tracks.ts';
export { shortestArc, rotateJointModel, refreshJoint, chainPath, worldToModel, modelToWorld } from './rig.ts';
