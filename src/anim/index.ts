// Public surface of the animation system (ARCHITECTURE §3: src/anim).
//
//   skeleton   createSkeleton(pack.skeleton(i)), joint lookup, masks
//   clips      createClip(skeleton, pack.clip(i) | pack.reducedClip(i)), sampleClip with cursors,
//              clipMask (the joints a clip moves, as a layer mask)
//   poses      SoA local poses; blend, accumulate, additive delta/apply
//   graph      compileGraph(desc, skeleton, clips): layered state machines and blend trees
//   world      createAnimWorld(): instances, batched update, procedural layers, joint output
//   compress   compressClip(...): the packer's keyframe reduction and quantisation

export * from './skeleton.ts';
export * from './pose.ts';
export * from './clip.ts';
export * from './skinning.ts';
export * from './events.ts';
export * from './graph.ts';
export * from './ik.ts';
export * from './look-at.ts';
export * from './springs.ts';
export * from './world.ts';
export { shortestArc, rotateJointModel, refreshJoint, chainPath, worldToModel, modelToWorld } from './rig.ts';
