// Public entry point of the physics module (ARCHITECTURE §12).

export {
  World, Body, type BodyDef, type BodyEvent, type BodyType, type BodyVector, type BodyQuaternion, type BodyRotation, type ContactHit, type ContactVector, type ColliderDef, type WorldStats,
  PHASE_BROAD, PHASE_NARROW, PHASE_SOLVER, PHASE_POSITIONS, PHASE_EVENTS, PHASE_ISLANDS, PHASE_SLEEP, PHASE_COUNT, PHASE_NAMES,
} from './world.ts';
export { COUNT_NARROW, COUNT_CONSTRAINTS, COUNT_VISITS, COUNT_PASSES, COUNT_SIZE } from './solver.ts';
export { type WorldOptions, type WorldConfig } from './config.ts';
export { createWaterVolume, prepareWater, WaterVolume, type BoxWaterDef, type HeightfieldWaterDef, type PlaneWaterDef, type WaterDef, type WaterProperties, type WaterSample, type WavesWaterDef } from './water.ts';
export { type GerstnerWave } from './water-surface.ts';
export {
  Shape, sphereShape, boxShape, capsuleShape, cylinderShape, convexHull, hullFromData, halfSpace, compound,
  SHAPE_SPHERE, SHAPE_CAPSULE, SHAPE_BOX, SHAPE_CYLINDER, SHAPE_HULL, SHAPE_PLANE, SHAPE_MESH, SHAPE_HEIGHTFIELD, SHAPE_COMPOUND,
  type CompoundChild, type ColliderMaterial, type CombineRule, type ShapeKind,
} from './shapes.ts';
export { buildHull, type HullData } from './hull-builder.ts';
export { type MeshData } from './mesh.ts';
export { heightfield, triangleMesh, type MeshOptions } from './mesh-builder.ts';
export { type HeightfieldData } from './heightfield.ts';
export {
  BODY_STATIC, BODY_KINEMATIC, BODY_DYNAMIC, LOCK_TX, LOCK_TY, LOCK_TZ, LOCK_RX, LOCK_RY, LOCK_RZ,
} from './store.ts';
export {
  EventQueue, EVENT_CONTACT_BEGIN, EVENT_CONTACT_PERSIST, EVENT_CONTACT_END, EVENT_SENSOR_ENTER, EVENT_SENSOR_EXIT, EVENT_JOINT_BREAK,
  EVENT_WATER_ENTER, EVENT_WATER_EXIT,
} from './events.ts';
export { createJoint, Joint, prepareJoints, type JointDef, type JointType } from './joints.ts';
export {
  QueryFilter, RayHit, ShapeHit, PointHit, rayCastCollider,
  type QueryFilterOptions, type RayCastOptions, type ShapeCastOptions, type ClosestPointOptions, type OverlapShapeOptions, type OverlapAabbOptions,
} from './queries.ts';
export { debugDraw, DEBUG_SHAPES, DEBUG_AABBS, DEBUG_CONTACTS, DEBUG_JOINTS, DEBUG_COLORS } from './debug-draw.ts';
export { stack, pyramid, chain, ragdoll, rotationFromTo, axisAngle, type ChainOptions, type Ragdoll } from './builders.ts';
export { CharacterController, type CharacterOptions } from './character.ts';
export { cameraObstruction, type CameraObstructionOptions } from './camera-obstruction.ts';
