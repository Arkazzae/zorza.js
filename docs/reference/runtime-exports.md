# Runtime exports

Importable JavaScript values by package entry. For signatures and types, see the [API reference](api-reference.md).

Regenerate this index with `node test/tools/api-runtime-index.ts --write`.

## `zorzajs`

- `ALL_VISIBILITY`, `CANVAS`, `DEFAULT_MAX_INSTANCES`, `DEFAULT_VISIBILITY`, `EngineError`, `MAX_ATTACH_DEPTH`, `Pack`, `PackError`
- `addAuthoredModel`, `addMany`, `authoredCameras`, `buildMesh`, `buildMeshes`, `checkBackendSupport`, `checkSupport`, `createApp3D`
- `createAtmosphere`, `createBodyBindings`, `createEngine`, `createFollowCamera`, `createLabels`, `createMeshHit`, `createModel`, `createOrbit`
- `createPostSettings`, `createPrimitiveHit`, `createRenderLoop`, `createSceneStreamTarget`, `createSimulationUpdate`, `createWorldStreamer`, `distancePolicy`, `fetchPackStream`
- `frameBounds`, `generateLut`, `geometry`, `heightPolicy`, `impostorQuad`, `isWebGPUAvailable`, `joinLevels`, `loadModel`
- `lookAt`, `lutFromImage`, `lutFromStrip`, `neutralLut`, `neutralStrip`, `nodeWorldPose`, `normalMapFromHeight`, `onResize`
- `openPack`, `openPackStream`, `packLevel`, `parseRgbe`, `placeModel`, `placeSharedModel`, `resetFollowCamera`, `resetMeshHit`
- `resetPrimitiveHit`, `sceneColorForDisplay`, `setHookShared`, `spriteCell`, `toOutputPixels`, `updateCamera`, `updateFollowCamera`, `viewAt`
- `writeScale`

## `zorzajs/2d`

- `Camera2D`, `addCachedGroup`, `addMany2D`, `addRenderGroup`, `addTiledSprite`, `checkBackendSupport`, `createApp2D`, `createChunkedSurface`
- `createColorMap`, `createEngine2D`, `createGroupLayer`, `createLabels2D`, `createLayerMask`, `createMask2D`, `createMesh`, `createMeshGrid`
- `createPath2D`, `createRenderLoop`, `createShapes`, `filterGroup`, `fitCamera`, `fitCameraOnResize`, `nineSlice`, `onResize`
- `projectQuad`, `textureFromCanvas`, `tile`, `tiledSpriteHook`, `updatePathMesh`, `updateRope`

## `zorzajs/anim`

- `EASE_IN`, `EASE_IN_OUT`, `EASE_LINEAR`, `EASE_OUT`, `EASE_SMOOTH`, `ENCODING_REDUCED`, `ENCODING_SAMPLED`, `EVENT_CLIP`
- `EVENT_STATE_ENTER`, `EVENT_STATE_EXIT`, `FROM_NONE`, `FROM_SNAPSHOT`, `INTERP_CUBIC`, `INTERP_LINEAR`, `INTERP_STEP`, `PARAM_BOOL`
- `PARAM_FLOAT`, `PARAM_TRIGGER`, `PATH_MATERIAL_FIRST`, `PATH_ROTATION`, `PATH_SCALE`, `PATH_TEXTURE_OFFSET`, `PATH_TEXTURE_ROTATION`, `PATH_TEXTURE_SCALE`
- `PATH_TRANSLATION`, `PATH_WEIGHTS`, `POSE_FLOATS_PER_JOINT`, `accumulatePose`, `accumulatePoseAt`, `additiveDelta`, `advanceGraph`, `advanceGraphStep`
- `applyAdditive`, `applyAdditiveAt`, `applySpringChain`, `bindProperties`, `blendGraph`, `blendPose`, `blendPoseAt`, `chainPath`
- `clearEvents`, `clipMask`, `compileGraph`, `computeModel`, `computeModelRange`, `copyPose`, `createAnimPlayers`, `createAnimThrottle`
- `createAnimWorld`, `createClip`, `createCursors`, `createEventQueue`, `createGraphInstance`, `createLookAt`, `createMask`, `createMaterialTracks`
- `createPose`, `createPoseIn`, `createReducedClip`, `createSampledClip`, `createSkeleton`, `createSpringChain`, `createTwoBoneIK`, `crossfade`
- `decodeKey`, `findJoint`, `invertRows`, `isAncestorOrSelf`, `jointIndex`, `layerPhase`, `loadAnimModel`, `loadModelAnimations`
- `modelNodes`, `modelToWorld`, `mulRows`, `nodeJoint`, `normalizePose`, `poseDistance`, `pushAnimEvent`, `refreshJoint`
- `resetSpringChain`, `restPose`, `rotateJointModel`, `rowsToQuat`, `sampleClip`, `sampleClipAt`, `sampleGraph`, `sampleJointChannel`
- `sampleJointChannelAt`, `sampleMaterialTracks`, `seekF32`, `seekU16`, `shortestArc`, `solveLookAt`, `solveTwoBoneIK`, `startCrossfade`
- `stepSpringChain`, `trsToRows`, `worldToModel`, `writeSkin`, `writeSkinChanged`

