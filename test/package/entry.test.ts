// The package entry of the repository (package.json "exports", ARCHITECTURE §10,
// docs/start/installing.md), which a git install gets as it is: the exports map
// on the TypeScript sources, the public names of §10 on each entry, that every
// entry imports under Node (nothing touches a browser-only global at module
// load), that every file an entry reaches is in "files", and that
// the WebGPU flag globals the sources use are declared for a game's own type check.
// Specifiers go through import.meta.resolve, so Node resolves them with the
// package's own exports map (self-reference by name). The npm package is built
// from these entries by tools/build-package.ts (test/tools/build-package.test.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { findImports, parseSource, walkSource } from '../../tools/typescript-source.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  name: string; types?: string; exports: Record<string, string>; files: string[]; sideEffects: unknown; scripts?: Record<string, string>;
  dependencies?: object; devDependencies?: object; peerDependencies?: object; optionalDependencies?: object;
};

/** Subpath → the source file it serves. */
const ENTRIES: Readonly<Record<string, string>> = {
  '.': 'src/index.ts',
  './2d': 'src/2d/index.ts',
  './anim': 'src/anim/index.ts',
  './audio': 'src/audio/index.ts',
  './audio/raw': 'src/audio/raw.ts',
  './input': 'src/input/index.ts',
  './input/raw': 'src/input/raw.ts',
  './physics': 'src/physics/index.ts',
  './physics2d': 'src/physics2d/index.ts',
  './navigation': 'src/navigation/index.ts',
  './cloth': 'src/cloth/index.ts',
  './asset': 'src/asset/pack-reader.ts',
  './fetch-pack': 'src/asset/fetch-pack.ts',
  './fetch-pack/worker': 'src/asset/fetch-pack-worker.ts',
  './geometry': 'src/asset/geometry.ts',
  './marching-cubes': 'src/asset/marching-cubes.ts',
  './controls': 'src/scene/controls.ts',
  './background': 'src/render/background.ts',
  './upscale': 'src/render/upscale.ts',
  './tone': 'src/render/tone.ts',
  './water': 'src/water/index.ts',
  './capture': 'src/render/cube-capture.ts',
  './editing': 'src/scene/editing.ts',
  './prefabs': 'src/scene/prefabs.ts',
  './shadow-slots': 'src/scene/shadow-slots.ts',
  './volumes': 'src/scene/add-volume.ts',
  './volume-hooks': 'src/volume-hooks/index.ts',
  './variants': 'src/scene/variants.ts',
  './exchange': 'src/exchange/index.ts',
  './exr': 'src/asset/exr.ts',
  './css3d': 'src/css3d/index.ts',
  './snapshot': 'src/snapshot/index.ts',
  './svg': 'src/asset/svg.ts',
  './font': 'src/asset/font.ts',
  './core': 'src/core/index.ts',
  './cluster-lod': 'src/cluster-lod/index.ts',
  './gi': 'src/gi/index.ts',
  './gi/gpu': 'src/gi/gpu.ts',
  './gi/rays': 'src/gi/rays.ts',
  './gi/worker': 'src/gi/worker.ts',
  './pack': 'src/pack/index.ts',
  './pack/worker': 'src/pack/worker.ts',
  './pack/analyze': 'src/pack/analyze.ts',
  './materials': 'src/materials/index.ts',
  './ui': 'src/ui/index.ts',
  './devtools': 'src/devtools/index.ts',
  './screen-effects': 'src/screen-effects/index.ts',
  './compute': 'src/compute/index.ts',
  './video': 'src/video/index.ts',
  './readback': 'src/readback/index.ts',
  './lights': 'src/lights/index.ts',
  './texels': 'src/texels/index.ts',
  './occlusion': 'src/occlusion/index.ts',
  './pass-times': 'src/pass-times/index.ts',
  './probe-boxes': 'src/render/probe-boxes.ts',
  './wireframe': 'src/render/wireframe.ts',
  './decals': 'src/decals/index.ts',
  './first-person': 'src/first-person/index.ts',
  './reflection-probes': 'src/reflection-probes/index.ts',
};

const specifier = (subpath: string): string => subpath === '.' ? pkg.name : pkg.name + subpath.slice(1);

/**
 * The public names of ARCHITECTURE §10 and of docs/reference/api-reference.md, per entry. Values are
 * checked on the module Node loads; types (and values) on the entry's export declarations.
 */
