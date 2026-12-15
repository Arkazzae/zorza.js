# Runtime exports

Importable JavaScript values by package entry. For signatures and types, see the [API reference](api-reference.md).

Regenerate this index with `node test/tools/api-runtime-index.ts --write`.

## `zorzajs`

- `ALL_VISIBILITY`, `ANCHOR_FIELDS`, `A_DEPTH`, `A_VISIBLE`, `A_X`, `A_Y`, `CANVAS`, `DEFAULT_MAX_INSTANCES`
- `DEFAULT_VISIBILITY`, `EngineError`, `MAX_ATTACH_DEPTH`, `Pack`, `PackError`, `addWorldAnchor`, `anchorOffset`, `applyAnchorElements`
- `applyOrbit`, `attachOrbit`, `bindAnchorElement`, `buildMesh`, `buildMeshes`, `checkBackendSupport`, `checkSupport`, `createAnchorElements`
- `createAnchors`, `createAtmosphere`, `createBodyBindings`, `createEngine`, `createFollowCamera`, `createMeshHit`, `createModel`, `createOrbit`
- `createPostSettings`, `createPrimitiveHit`, `createSceneStreamTarget`, `createSimulationUpdate`, `createWaterScreen`, `createWorldStreamer`, `distancePolicy`, `fetchPackStream`
- `focusOrbit`, `frameBounds`, `generateLut`, `geometry`, `heightPolicy`, `impostorQuad`, `isAnchorAlive`, `isWebGPUAvailable`
- `lookAt`, `lutFromImage`, `lutFromStrip`, `neutralLut`, `neutralStrip`, `nodeWorldPose`, `normalMapFromHeight`, `openPack`
- `openPackStream`, `packLevel`, `parseRgbe`, `placeModel`, `projectAnchors2D`, `rebindAnchorElement`, `removeAnchor`, `resetFollowCamera`
- `resetMeshHit`, `resetPrimitiveHit`, `sceneColorForDisplay`, `setAnchorPosition`, `spriteCell`, `stopOrbit`, `toOutputPixels`, `updateCamera`
- `updateFollowCamera`, `updateOrbit`, `viewAt`, `writeScale`

## `zorzajs/2d`

- `Camera2D`, `checkBackendSupport`, `createEngine2D`, `createPointerEvents2D`, `loadSpriteTools2D`

## `zorzajs/anim`

- `EASE_IN`, `EASE_IN_OUT`, `EASE_LINEAR`, `EASE_OUT`, `EASE_SMOOTH`, `ENCODING_REDUCED`, `ENCODING_SAMPLED`, `EVENT_CLIP`
- `EVENT_STATE_ENTER`, `EVENT_STATE_EXIT`, `FROM_NONE`, `FROM_SNAPSHOT`, `INTERP_CUBIC`, `INTERP_LINEAR`, `INTERP_STEP`, `PARAM_BOOL`
- `PARAM_FLOAT`, `PARAM_TRIGGER`, `PATH_MATERIAL_FIRST`, `PATH_ROTATION`, `PATH_SCALE`, `PATH_TEXTURE_OFFSET`, `PATH_TEXTURE_ROTATION`, `PATH_TEXTURE_SCALE`
- `PATH_TRANSLATION`, `PATH_WEIGHTS`, `POSE_FLOATS_PER_JOINT`, `accumulatePose`, `accumulatePoseAt`, `additiveDelta`, `advanceGraph`, `advanceGraphStep`
- `applyAdditive`, `applyAdditiveAt`, `applySpringChain`, `blendGraph`, `blendPose`, `blendPoseAt`, `chainPath`, `clearEvents`
- `clipMask`, `compileGraph`, `computeModel`, `computeModelRange`, `copyPose`, `createAnimWorld`, `createClip`, `createCursors`
- `createEventQueue`, `createGraphInstance`, `createLookAt`, `createMask`, `createMaterialTracks`, `createPose`, `createPoseIn`, `createReducedClip`
- `createSampledClip`, `createSkeleton`, `createSpringChain`, `createTwoBoneIK`, `crossfade`, `decodeKey`, `findJoint`, `invertRows`
- `isAncestorOrSelf`, `jointIndex`, `layerPhase`, `loadModelAnimations`, `modelNodes`, `modelToWorld`, `mulRows`, `nodeJoint`
- `normalizePose`, `poseDistance`, `pushAnimEvent`, `refreshJoint`, `resetSpringChain`, `restPose`, `rotateJointModel`, `rowsToQuat`
- `sampleClip`, `sampleClipAt`, `sampleGraph`, `sampleJointChannel`, `sampleJointChannelAt`, `sampleMaterialTracks`, `seekF32`, `seekU16`
- `shortestArc`, `solveLookAt`, `solveTwoBoneIK`, `startCrossfade`, `stepSpringChain`, `trsToRows`, `worldToModel`, `writeSkin`
- `writeSkinChanged`