## `zorzajs/asset`

- `Pack`, `PackError`, `authoredCameras`, `chooseTextureVariant`, `fetchPackStream`, `openPack`, `openPackStream`, `packLevel`
- `placeModel`, `placeSharedModel`, `reducedToSampled`

## `zorzajs/audio`

- `AudioEngine`, `AudioListeners`, `DialogueSystem`, `FORMAT_MIME`, `MusicPlayer`, `REVERB_PRESETS`, `RoomAcoustics`, `Sound`
- `computeRms`, `createAudio`, `createDialogue`, `createListeners`, `createMusic`, `createRooms`, `dbToGain`, `entryToDef`
- `envelopeFromData`, `formatFromUrl`, `gainToDb`, `generateImpulse`, `mouthOpen`, `parseClipName`, `parseSprite`, `sampleEnvelope`
- `scanLibrary`, `sniffFormat`

## `zorzajs/audio/raw`

- `AudioEvents`, `EVENT_NAMES`, `EV_ENDED`, `EV_ERROR`, `EV_EXPIRED`, `EV_REAL`, `EV_REFUSED`, `EV_STALLED`
- `EV_STATE`, `EV_STOLEN`, `EV_STOPPED`, `EV_UNLOCKED`, `EV_VIRTUAL`

## `zorzajs/background`

- `createBackground`

## `zorzajs/capture`

- `CAPTURE_FACES`, `createCubeCapture`

## `zorzajs/cloth`

- `Backdrop`, `Cloth`, `ClothCapsule`, `ClothWorld`, `MAX_CLOTH_POINTS`, `clothGridPatches`, `clothMesh`, `clothPatches`
- `clothSkin`, `createClothWorld`, `fabrics`

## `zorzajs/cluster-lod`

- `ClusterGroupStream`, `ClusterStream`, `ClusterVisibility`, `buildClusterMesh`, `packClusterGroups`, `packClusterMesh`

## `zorzajs/compute`

- `createCompute`, `storageTexture`

## `zorzajs/controls`

- `createArcball`, `createFlight`, `createMapControls`, `createStereoCamera`

## `zorzajs/core`

- `EngineError`, `Stepper`, `aabb`, `color`, `mat34`, `mat4`, `quat`, `ray`
- `scalar`, `vec2`, `vec3`, `vec4`

## `zorzajs/css3d`

- `Panel`, `Panels`, `createPanels`

## `zorzajs/decals`

- `createDecals`

## `zorzajs/devtools`

- `CPU_PHASES`, `DIAGNOSTICS`, `FRAME_FORMAT`, `FRAME_VERSION`, `GPU_PASSES`, `REJECTION_COLOURS`, `REPLAY_FORMAT`, `REPLAY_VERSION`
- `TRACE_FORMAT`, `TRACE_MARKS`, `TRACE_VERSION`, `adviceText`, `analyzeScene`, `attach`, `batchBreak`, `bvhHeat`
- `createCapture`, `createDiagnostics`, `createFrameDebugger`, `createTrace`, `diffMemory`, `engineRun`, `engineSwitches`, `exportTrace`
- `featureNames`, `findSpike`, `frameCost`, `freezeCulling`, `inspectMemory`, `inspectShaders`, `nearbyOrdinary`, `openOverlay`
- `readAdvice`, `readCanvas`, `readReplay`, `readTrace`, `replayCapture`, `statistics`, `summarize`, `watchQueue`

## `zorzajs/editing`

- `applyTransform`, `createGizmo`, `createOutline`, `createRectSelection`, `createTransform`, `readTransform`, `selectRect`