const PUBLIC: Readonly<Record<string, { values: readonly string[]; types: readonly string[] }>> = {
  './compute': {
    values: ['createCompute', 'storageTexture'],
    types: ['Compute', 'ComputeDesc', 'ComputeBufferDesc', 'ComputePassDesc', 'ComputeFieldType', 'ComputeFields', 'ComputeScalarType',
      'ComputeAccess', 'ComputeView', 'ComputeCpu', 'ComputeCpuIn', 'ComputePass', 'ComputeLayout', 'ComputeLeaf', 'ComputeLinesOptions', 'ComputeGpuSample',
      'ComputeTextureAccess', 'ComputeRepeat', 'StorageTextureDesc'],
  },
  './navigation': {
    values: ['createNavMesh', 'RouteFinder', 'RouteFollower'],
    types: ['NavMesh', 'NavMeshData', 'Route', 'RouteFollowerOptions'],
  },
  './cloth': {
    values: ['createClothWorld', 'ClothWorld', 'Cloth', 'ClothCapsule', 'clothMesh', 'clothSkin', 'MAX_CLOTH_POINTS', 'Backdrop', 'fabrics', 'clothGridPatches', 'clothPatches'],
    types: ['ClothWorldOptions', 'ClothDef', 'ClothShape', 'ClothGrid', 'ClothMeshInput', 'ClothScene', 'ClothInstanceOptions', 'Fabric', 'ClothView', 'ClothBudget', 'Detail', 'DrawPatch', 'ClothPatch', 'HungMesh', 'NetShape'],
  },
  './video': { values: ['createVideoTexture'], types: ['VideoTexture', 'VideoPicture'] },
  './readback': { values: ['createReadback'], types: ['Readback', 'ReadbackOptions', 'ReadbackResult'] },
  './lights': {
    values: ['areaLight', 'projectorLight', 'PROJECTOR_MAX_SIZE', 'iesLight', 'parseIes'],
    types: ['AreaLightOptions', 'IesLightOptions', 'IesProfile', 'ProjectorLightOptions', 'ProjectorPicture'],
  },
  './texels': { values: ['texelTexture', 'writeTextureLayer'], types: ['TexelData', 'TexelTextureDesc'] },
  './first-person': { values: ['createFirstPersonLayer'], types: ['FirstPersonLayer', 'FirstPersonOptions'] },
  './occlusion': {
    values: ['createOcclusionCulling'],
    types: ['HiddenStatic', 'OcclusionCulling', 'OcclusionOptions', 'OcclusionStats'],
  },
  './pass-times': {
    values: ['createPassTimes'],
    types: ['PassTimes', 'PassTimings'],
  },
  './reflection-probes': {
    values: ['createReflectionProbes'], types: ['ReflectionProbe', 'ReflectionProbeDesc', 'ReflectionProbes', 'ReflectionProbesOptions'],
  },
  './probe-boxes': { values: ['probeBoxes'], types: ['ProbeBoxChange', 'ProbeBoxDesc', 'ProbeBoxesOptions', 'ProbeBoxesSource'] },
  './wireframe': { values: ['wireframeLines'], types: ['Wireframe'] },
  './decals': {
    values: ['createDecals'],
    types: ['Decal', 'DecalChange', 'DecalDesc', 'DecalImage', 'DecalMaterialDesc', 'DecalPixels', 'DecalPoolOptions', 'Decals'],
  },
  './screen-effects': {
    values: ['antialias', 'motionBlur', 'ambientOcclusion', 'screenReflections'],
    types: ['AntialiasOptions', 'MotionBlurOptions', 'ScreenEffect', 'AmbientOcclusionOptions', 'ScreenReflectionsOptions'],
  },
  './devtools': {
    values: [
      'createTrace', 'CPU_PHASES', 'GPU_PASSES', 'TRACE_MARKS', 'findSpike', 'frameCost', 'nearbyOrdinary', 'statistics', 'summarize',
      'exportTrace', 'readTrace', 'TRACE_FORMAT', 'TRACE_VERSION', 'attach', 'watchQueue', 'openOverlay', 'inspectMemory', 'diffMemory',
    ],
    types: [
      'CpuPhase', 'GpuPass', 'SampleResult', 'SkippedCallback', 'Trace', 'TraceCounters', 'TraceFrame', 'TraceMark', 'TraceMeta', 'TraceOptions',
      'TraceSample', 'TraceSpan', 'TraceStats', 'Summary', 'TraceStatistics', 'TraceFile', 'Attachment', 'Overlay', 'OverlayOptions',
      'MemoryCounter', 'MemoryDiff', 'MemoryGroup', 'MemoryInspector', 'MemoryOwner', 'MemoryOwnerChange', 'MemoryOwnerGroup', 'MemoryResource',
      'MemorySnapshot',
    ],
  },
  '.': {
    values: [
      'createEngine', 'lookAt', 'updateCamera', 'createPostSettings', 'generateLut', 'lutFromStrip', 'lutFromImage', 'neutralLut',
      'neutralStrip', 'sceneColorForDisplay', 'createLabels',
      'DEFAULT_MAX_INSTANCES', 'MAX_ATTACH_DEPTH', 'EngineError',
      'fetchPackStream', 'openPack', 'openPackStream', 'placeModel', 'placeSharedModel', 'packLevel', 'Pack', 'PackError', 'createOrbit',
      'checkSupport', 'isWebGPUAvailable',
      'createBodyBindings', 'createFollowCamera', 'updateFollowCamera', 'resetFollowCamera', 'createSimulationUpdate',
      'addMany', 'createMeshHit', 'resetMeshHit', 'nodeWorldPose', 'createWorldStreamer', 'distancePolicy', 'heightPolicy', 'createSceneStreamTarget',
      'normalMapFromHeight',
      'buildMesh', 'buildMeshes', 'createModel', 'geometry',
    ],
    types: [
      'Engine', 'EngineOptions', 'ClipPlayOptions', 'Scene', 'SceneOptions', 'SceneContent', 'Instance', 'AddOptions', 'InstancePointerEvent', 'Many', 'Attachments', 'JointSource',
      'Camera', 'CameraProjection', 'Stats', 'CpuSplit', 'Tier', 'QualityKnobs', 'PostSettings', 'ToneMapper', 'ColorLut', 'LightDesc', 'LightKind',
      'ShadowDesc', 'LightCulling', 'Fog', 'FogDesc', 'StaticInstanceDesc', 'MeshDesc', 'MorphDesc', 'TextureDesc', 'MaterialDesc', 'MaterialSampler',
      'MaterialSpecular', 'LightmapSetDesc', 'Label', 'Labels', 'LabelOptions', 'LabelsOptions', 'LabelPosition', 'PackContent', 'PackContentOptions', 'PackLevel', 'PackLines', 'PackPlacement', 'OpenPackOptions',
      'StreamPackOptions', 'TextureCompression', 'SkeletonData', 'ClipData', 'Orbit', 'OrbitOptions', 'WebGPUSupport', 'WebGPUStatus',
      'TextureImage', 'TexturePixels', 'HeightSource', 'HeightPixels', 'NormalMapOptions', 'MeshInput', 'SubmeshInput',
      'Geometry', 'GeometryInput', 'Model', 'PartOptions', 'BuildOptions', 'Transform',
      'BodyPoseSource', 'BodyPoseTarget', 'BodyBindings', 'FollowCamera', 'FollowCameraOptions', 'ObstructionQuery', 'SimulatedWorld',
      'SimulationUpdateOptions', 'MeshHit',
      'SceneEdit', 'EditReport', 'EditState', 'EditAddOptions', 'CommitOptions', 'EditIndices', 'EditStaticDesc',
      'WorldStreamer', 'StreamOptions', 'StreamRegionDesc', 'StreamRegionView', 'StreamPolicy', 'StreamSource', 'StreamTarget', 'StreamStats',
      'HeightThresholds', 'EditStreamTarget', 'EditStreamTargetOptions', 'StreamLevelContent', 'StreamPlacement',
    ],
  },
  './2d': {
    values: ['createEngine2D', 'createLabels2D', 'createMask2D', 'nineSlice', 'tile', 'addTiledSprite', 'tiledSpriteHook', 'addMany2D', 'addCachedGroup', 'addRenderGroup', 'createMesh', 'createMeshGrid', 'projectQuad', 'updateRope', 'createPath2D', 'updatePathMesh', 'fitCamera', 'createColorMap', 'createShapes', 'createChunkedSurface', 'Camera2D', 'checkBackendSupport'],
    types: [
      'Engine2D', 'EngineOptions2D', 'Stats2D', 'Scene2D', 'SpriteOptions2D', 'LineOptions2D', 'Texture2D', 'Point2D', 'TiledSprite2D', 'TiledSpriteOptions2D',
      'CachedGroup2D', 'GroupLayerOptions2D', 'Mesh2D', 'MeshOptions2D', 'VectorPath2D', 'PathStyle2D', 'PathGeometry2D', 'LinearGradient2D',
      'Backend', 'BackendPreference', 'BackendFailure', 'BackendSupport', 'WebGL2Support', 'WebGL2Status',
    ],
  },
  './anim': {
    values: [
      'createSkeleton', 'createClip', 'clipMask', 'compileGraph', 'createAnimWorld', 'createTwoBoneIK', 'createLookAt', 'createSpringChain', 'createMask', 'pushAnimEvent',
      'loadModelAnimations', 'modelNodes', 'nodeJoint',
    ],
    types: ['AnimWorld', 'AnimInstance', 'JointSink', 'Skeleton', 'Pose', 'ModelNodes'],
  },
  './audio': {
    values: ['createAudio', 'createMusic', 'createDialogue', 'AudioEngine', 'Sound', 'scanLibrary', 'generateImpulse', 'dbToGain', 'gainToDb'],
    types: ['AudioOptions', 'MusicOptions', 'AutomationCurve', 'AudioDocumentLike', 'SoundPosition', 'SoundState', 'SoundEndReason'],
  },
  './audio/raw': {
    values: ['AudioEvents', 'EVENT_NAMES', 'EV_ENDED', 'EV_STOPPED', 'EV_STOLEN', 'EV_REFUSED'],
    types: [],
  },
  './input': {
    values: ['createInput', 'createActionMap', 'createLook', 'createTouchControls', 'createGestures', 'createPickList', 'KEY_CODES'],
    types: ['Input', 'ActionMap', 'Action', 'ActionContext', 'Look', 'InputDocumentLike', 'KeyName'],
  },
  './input/raw': {
    values: ['Key', 'pushInputEvent', 'PICK_SHAPE_BOX', 'PICK_SHAPE_OBB', 'PICK_SHAPE_PLANE', 'PICK_SHAPE_SPHERE', 'parseBinding'],
    types: ['InputEventQueue'],
  },
  './physics': {
    values: [
      'World', 'sphereShape', 'boxShape', 'capsuleShape', 'cylinderShape', 'convexHull', 'compound', 'halfSpace', 'triangleMesh', 'heightfield', 'QueryFilter', 'RayHit',
      'ShapeHit', 'PointHit', 'CharacterController', 'axisAngle', 'debugDraw', 'cameraObstruction', 'EVENT_CONTACT_BEGIN', 'EVENT_CONTACT_END',
      'EVENT_WATER_ENTER', 'EVENT_WATER_EXIT',
    ],
    types: ['BodyDef', 'ColliderDef', 'WorldOptions', 'JointDef', 'Shape', 'WorldStats', 'WaterDef', 'GerstnerWave', 'CameraObstructionOptions'],
  },
  './physics2d': {
    values: ['World2D', 'RayHit2D', 'circleShape2D', 'boxShape2D', 'convexShape2D', 'CONTACT_BEGIN_2D', 'CONTACT_END_2D', 'SENSOR_ENTER_2D', 'SENSOR_EXIT_2D'],
    types: ['BodyDef2D', 'ColliderDef2D', 'WorldOptions2D', 'Shape2D', 'WorldStats2D', 'QueryFilter2D', 'Events2D'],
  },
  './asset': { values: ['fetchPackStream', 'openPack', 'openPackStream', 'placeModel', 'placeSharedModel', 'packLevel', 'Pack', 'PackError'], types: ['PackContent', 'PackContentOptions', 'PackLevel', 'PackLines', 'PackPlacement', 'TextureCompression'] },
  './fetch-pack': { values: ['fetchPack', 'FETCH_WORKER_IDLE_MS', 'FETCH_WORKER_PROBE_MS'], types: ['FetchPackOptions'] },
  './fetch-pack/worker': { values: ['serveFetchPack'], types: ['FetchPackMessage', 'FetchPackRequest', 'FetchPackScope'] },
  './controls': {
    values: ['createFlight', 'createMapControls', 'createArcball', 'createStereoCamera'],
    types: ['Flight', 'FlightOptions', 'FlightSettings', 'FlightGamepad', 'MapControls', 'MapControlsOptions', 'MapSettings', 'Arcball', 'ArcballOptions', 'ArcballSettings', 'PointerClaim', 'StereoCamera', 'StereoCameraOptions', 'StereoView'],
  },
  './upscale': { values: ['createUpscaler'], types: ['Upscaler', 'UpscalerScene'] },
  './tone': { values: ['createExposureMeter', 'createFilmCurve'], types: ['ExposureMeter', 'ExposureMeterOptions', 'FilmCurve', 'FilmCurveOptions', 'HookParamType', 'ToneScene'] },
  './water': { values: ['createWaters'], types: ['Water', 'WaterColor', 'WaterDesc', 'WaterMirror', 'WaterRingLook', 'WaterScene', 'Waters'] },
  './background': { values: ['createBackground'], types: ['Background', 'BackgroundDesc', 'BackgroundFit', 'BackgroundHookDesc', 'BackgroundScene', 'BackgroundSource'] },
  './capture': { values: ['createCubeCapture', 'CAPTURE_FACES'], types: ['CapturableScene', 'CaptureEngine', 'CubeCapture', 'CubeCaptureOptions'] },
  './editing': {
    values: ['selectRect', 'createRectSelection', 'createGizmo', 'createTransform', 'readTransform', 'applyTransform'],
    types: [
      'RectQuery', 'RectSelection', 'BlockMember', 'Gizmo', 'GizmoCanvas', 'GizmoChange', 'GizmoOptions', 'GizmoSnap', 'GizmoSpace',
      'GizmoHandle', 'GizmoMode', 'GizmoMember', 'GizmoObject', 'GizmoTransform', 'EditingCanvas',
    ],
  },
  './prefabs': { values: ['createPrefab'], types: ['Prefab', 'PrefabCopy', 'PrefabSpawnOptions'] },
  './shadow-slots': { values: ['hasShadow', 'moveShadow', 'setShadowStrength'], types: [] },
  './volumes': { values: ['addVolume'], types: [] },
  './volume-hooks': {
    values: ['volumeHook'],
    types: ['HookedVolume', 'HookedVolumeDesc', 'VolumeHook', 'VolumeHookDesc', 'VolumeHookValues', 'VolumeMediumHook', 'VolumeSteps'],
  },
  './variants': { values: ['activeVariant', 'linkVariants', 'selectVariant', 'variantNames', 'withVariants'], types: ['VariantTarget'] },
  './geometry': {
    values: [
      'box', 'sphere', 'cylinder', 'cone', 'plane', 'circle', 'ring', 'torus', 'torusKnot', 'capsule', 'lathe', 'tube', 'polyhedron',
      'tetrahedron', 'octahedron', 'icosahedron', 'dodecahedron', 'outline', 'extrude', 'path', 'shape', 'catmullRomCurve', 'quadraticBezierCurve', 'cubicBezierCurve',
      'createModel', 'buildMesh', 'buildMeshes', 'roundedBox', 'edges', 'decal',
    ],
    types: [
      'Geometry', 'GeometryGroup', 'OutlineOptions', 'ExtrudeOptions', 'Path', 'OutlineShape', 'Curve', 'CatmullRomCurve', 'CurveType', 'Model', 'GeometryInput', 'PartOptions', 'BuildOptions', 'Transform',
      'ColorLike', 'EulerOrder', 'MeshInput', 'SubmeshInput', 'MeshDesc', 'RoundedBoxOptions', 'DecalOptions',
    ],
  },
  './exr': { values: ['parseExr'], types: ['RgbeImage'] },
  './marching-cubes': {
    values: ['chunkMeshInput', 'chunkRanges', 'createFieldChunk', 'editFieldChunks', 'marchingCubes', 'sampleField'],
    types: ['ChunkMeshOptions', 'FieldBox', 'FieldChunk', 'FieldChunkOptions', 'MarchingCubesOptions', 'ScalarField'],
  },
  './svg': { values: ['svgPathShapes', 'svgShapes'], types: ['SvgOptions', 'SvgPathOptions', 'SvgElement', 'SvgSkipped', 'SvgDocument', 'FillRule', 'OutlineShape'] },
  './font': { values: ['parseFont', 'textShapes'], types: ['Font', 'TextShapesOptions', 'TextGlyph', 'TextShapes', 'OutlineShape'] },
  './cluster-lod': {
    values: ['buildClusterMesh', 'packClusterMesh', 'ClusterStream', 'ClusterVisibility'],
    types: ['ClusterMeshInput', 'ClusterMeshOptions', 'ClusterMesh', 'ClusterManifest', 'ClusterPageReader', 'ClusterOccluder'],
  },
  './gi': {
    values: ['createDiffuseGi', 'createDynamicDiffuseGi', 'createWorkerDiffuseGi', 'createWorkerDynamicDiffuseGi', 'diffuseGiMeshes', 'bakeLightmaps'],
    types: ['DiffuseGi', 'DiffuseGiGrid', 'DiffuseGiLight', 'DiffuseGiMesh', 'DiffuseGiOptions', 'DiffuseGiUpdate', 'DiffuseGiVec3',
      'DiffuseGiWorkerOptions', 'DiffuseGiWorkerPort', 'WorkerDiffuseGi', 'WorkerDynamicDiffuseGi', 'DiffuseGiContentMesh',
      'DiffuseGiContentOptions', 'DiffuseGiContentSource', 'LightmapBake', 'LightmapBakeOptions'],
  },
  './gi/gpu': {
    values: ['createPathTracer', 'bakeLightmapsGpu', 'createGpuDiffuseGi'],
    types: ['PathSceneDescription', 'PathSceneSetters', 'PathImage', 'PathTracer', 'PathTracerCamera', 'PathTracerOptions',
      'GpuLightmapBake', 'GpuLightmapBakeOptions', 'GpuDiffuseGi'],
  },
  './gi/rays': {
    values: ['buildBottomTree', 'TraceScene', 'createGpuRays'],
    types: ['BottomTree', 'BottomTreeOptions', 'GpuRays', 'GpuRaysOptions', 'GpuRayHits', 'GpuRayTraceOptions'],
  },
  './gi/worker': { values: ['serveDiffuseGi'], types: ['DiffuseGiWorkerScope'] },
  './pack': {
    values: ['buildPack', 'GlbError', 'PackError', 'encodeJob', 'createPackWorkers', 'loadGlb'],
    types: ['PackInput', 'PackBuildOptions', 'PackResult', 'PackStats', 'PackCodecs', 'DeflateSettings', 'EncodeJob', 'EncodeRunner',
      'PackWorkerPort', 'PackWorkers', 'PackWorkersBuildOptions', 'PackWorkersOptions', 'LoadGlbOptions', 'LoadedModel', 'ModelEvent'],
  },
  './pack/worker': { values: ['servePack'], types: ['PackWorkerScope'] },
  './pack/analyze': {
    values: ['analyzeAsset', 'formatAnalysis', 'ANALYSIS_SCHEMA', 'ANALYSIS_VERSION', 'ANALYSIS_MAX_BYTES', 'OVERSIZED_TEXELS_PER_METRE',
      'OVERSIZED_MIN_SIDE', 'INSTANCING_MIN_PLACEMENTS'],
    types: ['AnalyzeOptions', 'AssetAnalysis', 'AnalysisFinding', 'AnalysisMesh', 'AnalysisMaterial', 'AnalysisTexture', 'AnalysisVariant',
      'AnalysisAnimation', 'AnalysisBytes', 'AnalysisAsset', 'AnalysisGeometry', 'GpuByteEstimate'],
  },
  './materials': {
    values: ['matcap', 'toon', 'rim', 'localReflection', 'planarReflection', 'reflectCamera', 'reflectionProjection'],
    types: ['MatcapOptions', 'ToonOptions', 'RimOptions', 'ReflectionPose'],
  },
  './ui': {
    values: ['createLocale', 'computeLayout', 'applyLayout', 'createLayout', 'layoutNode', 'layoutRow', 'layoutColumn', 'spriteNode', 'textNode', 'createMenu'],
    types: ['Locale', 'LocaleOptions', 'Catalogue', 'PluralForms', 'TextValues', 'Layout', 'LayoutNode', 'LayoutBox', 'LayoutOptions', 'Menu', 'MenuItem', 'MenuOptions', 'MenuViewOptions'],
  },
  './exchange': {
    values: ['exportGltf', 'gltfInputFromContent', 'importObj', 'exportObj', 'importPly', 'exportPly', 'importStl', 'exportStl'],
    types: ['GltfExportInput', 'GltfExportOptions', 'GltfExport', 'ExportFile', 'GltfNode', 'GltfNodeId', 'GltfCameraDesc',
      'GltfLightDesc', 'GltfPlacement', 'GltfContentOptions', 'ImportResult', 'ImportOptions', 'ExportContent', 'ExportOptions', 'ExchangeLoss',
      'ExchangeLimits', 'ExchangeUnit', 'ExchangeUpAxis', 'ResolveFile', 'ObjImportOptions', 'ObjExportOptions', 'PlyImportOptions',
      'StlImportOptions'],
  },
  './css3d': { values: ['createPanels', 'Panel', 'Panels'], types: ['PanelOptions', 'PanelsOptions', 'PanelsView', 'PanelTarget'] },
  './snapshot': {
    values: ['hashAsset', 'saveScene', 'restoreScene', 'parseSnapshot', 'snapshotToJson', 'SNAPSHOT_FORMAT', 'SNAPSHOT_VERSION'],
    types: ['SaveOptions', 'SnapshotOmission', 'SnapshotVariants', 'ResolvedAssets', 'RestoredScene', 'RestoreOptions', 'SnapshotMigrations',
      'SceneSnapshot', 'SnapshotAsset', 'SnapshotBlock', 'SnapshotCamera', 'SnapshotData', 'SnapshotLight', 'SnapshotMaterial',
      'SnapshotNode', 'SnapshotParams', 'SnapshotPart', 'SnapshotPlacement', 'SnapshotRef', 'SnapshotSettings'],
  },
  './core': {
    values: ['vec2', 'vec3', 'vec4', 'quat', 'mat4', 'mat34', 'aabb', 'ray', 'color', 'scalar', 'EngineError'],
    types: ['Clock'],
  },
};