## `zorzajs/asset`

- `Pack`, `PackError`, `chooseTextureVariant`, `fetchPackStream`, `openPack`, `openPackStream`, `packLevel`, `placeModel`
- `reducedToSampled`

## `zorzajs/audio`

- `AudioEngine`, `AudioEvents`, `DialogueSystem`, `EVENT_NAMES`, `EV_ENDED`, `EV_ERROR`, `EV_EXPIRED`, `EV_REAL`
- `EV_REFUSED`, `EV_STALLED`, `EV_STATE`, `EV_STOLEN`, `EV_STOPPED`, `EV_UNLOCKED`, `EV_VIRTUAL`, `FORMAT_MIME`
- `MusicPlayer`, `REVERB_PRESETS`, `ZorzaAudio`, `computeRms`, `createAudio`, `dbToGain`, `entryToDef`, `envelopeFromData`
- `formatFromUrl`, `gainToDb`, `generateImpulse`, `mouthOpen`, `parseClipName`, `parseSprite`, `sampleEnvelope`, `scanLibrary`
- `sniffFormat`

## `zorzajs/core`

- `EngineError`, `Stepper`, `aabb`, `color`, `mat34`, `mat4`, `quat`, `ray`
- `scalar`, `vec2`, `vec3`, `vec4`

## `zorzajs/geometry`

- `box`, `buildMesh`, `buildMeshes`, `capsule`, `catmullRomCurve`, `circle`, `cone`, `createModel`
- `createTessellationController`, `cubicBezierCurve`, `cylinder`, `dodecahedron`, `extrude`, `icosahedron`, `lathe`, `octahedron`
- `outline`, `path`, `plane`, `polyhedron`, `quadraticBezierCurve`, `ring`, `shape`, `sphere`
- `tessellate`, `tetrahedron`, `torus`, `torusKnot`, `tube`

## `zorzajs/gi`

- `createDiffuseGi`, `createDynamicDiffuseGi`, `createWorkerDiffuseGi`, `createWorkerDynamicDiffuseGi`

## `zorzajs/gi/worker`

- `serveDiffuseGi`

## `zorzajs/input`