## `zorzajs/exchange`

- `exportGltf`, `exportObj`, `exportPly`, `exportStl`, `gltfInputFromContent`, `importObj`, `importPly`, `importStl`

## `zorzajs/exr`

- `parseExr`

## `zorzajs/fetch-pack`

- `FETCH_WORKER_IDLE_MS`, `FETCH_WORKER_PROBE_MS`, `fetchPack`

## `zorzajs/fetch-pack/worker`

- `serveFetchPack`

## `zorzajs/first-person`

- `createFirstPersonLayer`

## `zorzajs/font`

- `parseFont`, `textShapes`

## `zorzajs/geometry`

- `box`, `buildAlignedMesh`, `buildAlignedMeshes`, `buildMesh`, `buildMeshes`, `capsule`, `catmullRomCurve`, `circle`
- `compactAttributes`, `cone`, `createModel`, `createTessellationController`, `cubicBezierCurve`, `cylinder`, `decal`, `dodecahedron`
- `edges`, `extrude`, `icosahedron`, `lathe`, `octahedron`, `outline`, `path`, `plane`
- `polyhedron`, `quadraticBezierCurve`, `ring`, `roundedBox`, `shape`, `sphere`, `tessellate`, `tetrahedron`
- `torus`, `torusKnot`, `tube`

## `zorzajs/gi`

- `bakeLightmaps`, `createDiffuseGi`, `createDynamicDiffuseGi`, `createWorkerDiffuseGi`, `createWorkerDynamicDiffuseGi`, `diffuseGiMeshes`

## `zorzajs/gi/gpu`

- `bakeLightmapsGpu`, `createGpuDiffuseGi`, `createPathTracer`

## `zorzajs/gi/rays`

- `TraceScene`, `buildBottomTree`, `createGpuRays`

## `zorzajs/gi/worker`

- `serveDiffuseGi`

## `zorzajs/input`

- `DEFAULT_UI_SELECTOR`, `InputScript`, `KEY_CODES`, `addBox`, `addObb`, `addPlane`, `addSphere`, `axialDeadZone`
- `clearRecorder`, `createActionMap`, `createDrag`, `createGestures`, `createHit`, `createHover`, `createInput`, `createLook`
- `createPickList`, `createRecorder`, `createTouchControls`, `createTouchOverlay`, `defaultPadSettings`, `isUiTarget`, `partNames`, `pick`
- `radialDeadZone`, `rayFromCamera`, `rayFromCss`, `rayFromNdc`, `rayFromPointer`, `raycastBoxes`, `raycastObbs`, `raycastPlanes`
- `raycastSpheres`, `readSafeArea`, `recordingBytes`, `resetHit`, `screenToPlane`, `setBox`, `setObb`, `setSphere`

## `zorzajs/input/raw`