const rel = (abs: string): string => relative(ROOT, abs).split(sep).join('/');

const program = ts.createProgram(Object.values(ENTRIES).map(file => join(ROOT, file)), {
  module: ts.ModuleKind.Preserve, allowImportingTsExtensions: true, types: [], noEmit: true,
});
const checker = program.getTypeChecker();

function exportedBindings(file: string): Map<string, ts.Symbol | string> {
  const source = program.getSourceFile(file)!;
  const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(source)!);
  return new Map(exports.map(symbol => [symbol.name, symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol]));
}

/**
 * Every file a program that imports `entry` loads: relative imports of every form (type-only too) and `/// <reference path>`.
 * With `loaded`, only what importing it loads: a `new URL(…, import.meta.url)` names a file to start as a worker, which the
 * importing thread does not load.
 */
function reach(entry: string, loaded = false): Set<string> {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const code = readFileSync(file, 'utf8');
    const specs = findImports(parseSource(code)).filter(r => !loaded || r.form !== 'url').map(r => r.specifier);
    for (const m of code.matchAll(/^\/\/\/\s*<reference\s+path="([^"]+)"\s*\/>/gm)) specs.push(m[1]);
    for (const s of specs) {
      if (!s.startsWith('./') && !s.startsWith('../')) continue;
      const target = resolve(dirname(file), s);
      assert.ok(existsSync(target), `${rel(file)}: '${s}' names no file`);
      if (!seen.has(target)) { seen.add(target); queue.push(target); }
    }
  }
  return seen;
}

