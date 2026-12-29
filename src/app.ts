// Short path to the first interactive 3D scene. The engine remains responsible for resource ownership.
import { appControls, type AppControls } from './core/app-controls.ts';
import { fail } from './core/assert.ts';
import { createEngine, updateCamera } from './engine.ts';
import { ENGINE_KEYS, GPU_KEYS, SCENE_KEYS } from './option-keys.ts';
// development only {
import { checkNames } from './core/check-names.ts';
// } development only
import type { Camera, CameraOptions, Engine, EngineOptions, MaterialDesc, Scene, SceneInput, SceneOptions } from './engine.ts';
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

// The keys createApp3D copies from each options object (option-keys.ts has the engine's and the scene's). `satisfies`
// keeps every list equal to its type's keys, so an option that is added cannot be left behind: the type check fails
// here. A key createApp3D does not take belongs in an Exclude of the type and must be refused by name.
export { ENGINE_KEYS, GPU_KEYS, SCENE_KEYS };
/** What belongs in the content of engine.createScene: refused by name. */
export const CONTENT_KEYS = {
  meshes: 1, materials: 1, textures: 1, lights: 1, statics: 1, models: 1, lightmaps: 1,
} satisfies Record<keyof SceneInput, 1>;
export const CAMERA_KEYS = {
  position: 1, target: 1, up: 1, projection: 1, fovY: 1, height: 1, near: 1, far: 1, safeArea: 1, mask: 1,
} satisfies Record<keyof CameraOptions, 1>;
export const GEOMETRY_KEYS = {
  name: 1, material: 1, positions: 1, indices: 1, normals: 1, uvs: 1, pick: 1, stretch: 1,
} satisfies Record<keyof NamedGeometry | 'name', 1>;
export const MATERIAL_KEYS = {
  name: 1, color: 1, alpha: 1, emissive: 1, roughness: 1, metallic: 1, normalScale: 1, occlusionStrength: 1, occlusion: 1, bump: 1,
  alphaMode: 1, alphaToCoverage: 1, alphaHash: 1, depthBias: 1, depthTest: 1, depthWrite: 1, volumeFade: 1, alphaCutoff: 1,
  doubleSided: 1, hook: 1, hookParams: 1, hookTextures: 1, shader: 1, unlit: 1, specular: 1, ior: 1, clearcoat: 1, sheen: 1,
  diffuseRoughness: 1, iridescence: 1, anisotropy: 1, impostor: 1, glass: 1, fog: 1, colorTexture: 1, normalTexture: 1,
  ormTexture: 1, emissiveTexture: 1, wrap: 1, sampler: 1, uvScaleOffset: 1, normalUv: 1, ormUv: 1, emissiveUv: 1, uvBaked: 1,
  secondaryUv: 1, animatedUv: 1, colorUv: 1, reactive: 1,
} satisfies Record<keyof MaterialDesc, 1>;

// Options may come from class getters. Copy the declared fields once, leaving unrelated getters untouched.
function snapshot<T extends object>(source: T, keys: Record<keyof T, 1>): T {
  const out = {} as T;
  for (const key in keys) {
    const value = source[key as keyof T];
    if (value !== undefined) out[key as keyof T] = value;
  }
  return out;
}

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

  // development only {
  // The snapshots below copy the known names only, so a misspelt one would be gone before the engine could refuse it.
  checkNames(settings, ENGINE_KEYS, 'createApp3D', 'engine.', 'option');
  if (settings.gpu !== undefined && settings.gpu !== null) checkNames(settings.gpu, GPU_KEYS, 'createApp3D', 'engine.gpu.', 'option');
  // } development only
  // Snapshot the descriptions before requesting a device. Getters are evaluated once, including names.
  const engineOptions = snapshot<EngineOptions>(settings, ENGINE_KEYS);
  if (backend !== undefined) {
    if (engineOptions.backend !== undefined) fail('createApp3D: set backend only once, either at the top level or in engine');
    engineOptions.backend = backend;
  }
  if (engineOptions.gpu !== undefined) {
    record(engineOptions.gpu, 'engine.gpu');
    engineOptions.gpu = snapshot(engineOptions.gpu, GPU_KEYS);
  }
  if (setup) {
    for (const key in CONTENT_KEYS) {
      if (key in setup) fail(`createApp3D: scene.${key} belongs in the content passed to engine.createScene`);
    }
  }
  // development only {
  if (setup) checkNames(setup, SCENE_KEYS, 'createApp3D', 'scene.', 'option');
  // } development only
  const sceneOptions = setup && snapshot(setup, SCENE_KEYS);
  const cameraOptions = view && snapshot(view, CAMERA_KEYS);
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
    // development only {
    checkNames(material, MATERIAL_KEYS, `createApp3D: objects.${name}.material`);
    // } development only
    const shape = snapshot<NamedGeometry & { name?: string }>(geometry, GEOMETRY_KEYS);
    const surface = snapshot(material, MATERIAL_KEYS);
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
