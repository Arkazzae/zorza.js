// Short path to the first interactive 3D scene. The engine remains responsible for resource ownership.
import { appControls, type AppControls } from './core/app-controls.ts';
import { fail } from './core/assert.ts';
import { createEngine, updateCamera } from './engine.ts';
import type { Camera, CameraOptions, Engine, EngineOptions, MaterialDesc, Scene, SceneOptions } from './engine.ts';
import type { NamedGeometry } from './scene-contract/content-types.ts';
import type { Instance } from './scene/instance.ts';

/** One indexed geometry and its material. The object's key names both resources. */
export interface AppObject3D {
  readonly geometry: Omit<NamedGeometry, 'material'>;
  readonly material: MaterialDesc;
}

/** Configure the engine and first scene without starting the animation loop. */
export interface AppOptions3D<K extends string = string> {
  /** Choose a backend here or in engine.backend, once. */
  readonly backend?: EngineOptions['backend'];
  readonly engine?: EngineOptions;
  /** The second argument of engine.createScene. */
  readonly scene?: SceneOptions;
  readonly camera?: CameraOptions;
  /** One live instance per own enumerable key. */
  readonly objects?: Readonly<Record<K, AppObject3D>>;
}

/** A ready 3D scene with the same object keys as the input. */
export interface App3D<K extends string = string> extends AppControls {
  readonly engine: Engine;
  readonly scene: Scene;
  readonly camera: Camera;
  readonly objects: Readonly<Record<K, Instance>>;
}

function record(value: unknown, path: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`createApp3D: ${path} must be an object`);
}

// Options may come from class getters. Copy the declared fields once, leaving unrelated getters untouched.
function snapshot<T extends object>(source: T, keys: readonly (keyof T)[]): T {
  const out = {} as T;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

const materialFields: readonly (keyof MaterialDesc)[] = [
  'name', 'color', 'alpha', 'emissive', 'roughness', 'metallic', 'normalScale', 'occlusionStrength', 'occlusion', 'bump', 'alphaMode', 'alphaToCoverage', 'alphaHash', 'depthBias', 'depthTest', 'depthWrite',
  'volumeFade', 'alphaCutoff', 'doubleSided', 'hook', 'hookParams', 'hookTextures', 'shader', 'unlit', 'specular',
  'ior', 'clearcoat', 'sheen', 'diffuseRoughness', 'iridescence', 'anisotropy', 'impostor', 'glass', 'fog', 'colorTexture', 'normalTexture', 'ormTexture', 'emissiveTexture',
  'wrap', 'sampler', 'uvScaleOffset', 'normalUv', 'ormUv', 'emissiveUv', 'uvBaked', 'secondaryUv', 'animatedUv', 'colorUv',
];

/**
 * Create an engine, a scene and a camera ready for picking at the current canvas size.
 * Call app.start(update) to draw continuously. Call app.destroy() to release everything.
 * @throws EngineError for conflicting names or backend options, or when scene creation fails.
 */
export async function createApp3D<K extends string = never>(
  canvas: HTMLCanvasElement | OffscreenCanvas, options: AppOptions3D<K> = {},
): Promise<App3D<K>> {
  record(options, 'options');
  const { backend, engine: settings = {}, scene: setup, camera: view, objects: given } = options;
  record(settings, 'engine');
  if (setup !== undefined) record(setup, 'scene');
  if (view !== undefined) record(view, 'camera');
  if (given !== undefined) record(given, 'objects');

  // Snapshot the descriptions before requesting a device. Getters are evaluated once, including names.
  const engineOptions = snapshot<EngineOptions>(settings, ['backend', 'tier', 'knobs', 'msaa', 'fixedDt', 'timestamps', 'transparent', 'onError', 'gpu']);
  if (backend !== undefined) {
    if (engineOptions.backend !== undefined) fail('createApp3D: set backend only once, either at the top level or in engine');
    engineOptions.backend = backend;
  }
  if (engineOptions.gpu !== undefined) {
    record(engineOptions.gpu, 'engine.gpu');
    engineOptions.gpu = snapshot(engineOptions.gpu, ['powerPreference', 'disableFeatures']);
  }
  if (setup) {
    for (const key of ['meshes', 'materials', 'textures', 'lights', 'statics', 'models', 'lightmaps', 'water']) {
      if (key in setup) fail(`createApp3D: scene.${key} belongs in the content passed to engine.createScene`);
    }
  }
  const sceneOptions = setup && snapshot(setup, [
    'volumes', 'particles', 'irradianceGrid', 'hooks', 'shaders', 'screen', 'screenParams', 'instanceFields',
    'editable', 'dynamicCapacity', 'maxInstances', 'jointCapacity', 'maxLights', 'shadowCasters', 'mergeStatics', 'clusterVisibility',
    'chunkSize', 'keepMergedSources', 'lightCulling', 'fog', 'ambient', 'environment', 'stretch', 'lines', 'lineHooks',
  ]);
  const cameraOptions = view && snapshot(view, ['position', 'target', 'up', 'projection', 'fovY', 'height', 'near', 'far', 'safeArea']);
  const names = Object.keys(given ?? {}) as K[];
  const meshes: Record<string, NamedGeometry> = Object.create(null);
  const materials: Record<string, MaterialDesc> = Object.create(null);
  for (const name of names) {
    if (!name || /^\d+$/.test(name)) fail(`createApp3D: '${name}' is not a non-numeric object name`);
    const item = given![name];
    record(item, `objects.${name}`);
    const { geometry, material } = item;
    record(geometry, `objects.${name}.geometry`);
    record(material, `objects.${name}.material`);
    const shape = snapshot<NamedGeometry & { name?: string }>(geometry, [
      'name', 'material', 'positions', 'indices', 'normals', 'uvs', 'pick', 'stretch',
    ]);
    const surface = snapshot(material, materialFields);
    if ((shape.name !== undefined && shape.name !== name) || (surface.name !== undefined && surface.name !== name)) {
      fail(`createApp3D: geometry and material names must match the object key '${name}'`);
    }
    if (shape.material !== undefined && shape.material !== name) fail(`createApp3D: objects.${name}.geometry.material conflicts with its material`);
    if (!shape.positions || !shape.indices || 'vertices' in geometry) fail(`createApp3D: objects.${name}.geometry needs indexed positions`);
    meshes[name] = { ...shape, material: name };
    materials[name] = surface;
  }

  const engine = await createEngine(canvas, engineOptions);
  try {
    const scene = await engine.createScene(names.length ? { meshes, materials } : {}, sceneOptions);
    const objects: Record<K, Instance> = Object.create(null);
    for (const name of names) objects[name] = scene.add(name);
    const camera = engine.createCamera(cameraOptions);
    updateCamera(camera, Math.max(1, canvas.width), Math.max(1, canvas.height));
    return { engine, scene, camera, objects, ...appControls(engine, scene, camera) };
  } catch (error) {
    engine.destroy();
    throw error;
  }
}