test('package.json: the exports map on the sources, nothing run at install, no runtime dependencies', () => {
  // TypeScript reads the exports map; "types" names the main entry for tools that read only that field.
  assert.equal(pkg.types, pkg.exports['.']);
  assert.deepEqual(pkg.exports, {
    ...Object.fromEntries(Object.entries(ENTRIES).map(([k, v]) => [k, `./${v}`])),
    './package.json': './package.json',
  });
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    assert.equal(pkg[field], undefined, `${field}: the engine has none (ARCHITECTURE §1)`);
  }
  // A git install must work without running anything: pnpm 10 refuses to install a git dependency
  // that has one of these unless the game allowlists it, and npm 12 reports them as blocked unless
  // the game approves them.
  for (const script of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']) {
    assert.equal(pkg.scripts?.[script], undefined, `scripts.${script}`);
  }
  assert.deepEqual(pkg.sideEffects, ['./src/asset/fetch-pack-worker.ts', './src/gi/worker.ts', './src/pack/worker.ts']);
  assert.deepEqual([...pkg.files].sort(), ['shaders', 'src']);
});

test('every subpath resolves through the exports map, and deep paths do not', () => {
  for (const [subpath, file] of Object.entries(ENTRIES)) {
    assert.equal(import.meta.resolve(specifier(subpath)), pathToFileURL(join(ROOT, file)).href, specifier(subpath));
  }
  assert.equal(import.meta.resolve(`${pkg.name}/package.json`), pathToFileURL(join(ROOT, 'package.json')).href);
  assert.throws(() => import.meta.resolve(`${pkg.name}/src/engine.ts`), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});

test('every entry imports under Node: no browser-only global is read at module load', async () => {
  for (const subpath of Object.keys(ENTRIES)) {
    const url = import.meta.resolve(specifier(subpath));
    const module = await import(url) as Record<string, unknown>;
    assert.ok(Object.keys(module).length > 0, specifier(subpath));
  }
});

test('each entry exports the public names of ARCHITECTURE §10', async () => {
  for (const [subpath, { values, types }] of Object.entries(PUBLIC)) {
    const name = specifier(subpath);
    const module = await import(import.meta.resolve(name)) as Record<string, unknown>;
    // An `export *` name that two sources both export is dropped silently: the runtime check catches it.
    for (const v of values) assert.ok(v in module, `${name} does not export ${v}`);
    const declared = exportedBindings(join(ROOT, ENTRIES[subpath]));
    for (const n of [...values, ...types]) assert.ok(declared.has(n), `${name} does not declare ${n}`);
  }
});

test('package entries share names only when they export the same binding', async () => {
  const seen = new Map<string, Map<string, ts.Symbol | string>>();
  const urls = Object.keys(ENTRIES).map(subpath => import.meta.resolve(specifier(subpath)));
  const aggregate = urls.map(url => `export * from ${JSON.stringify(url)};`).join('\n');
  // Node's aggregate namespace drops ambiguous names even when two distinct constants have the same value.
  const combined = await import(`data:text/javascript,${encodeURIComponent(aggregate)}`) as Record<string, unknown>;

  for (const [subpath, file] of Object.entries(ENTRIES)) {
    const entry = specifier(subpath);
    const bindings = exportedBindings(join(ROOT, file));
    const runtime = await import(import.meta.resolve(entry)) as Record<string, unknown>;
    for (const name of Object.keys(runtime)) if (name !== 'default' && !Object.hasOwn(combined, name)) bindings.set(name, entry);
    for (const [name, binding] of bindings) {
      if (name === 'default') continue;
      let entries = seen.get(name);
      if (entries === undefined) { entries = new Map(); seen.set(name, entries); }
      entries.set(entry, binding);
    }
  }
  const collisions = [...seen]
    .filter(([, entries]) => new Set(entries.values()).size > 1)
    .map(([name, entries]) => `${name}: ${[...entries.keys()].sort().join(', ')}`)
    .sort();

  assert.deepEqual(collisions, []);
});

test('physics shape factories use full dimensions and replace the old exports', async () => {
  const url = import.meta.resolve(specifier('./physics'));
  const physics = await import(url) as typeof import('../../src/physics/index.ts');
  for (const name of ['box', 'capsule', 'cylinder', 'plane', 'sphere']) assert.ok(!(name in physics), name);
  assert.deepEqual([...physics.boxShape(2, 4, 6, 0.25).localAabb], [-1, -2, -3, 1, 2, 3]);
  assert.deepEqual([...physics.capsuleShape(0.5, 3).localAabb], [-0.5, -2, -0.5, 0.5, 2, 0.5]);
  assert.deepEqual([...physics.capsuleShape(0.5, 0).localAabb], [...physics.sphereShape(0.5).localAabb]);
  assert.deepEqual([...physics.cylinderShape(1, 4, 0.25).localAabb], [-1, -2, -1, 1, 2, 1]);
  assert.deepEqual([...physics.halfSpace(0, 2, 0, 3).plane], [0, 1, 0, 3]);
  assert.throws(() => physics.boxShape(0, 4, 6), /box width/);
  assert.throws(() => physics.capsuleShape(0.5, -1), /capsule straight height/);
  assert.throws(() => physics.cylinderShape(1, Number.MIN_VALUE), /cylinder height/);
});

test('the entries this package adds only re-export, so a bundler drops what a game does not import', () => {
  for (const file of ['src/index.ts', 'src/2d/index.ts', 'src/core/index.ts', 'src/asset/geometry.ts', 'src/scene/controls.ts', 'src/pack/index.ts', 'src/materials/index.ts', 'src/exchange/index.ts']) {
    const source = parseSource(readFileSync(join(ROOT, file), 'utf8'));
    for (const statement of source.statements) {
      assert.ok(ts.isExportDeclaration(statement) && statement.moduleSpecifier, `${file}: only re-exports belong in this entry`);
    }
  }
});

test('every file an entry reaches is in "files", so a git install has it', () => {
  for (const file of Object.values(ENTRIES)) {
    for (const reached of reach(join(ROOT, file))) {
      const path = rel(reached);
      assert.ok(pkg.files.some(dir => path.startsWith(`${dir}/`)), `${file} reaches ${path}, which "files" leaves out`);
    }
  }
});

test('the 2D and 3D package entry graphs stay independent', () => {
  const two = [...reach(join(ROOT, ENTRIES['./2d']))].map(rel);
  const three = [...reach(join(ROOT, ENTRIES['.']))].map(rel);
  assert.ok(two.every(file => !file.startsWith('src/render/') && file !== 'src/engine.ts'));
  assert.ok(three.every(file => !file.startsWith('src/2d/')));
  const solver = [...reach(join(ROOT, ENTRIES['./physics2d']))].map(rel);
  assert.ok(solver.every(file => file.startsWith('src/physics2d/') || file.startsWith('src/core/')));
});

test('the GI producers and worker are independent of both renderer entries', () => {
  const producer = [...reach(join(ROOT, ENTRIES['./gi']))].map(rel);
  const worker = [...reach(join(ROOT, ENTRIES['./gi/worker']))].map(rel);
  assert.ok([...producer, ...worker].every(file => file.startsWith('src/gi/') || file.startsWith('src/core/')));
  assert.ok(!producer.includes(ENTRIES['./gi/worker']), 'the importing thread leaves the worker entry unloaded');
  for (const entry of ['.', './2d']) {
    assert.ok([...reach(join(ROOT, ENTRIES[entry]))].map(rel).every(file =>
      !file.startsWith('src/gi/')));
  }
});

test('the packer entries reach neither renderer, and no other entry reaches the packer', () => {
  const packer = [...reach(join(ROOT, ENTRIES['./pack']))].map(rel);
  const worker = [...reach(join(ROOT, ENTRIES['./pack/worker']))].map(rel);
  // loadGlb names the worker entry by URL to start its worker; importing zorzajs/pack does not load it.
  assert.ok(![...reach(join(ROOT, ENTRIES['./pack']), true)].map(rel).includes(ENTRIES['./pack/worker']), 'the importing thread leaves the worker entry unloaded');
  assert.ok(worker.every(file => packer.includes(file) || file === ENTRIES['./pack/worker']), 'the worker entry loads only what zorzajs/pack does');
  const deviceFree = ['src/gpu/texture-levels.ts', 'src/gpu/block-formats.ts'];
  assert.ok(packer.every(file => !file.startsWith('src/gpu/') || deviceFree.includes(file)), 'only the texture level arithmetic and the block-format table of src/gpu');
  assert.ok(packer.every(file => file !== 'src/engine.ts' && !file.startsWith('src/2d/') && !file.startsWith('shaders/')));
  assert.ok(packer.filter(file => file.startsWith('src/render/')).every(file => file === 'src/render/lines.ts'), 'only the line kinds, as types');
  for (const [entry, file] of Object.entries(ENTRIES)) {
    if (entry === './pack' || entry === './pack/worker' || entry === './pack/analyze') continue;
    if (entry === './exchange') continue;
    // Assets are named by their SHA-256, which the packer has.
    if (entry === './snapshot') {
      assert.deepEqual([...reach(join(ROOT, file))].map(rel).filter(f => f.startsWith('src/pack/')), ['src/pack/sha256.ts']);
      continue;
    }
    assert.ok([...reach(join(ROOT, file))].map(rel).every(f => !f.startsWith('src/pack/')), `${entry} reaches the packer`);
  }
});

test('the exchange entry loads only the PNG writer and its compressor from the packer', () => {
  // Type-only imports are erased; the glTF export writes PNG images with the packer's writer.
  const runtime = new Set<string>();
  const queue = [join(ROOT, ENTRIES['./exchange'])];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (runtime.has(file)) continue;
    runtime.add(file);
    for (const r of findImports(parseSource(readFileSync(file, 'utf8')))) {
      if (!r.typeOnly && (r.specifier.startsWith('./') || r.specifier.startsWith('../'))) queue.push(resolve(dirname(file), r.specifier));
    }
  }
  assert.deepEqual([...runtime].map(rel).filter(f => f.startsWith('src/pack/')).sort(),
    ['src/pack/deflate-format.ts', 'src/pack/deflate.ts', 'src/pack/limits.ts', 'src/pack/png-write.ts']);
});