- `CLASS_GAMEPAD`, `CLASS_KEYBOARD`, `CLASS_POINTER`, `CLASS_TOUCH`, `CONTROL_COUNT`, `CONTROL_PRESSED`, `CONTROL_RELEASED`, `CTRL_KEY_BASE`
- `CTRL_MOUSE_BASE`, `CTRL_MOUSE_X`, `CTRL_MOUSE_Y`, `CTRL_PAD_BASE`, `CTRL_POINTER`, `CTRL_TOUCH_BASE`, `CTRL_WHEEL_DOWN`, `CTRL_WHEEL_LEFT`
- `CTRL_WHEEL_RIGHT`, `CTRL_WHEEL_UP`, `CTRL_WHEEL_X`, `CTRL_WHEEL_Y`, `EV_BLUR`, `EV_CONTEXT_MENU`, `EV_FOCUS`, `EV_KEY_DOWN`
- `EV_KEY_UP`, `EV_LOCK_CHANGE`, `EV_LOCK_ERROR`, `EV_PTR_CANCEL`, `EV_PTR_DOWN`, `EV_PTR_LEAVE`, `EV_PTR_MOVE`, `EV_PTR_SAMPLE`
- `EV_PTR_UP`, `EV_RESIZE`, `EV_TEXT_FOCUS`, `EV_VISIBILITY`, `EV_WHEEL`, `KEY_ALT`, `KEY_CAPACITY`, `KEY_CODES`
- `KEY_CONTROL`, `KEY_META`, `KEY_SHIFT`, `Key`, `LOCK_ERR_BLOCKED`, `LOCK_ERR_NONE`, `LOCK_ERR_NOT_SUPPORTED`, `LOCK_ERR_OTHER`
- `LOCK_ERR_SECURITY`, `LOCK_ERR_UNAVAILABLE`, `MASK_ALL_POINTERS`, `MASK_MOUSE`, `MASK_PEN`, `MASK_TOUCH`, `MAX_PADS`, `MOD_ALT`
- `MOD_CTRL`, `MOD_KNOWN`, `MOD_META`, `MOD_SHIFT`, `MOUSE_BACK`, `MOUSE_BUTTONS`, `MOUSE_FORWARD`, `MOUSE_LEFT`
- `MOUSE_MIDDLE`, `MOUSE_RIGHT`, `OWNER_DRAG`, `OWNER_GESTURES`, `OWNER_LOOK`, `OWNER_NONE`, `OWNER_TOUCH_CONTROLS`, `OWNER_USER`
- `PAD_A`, `PAD_AXIS_NAMES`, `PAD_AXIS_SLOTS`, `PAD_B`, `PAD_BUTTON_NAMES`, `PAD_BUTTON_SLOTS`, `PAD_CONTROL_STRIDE`, `PAD_DOWN`
- `PAD_HOME`, `PAD_LB`, `PAD_LEFT`, `PAD_LS`, `PAD_LT`, `PAD_LX`, `PAD_LY`, `PAD_RB`
- `PAD_RIGHT`, `PAD_RS`, `PAD_RT`, `PAD_RX`, `PAD_RY`, `PAD_SELECT`, `PAD_START`, `PAD_TOUCHPAD`
- `PAD_UP`, `PAD_X`, `PAD_Y`, `PAYLOAD`, `PICK_SHAPE_BOX`, `PICK_SHAPE_OBB`, `PICK_SHAPE_PLANE`, `PICK_SHAPE_SPHERE`
- `POINTER_FIELDS`, `POINTER_MOUSE`, `POINTER_PEN`, `POINTER_TOUCH`, `P_BUTTON`, `P_BUTTONS`, `P_HEIGHT`, `P_MODIFIERS`
- `P_MOVE_X`, `P_MOVE_Y`, `P_PRESSURE`, `P_PRIMARY`, `P_TILT_X`, `P_TILT_Y`, `P_TWIST`, `P_TYPE`
- `P_WIDTH`, `P_X`, `P_Y`, `SHAPE_STRIDE`, `TOUCH_BUTTON`, `TOUCH_CONTROL_SLOTS`, `TOUCH_STICK`, `WHEEL_LINE_PX`
- `WHEEL_NOTCH_PX`, `buttonsToMask`, `controlClass`, `isModifierKey`, `keyIndex`, `keyIndexOrRegister`, `keyName`, `padAxisControl`
- `padButtonControl`, `parseBinding`, `parseControl`, `pushInputEvent`, `virtualModifierOf`

## `zorzajs/lights`

- `PROJECTOR_MAX_SIZE`, `areaLight`, `iesLight`, `parseIes`, `projectorLight`, `withDecay`

## `zorzajs/marching-cubes`

- `CASES`, `EDGES`, `FACES`, `chunkMeshInput`, `chunkRanges`, `createFieldChunk`, `editFieldChunks`, `marchingCubes`
- `sampleField`

## `zorzajs/materials`

- `contactLighting`, `localReflection`, `matcap`, `planarReflection`, `reflectCamera`, `reflectionProjection`, `rim`, `toon`
- `wetSurface`

## `zorzajs/navigation`

- `RouteFinder`, `RouteFollower`, `createNavMesh`

## `zorzajs/occlusion`

- `createOcclusionCulling`

## `zorzajs/pack`

- `GlbError`, `PackError`, `buildPack`, `createPackWorkers`, `encodeJob`, `glbFromGltf`, `loadGlb`

## `zorzajs/pack/analyze`

- `ANALYSIS_MAX_BYTES`, `ANALYSIS_SCHEMA`, `ANALYSIS_VERSION`, `INSTANCING_MIN_PLACEMENTS`, `OVERSIZED_MIN_SIDE`, `OVERSIZED_TEXELS_PER_METRE`, `analyzeAsset`, `formatAnalysis`

## `zorzajs/pack/worker`

- `servePack`

## `zorzajs/package.json`

The package manifest is available as the `default` export of a JSON import.

## `zorzajs/pass-times`