- `ACTION_AXIS`, `ACTION_AXIS2`, `ACTION_BUTTON`, `CLAIM_ALL`, `CLAIM_GAMEPAD`, `CLAIM_KEYBOARD`, `CLAIM_POINTER`, `CLASS_GAMEPAD`
- `CLASS_KEYBOARD`, `CLASS_POINTER`, `CLASS_TOUCH`, `CONTROL_COUNT`, `CONTROL_PRESSED`, `CONTROL_RELEASED`, `CTRL_KEY_BASE`, `CTRL_MOUSE_BASE`
- `CTRL_MOUSE_X`, `CTRL_MOUSE_Y`, `CTRL_PAD_BASE`, `CTRL_POINTER`, `CTRL_TOUCH_BASE`, `CTRL_WHEEL_DOWN`, `CTRL_WHEEL_LEFT`, `CTRL_WHEEL_RIGHT`
- `CTRL_WHEEL_UP`, `CTRL_WHEEL_X`, `CTRL_WHEEL_Y`, `DEFAULT_UI_SELECTOR`, `DRAG_DRAGGING`, `DRAG_IDLE`, `DRAG_PRESSED`, `EDGE_DOUBLE_TAP`
- `EDGE_LONG_PRESS`, `EDGE_PRESSED`, `EDGE_RELEASED`, `EDGE_TAP`, `EV_BLUR`, `EV_CONTEXT_MENU`, `EV_FOCUS`, `EV_KEY_DOWN`
- `EV_KEY_UP`, `EV_LOCK_CHANGE`, `EV_LOCK_ERROR`, `EV_PTR_CANCEL`, `EV_PTR_DOWN`, `EV_PTR_LEAVE`, `EV_PTR_MOVE`, `EV_PTR_SAMPLE`
- `EV_PTR_UP`, `EV_RESIZE`, `EV_TEXT_FOCUS`, `EV_VISIBILITY`, `EV_WHEEL`, `GESTURE_KEY_DOWN`, `GESTURE_POINTER_DOWN`, `GESTURE_POINTER_UP`
- `InputScript`, `KEY_ALT`, `KEY_CAPACITY`, `KEY_CODES`, `KEY_CONTROL`, `KEY_META`, `KEY_SHIFT`, `Key`
- `LOCK_ERR_BLOCKED`, `LOCK_ERR_NONE`, `LOCK_ERR_NOT_SUPPORTED`, `LOCK_ERR_OTHER`, `LOCK_ERR_SECURITY`, `LOCK_ERR_UNAVAILABLE`, `LOOK_DRAG`, `LOOK_MOUSE`
- `LOOK_STICK`, `LOOK_TOUCH`, `MASK_ALL_POINTERS`, `MASK_MOUSE`, `MASK_PEN`, `MASK_TOUCH`, `MAX_PADS`, `MOD_ALT`
- `MOD_CTRL`, `MOD_KNOWN`, `MOD_META`, `MOD_SHIFT`, `MOUSE_BACK`, `MOUSE_BUTTONS`, `MOUSE_FORWARD`, `MOUSE_LEFT`
- `MOUSE_MIDDLE`, `MOUSE_RIGHT`, `OWNER_DRAG`, `OWNER_GESTURES`, `OWNER_LOOK`, `OWNER_NONE`, `OWNER_TOUCH_CONTROLS`, `OWNER_USER`
- `PAD_A`, `PAD_AXIS_NAMES`, `PAD_AXIS_SLOTS`, `PAD_B`, `PAD_BUTTON_NAMES`, `PAD_BUTTON_SLOTS`, `PAD_CONTROL_STRIDE`, `PAD_DOWN`
- `PAD_HOME`, `PAD_LB`, `PAD_LEFT`, `PAD_LS`, `PAD_LT`, `PAD_LX`, `PAD_LY`, `PAD_RB`
- `PAD_RIGHT`, `PAD_RS`, `PAD_RT`, `PAD_RX`, `PAD_RY`, `PAD_SELECT`, `PAD_START`, `PAD_TOUCHPAD`
- `PAD_UP`, `PAD_X`, `PAD_Y`, `PAYLOAD`, `PICK_SHAPE_BOX`, `PICK_SHAPE_OBB`, `PICK_SHAPE_PLANE`, `PICK_SHAPE_SPHERE`
- `POINTER_FIELDS`, `POINTER_MOUSE`, `POINTER_PEN`, `POINTER_TOUCH`, `P_BUTTON`, `P_BUTTONS`, `P_HEIGHT`, `P_MODIFIERS`
- `P_MOVE_X`, `P_MOVE_Y`, `P_PRESSURE`, `P_PRIMARY`, `P_TILT_X`, `P_TILT_Y`, `P_TWIST`, `P_TYPE`
- `P_WIDTH`, `P_X`, `P_Y`, `SHAPE_STRIDE`, `TOUCH_BUTTON`, `TOUCH_CONTROL_SLOTS`, `TOUCH_STICK`, `WHEEL_LINE_PX`
- `WHEEL_NOTCH_PX`, `addBox`, `addObb`, `addPlane`, `addSphere`, `axialDeadZone`, `buttonsToMask`, `clearRecorder`
- `controlClass`, `createActionMap`, `createDrag`, `createGestures`, `createHit`, `createHover`, `createInput`, `createLook`
- `createPickList`, `createRecorder`, `createTouchControls`, `createTouchOverlay`, `defaultPadSettings`, `isModifierKey`, `isUiTarget`, `keyIndex`
- `keyIndexOrRegister`, `keyName`, `padAxisControl`, `padButtonControl`, `parseBinding`, `parseControl`, `partNames`, `pick`
- `pushInputEvent`, `radialDeadZone`, `rayFromCamera`, `rayFromCss`, `rayFromNdc`, `rayFromPointer`, `raycastBoxes`, `raycastObbs`
- `raycastPlanes`, `raycastSpheres`, `readSafeArea`, `recordingBytes`, `resetHit`, `setBox`, `setObb`, `setSphere`
- `virtualModifierOf`