test('the materials entry loads only core at run time, and no other entry reaches it', () => {
  // Type-only imports are erased: what an application loads with zorzajs/materials is its own module and core's.
  const runtime = new Set<string>();
  const queue = [join(ROOT, ENTRIES['./materials'])];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (runtime.has(file)) continue;
    runtime.add(file);
    for (const r of findImports(parseSource(readFileSync(file, 'utf8')))) {
      if (!r.typeOnly && (r.specifier.startsWith('./') || r.specifier.startsWith('../'))) queue.push(resolve(dirname(file), r.specifier));
    }
  }
  assert.deepEqual([...runtime].map(rel).filter(f => !f.startsWith('src/materials/')), ['src/core/assert.ts', 'src/core/errors-link.ts']);
  for (const [entry, file] of Object.entries(ENTRIES)) {
    if (entry === './materials') continue;
    assert.ok([...reach(join(ROOT, file))].map(rel).every(f => !f.startsWith('src/materials/')), `${entry} reaches the materials entry`);
  }
});

test('the WebGPU flag globals the sources use are declared, on every path that uses them', () => {
  const declarations = readFileSync(join(ROOT, 'src/gpu/webgpu-constants.d.ts'), 'utf8');
  const declared = new Set<string>();
  for (const m of declarations.matchAll(/interface (GPU\w+) \{([^}]*)\}/g)) {
    assert.match(declarations, new RegExp(`declare var ${m[1]}: ${m[1]};`));
    for (const member of m[2].matchAll(/readonly (\w+): number;/g)) declared.add(`${m[1]}.${member[1]}`);
  }
  const flags = /^GPU(?:BufferUsage|TextureUsage|ShaderStage|MapMode|ColorWrite)$/;
  const users = new Set<string>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) {
        walkSource(parseSource(readFileSync(path, 'utf8')), node => {
          if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression) || !flags.test(node.expression.text)) return;
          const member = `${node.expression.text}.${node.name.text}`;
          users.add(path);
          assert.ok(declared.has(member), `${rel(path)} uses ${member}, which src/gpu/webgpu-constants.d.ts does not declare`);
        });
      }
    }
  };
  walk(join(ROOT, 'src'));
  walk(join(ROOT, 'shaders'));
  assert.ok(users.size > 0);
  // A game's compiler sees the declarations only through a `/// <reference path>` (src/gpu/gpu.ts holds it).
  const constants = join(ROOT, 'src/gpu/webgpu-constants.d.ts');
  for (const file of Object.values(ENTRIES)) {
    const reached = reach(join(ROOT, file));
    const using = [...reached].filter(f => users.has(f));
    if (using.length > 0) assert.ok(reached.has(constants), `${file} reaches ${rel(using[0])}, but no reference brings in src/gpu/webgpu-constants.d.ts`);
  }
});