- `createPassTimes`

## `zorzajs/physics`

- `BODY_DYNAMIC`, `BODY_KINEMATIC`, `BODY_STATIC`, `Body`, `COUNT_CONSTRAINTS`, `COUNT_NARROW`, `COUNT_PASSES`, `COUNT_SIZE`
- `COUNT_VISITS`, `CharacterController`, `DEBUG_AABBS`, `DEBUG_COLORS`, `DEBUG_CONTACTS`, `DEBUG_JOINTS`, `DEBUG_SHAPES`, `EVENT_CONTACT_BEGIN`
- `EVENT_CONTACT_END`, `EVENT_CONTACT_PERSIST`, `EVENT_JOINT_BREAK`, `EVENT_SENSOR_ENTER`, `EVENT_SENSOR_EXIT`, `EVENT_WATER_ENTER`, `EVENT_WATER_EXIT`, `EventQueue`
- `Joint`, `LOCK_RX`, `LOCK_RY`, `LOCK_RZ`, `LOCK_TX`, `LOCK_TY`, `LOCK_TZ`, `PHASE_BROAD`
- `PHASE_COUNT`, `PHASE_EVENTS`, `PHASE_ISLANDS`, `PHASE_NAMES`, `PHASE_NARROW`, `PHASE_POSITIONS`, `PHASE_SLEEP`, `PHASE_SOLVER`
- `PointHit`, `QueryFilter`, `RayHit`, `SHAPE_BOX`, `SHAPE_CAPSULE`, `SHAPE_COMPOUND`, `SHAPE_CYLINDER`, `SHAPE_HEIGHTFIELD`
- `SHAPE_HULL`, `SHAPE_MESH`, `SHAPE_PLANE`, `SHAPE_SPHERE`, `Shape`, `ShapeHit`, `WaterVolume`, `World`
- `axisAngle`, `boxShape`, `buildHull`, `cameraObstruction`, `capsuleShape`, `chain`, `compound`, `convexHull`
- `createJoint`, `createWaterVolume`, `cylinderShape`, `debugDraw`, `halfSpace`, `heightfield`, `hullFromData`, `prepareJoints`
- `prepareWater`, `pyramid`, `ragdoll`, `rayCastCollider`, `rotationFromTo`, `sphereShape`, `stack`, `triangleMesh`

## `zorzajs/physics2d`

- `Body2D`, `CONTACT_BEGIN_2D`, `CONTACT_END_2D`, `MAX_POLYGON_VERTICES_2D`, `RayHit2D`, `SENSOR_ENTER_2D`, `SENSOR_EXIT_2D`, `World2D`
- `boxShape2D`, `circleShape2D`, `convexShape2D`, `debugDraw2D`

## `zorzajs/prefabs`

- `createPrefab`

## `zorzajs/probe-boxes`

- `packProbeBoxes`, `probeBoxes`

## `zorzajs/readback`

- `createReadback`

## `zorzajs/reflection-probes`

- `createReflectionProbes`

## `zorzajs/screen-effects`

- `ambientOcclusion`, `antialias`, `motionBlur`, `screenReflections`

## `zorzajs/shadow-slots`

- `createShadowDirector`, `hasShadow`, `moveShadow`, `setShadowStrength`

## `zorzajs/snapshot`

- `SNAPSHOT_FORMAT`, `SNAPSHOT_VERSION`, `addSubtree`, `hashAsset`, `parseSnapshot`, `restoreScene`, `saveScene`, `snapshotToJson`

## `zorzajs/svg`

- `svgPathShapes`, `svgShapes`

## `zorzajs/texels`

- `texelTexture`, `writeTextureLayer`

## `zorzajs/tone`

- `createExposureMeter`, `createFilmCurve`

## `zorzajs/ui`

- `applyLayout`, `computeLayout`, `createLayout`, `createLocale`, `createMenu`, `layoutColumn`, `layoutNode`, `layoutRow`
- `spriteNode`, `textNode`

## `zorzajs/upscale`

- `createUpscaler`

## `zorzajs/variants`

- `activeVariant`, `linkVariants`, `selectVariant`, `variantNames`, `withVariants`

## `zorzajs/video`

- `createVideoTexture`

## `zorzajs/volume-hooks`

- `volumeHook`

## `zorzajs/volumes`

- `addVolume`

## `zorzajs/water`

- `createWaters`

## `zorzajs/wireframe`

- `wireframeLines`