## `zorzajs/materials`

- `matcap`, `rim`, `toon`

## `zorzajs/pack`

- `GlbError`, `PackError`, `buildPack`, `createPackWorkers`, `encodeJob`

## `zorzajs/pack/worker`

- `servePack`

## `zorzajs/package.json`

The package manifest is available as the `default` export of a JSON import.

## `zorzajs/physics`

- `BODY_DYNAMIC`, `BODY_KINEMATIC`, `BODY_STATIC`, `COUNT_CONSTRAINTS`, `COUNT_NARROW`, `COUNT_PASSES`, `COUNT_SIZE`, `COUNT_VISITS`
- `CharacterController`, `DEBUG_AABBS`, `DEBUG_COLORS`, `DEBUG_CONTACTS`, `DEBUG_JOINTS`, `DEBUG_SHAPES`, `EVENT_CONTACT_BEGIN`, `EVENT_CONTACT_END`
- `EVENT_CONTACT_PERSIST`, `EVENT_JOINT_BREAK`, `EVENT_SENSOR_ENTER`, `EVENT_SENSOR_EXIT`, `EVENT_WATER_ENTER`, `EVENT_WATER_EXIT`, `EventQueue`, `LOCK_RX`
- `LOCK_RY`, `LOCK_RZ`, `LOCK_TX`, `LOCK_TY`, `LOCK_TZ`, `PHASE_BROAD`, `PHASE_COUNT`, `PHASE_EVENTS`
- `PHASE_ISLANDS`, `PHASE_NAMES`, `PHASE_NARROW`, `PHASE_POSITIONS`, `PHASE_SLEEP`, `PHASE_SOLVER`, `PointHit`, `QueryFilter`
- `RayHit`, `SHAPE_BOX`, `SHAPE_CAPSULE`, `SHAPE_COMPOUND`, `SHAPE_CYLINDER`, `SHAPE_HEIGHTFIELD`, `SHAPE_HULL`, `SHAPE_MESH`
- `SHAPE_PLANE`, `SHAPE_SPHERE`, `Shape`, `ShapeHit`, `World`, `axisAngle`, `boxShape`, `buildHull`
- `cameraObstruction`, `capsuleShape`, `chain`, `compound`, `convexHull`, `cylinderShape`, `debugDraw`, `halfSpace`
- `heightfield`, `hullFromData`, `pyramid`, `ragdoll`, `rayCastCollider`, `rotationFromTo`, `sphereShape`, `stack`
- `triangleMesh`

## `zorzajs/physics2d`

- `CONTACT_BEGIN_2D`, `CONTACT_END_2D`, `MAX_POLYGON_VERTICES_2D`, `RayHit2D`, `SENSOR_ENTER_2D`, `SENSOR_EXIT_2D`, `World2D`, `boxShape2D`
- `circleShape2D`, `convexShape2D`
