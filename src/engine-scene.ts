// Engine.createScene installs the public methods after loading the scene runtime.

import type { Scene } from './engine.ts';
import { fail } from './core/assert.ts';
import { readTransformRotation, type InstanceTransform } from './scene/instance-transform.ts';
import type { RenderScene } from './render/renderer.ts';
import { arenaMesh, checkLightCulling, materialSlot, type RenderBackend, type SceneCore } from './render/backend.ts';
import { ALL_VISIBILITY } from './scene-contract/views.ts';
import { freeJoints, markJoints } from './render/joints.ts';
import { I_JOINT_OFFSET, INSTANCE_FLOATS } from './render/instance-layout.ts';
import type { Many } from './scene/many.ts';
import type { ParticleSystemCore } from './fx/particle-system.ts';
import {
  checkUniformMeshScale, despawnDynamic, markDirty, markDirtyRange, markFieldsRange, markStretchedRange,
  setDynamicScale,
  setDynamicMaterial, setDynamicVisible, spawnDynamic, viewVisibleOf, writeUniformScale, type DynamicSet,
} from './render/dynamic-draws.ts';
import {
  createAttachments, ensureSlots, type Attachments,
} from './scene/attachments.ts';
import type { SceneEditor } from './scene/edits.ts';
import type { MeshPicker, PickInstances } from './scene/mesh-picking.ts';
import type { LinePicker } from './scene/line-picking.ts';
import { resetPrimitiveHit } from './scene/pick-hits.ts';
import type { LightCulling } from './render/cluster-lights.ts';
import { makeParamsClass, type Params } from './scene/params-object.ts';
import type { ScreenParamValues as ScreenValues } from './render/screen-hooks.ts';
import { MaterialEntry, materialObjects } from './scene/material-object.ts';
import { LIGHT_LAYERS } from './render/frame-uniforms.ts';
import type { Camera } from './scene-contract/camera.ts';
import { addObject, createObjectRoot, objectAt, releaseObjects, type ObjectOps, type ObjectRoot } from './scene/instance.ts';
import { manyHosts } from './scene/many-hook.ts';
import { closestNames, indexByName, namedObjects } from './scene/object-names.ts';
import { addLight, createLightRoot, destroyLights, type LightRoot } from './scene/light-object.ts';
import type { Groups } from './scene/groups.ts';

export { decodeTextures } from './render/texture-decode.ts';

/** What a live scene's methods reach; destroy() sets it to null, so a destroyed Scene object holds none of it. */
interface SceneState {
  readonly renderer: RenderBackend;
  readonly internal: SceneCore;
  readonly dyn: DynamicSet;
  readonly att: Attachments;
  readonly poseScratch: Float64Array;
}

/** The joints and transforms of a destroyed scene: writes land nowhere. */
const NO_FLOATS = new Float32Array(0);

function destroyedScene(what: string): never {
  return fail(`${what}: the scene was destroyed`);
}

/**
 * A negative uniform scale requires a stretch-capable mesh. Check before writing so a refused scale leaves the
 * slot as it was. Allocation-free.
 */
function refuseNegativeScale(st: SceneState, slot: number, s: number): void {
  if (s < 0 && !st.dyn.st?.capable[slot]) checkUniformMeshScale(st.dyn.mesh[slot], st.internal.arena.names, s, s, s);
}

function writeNamedTransform(st: SceneState, slot: number, transform: InstanceTransform, rotation: ArrayLike<number> | undefined): void {
  const dyn = st.dyn, t = dyn.transforms, o = slot * 8;
  const { position, scale } = transform;
  if (position === undefined && rotation === undefined && scale === undefined) return;
  // The scale first: a refused one leaves the slot as it was.
  if (typeof scale === 'number') {
    refuseNegativeScale(st, slot, scale);
    if (dyn.st === null) t[o + 3] = scale;
    else writeUniformScale(dyn, slot, scale);
  } else if (scale !== undefined) {
    setDynamicScale(dyn, slot, scale[0], scale[1], scale[2], st.internal.arena.names);
  }
  if (position !== undefined) {
    t[o] = position[0]; t[o + 1] = position[1]; t[o + 2] = position[2];
  }
  if (rotation !== undefined) {
    t[o + 4] = rotation[0]; t[o + 5] = rotation[1]; t[o + 6] = rotation[2]; t[o + 7] = rotation[3];
  }
  markDirty(dyn, slot);
}

/** `release` is the engine's part of destroy(): it frees the GPU side and forgets the scene. */
export function wrapScene(
  renderer: RenderBackend, internal: SceneCore, release: (scene: Scene, internal: SceneCore) => void, fx: ParticleSystemCore | null = null,
  picker: MeshPicker | null = null, editor: SceneEditor | null = null,
  // Picking's code, loaded by createScene once MeshDesc.pick or SceneOptions.lines asks for it.
  meshPicking: typeof import('./scene/mesh-picking.ts') | null = null, linePicking: typeof import('./scene/line-picking.ts') | null = null,
  // The canvas, and the camera of the last frame drawn into it when it showed `scene` (the objects' pointer events).
  view: { readonly canvas: HTMLCanvasElement | OffscreenCanvas; camera(scene: Scene): Pick<Camera, 'invViewProj'> | import('./scene-contract/views.ts').PointerViews | null } | null = null,
  // Whether createScene was given its lights as a record (src/scene/named.ts).
  lightsByName = false,
  materialNames: (string | undefined)[] = [],
  models?: import('./engine-models.ts').SceneModels,
  volumeObjects?: typeof import('./scene/volume-object.ts').volumeObjects,
  editableMaterials?: typeof import('./engine-edits.ts').editableMaterials,
  groupModule?: typeof import('./scene/groups.ts'),
): Scene {
  const att = createAttachments();
  ensureSlots(att, internal.dynamic.capacity);
  let st: SceneState | null = { renderer, internal, dyn: internal.dynamic, att, poseScratch: new Float64Array(7) };
  let lightCulling: LightCulling = internal.clusters.mode;
  let linePicker: LinePicker | null = null;
  let volumes: Scene['volumes'] | undefined;
  // The blocks of addMany, which a pick names by. Each takes new slots, so they stay in slot order.
  const blocks: Many[] = [];
  // pick()'s view of the dynamic slots, refilled on each call (their arrays are replaced when storage grows). It
  // holds the scene's storage, so it belongs to this scene and goes with it.
  let pickView: { -readonly [K in keyof PickInstances]: PickInstances[K] } | null = null;
  editor?.onPublished(plan => {
    plan.addMaterials.descs.forEach((m, i) => { materialNames[plan.addMaterials.first + i] = m.name; });
    for (const index of plan.release.materials) materialNames[index] = undefined;
  });
  function meshIndex(name: string): number {
    const internal = (st ?? destroyedScene('add')).internal;
    const i = internal.meshNames?.get(name) ?? internal.arena.names.get(name);
    if (i !== undefined) return i;
    const near = closestNames(name, [...internal.arena.names.keys(), ...(internal.meshNames?.keys() ?? [])]);
    return fail('no mesh named ' + name + (near.length ? '. Did you mean ' + near.join(', ') + '?' : ''));
  }
  function spawnInstance(mesh: number | string, options: Parameters<ObjectOps['spawn']>[1]): number {
    const s = st ?? destroyedScene('add');
    const content = typeof mesh === 'string' ? meshIndex(mesh) : mesh;
    // An editable scene's arena has indices of its own for the meshes edits added (SceneCore.meshArena).
    const index = arenaMesh(s.internal, content);
    if (index < 0) fail(`spawn: mesh ${content} is not in the scene (not published yet, or released)`);
    const hasPose = options !== undefined && (options.position !== undefined || options.quaternion !== undefined || options.euler !== undefined || options.scale !== undefined);
    const rotation = hasPose ? readTransformRotation(options, s.poseScratch) : undefined;
    // The scale's refusal (refuseNegativeScale, setDynamicScale), before a slot is taken. A number has no components
    // (scale[k] is undefined), so it stands for all three.
    const scale = options?.scale as (ArrayLike<number> & number) | undefined;
    if (scale !== undefined && s.dyn.st?.listed[index] !== 1) {
      checkUniformMeshScale(index, s.internal.arena.names, scale[0] ?? scale, scale[1] ?? scale, scale[2] ?? scale);
    }
    // An editable scene's material set has slots of its own for the materials edits added (SceneCore.materialSlot).
    const opts = options?.materials === undefined || s.internal.materialSlot === undefined ? options : inMaterialSlots(s.internal, options, options.materials);
    // Validate before allocating a slot. Storage growth may replace both transforms and handles.
    const slot = spawnDynamic(s.dyn, s.internal.arena, s.internal.materials, index, opts);
    if (hasPose) writeNamedTransform(s, slot, options, rotation);
    return s.dyn.handles[slot];
  }
  // The objects of scene.add (src/scene/instance.ts), made with the first one.
  let objects: ObjectRoot | null = null;
  const objectRoot = (): ObjectRoot => objects ??= createObjectRoot((st ?? destroyedScene('add')).dyn, att, st!.internal, {
    spawn: spawnInstance,
    setMaterial(slot, material, submesh) {
      const s = st ?? destroyedScene('setMaterial');
      setDynamicMaterial(s.dyn, s.internal.arena, s.internal.materials, slot, liveMaterial(s.internal, typeof material === 'string' ? indexByName(materialNames, material, 'material') : material, 'material'), submesh, s.internal.dynamicResources.pipelines);
    },
    materialOf(slot) {
      const map = (st ?? destroyedScene('material')).internal.materialSlot;
      const index = map === undefined ? slot : map.indexOf(slot);
      return materialNames[index] ?? index;
    },
    tags: (object) => groupTable('tags').tags(object),
    pickable: (mesh) => picker !== null && picker.meshes[mesh] != null,
    pick: (ray, hit, mask) => scene.pick(ray, hit, mask),
    canvas: view?.canvas ?? (null as unknown as HTMLCanvasElement),
    camera: () => (view === null ? null : view.camera(scene)),
  });
  let screenObject: Scene['screen'] = null;
  const labelHost: Scene['labelHost'] = { canvas: view?.canvas ?? null, labels: null };
  let materials: ReturnType<typeof materialObjects> | undefined;
  // scene.lights, made at its first read or the first addLight.
  let lights: LightRoot | null = null;
  const lightRoot = (what: string): LightRoot => {
    const s = st ?? destroyedScene(what);
    if (lights !== null) return lights;
    lights = createLightRoot(s.internal.lights, lightsByName);
    lights.tags = (light) => groupTable('tags').tags(light);
    return lights;
  };
  // Groups and tags (src/scene/groups.ts), made at the first call.
  let groups: Groups | null = null;
  const groupTable = (what: string): Groups => {
    const s = st ?? destroyedScene(what);
    return groups ??= (groupModule ?? fail(`${what}: the scene was created without SceneOptions.groups`)).createGroups({
      dyn: s.dyn, att, meshNames: s.internal.arena.names, objects: () => objects, lights: () => lights,
    });
  };
  const scene: Scene = {
    labelHost,
    get destroyed() { return st === null; },
    add(mesh, options) {
      const root = objectRoot();
      return typeof mesh === 'string' && models?.byName.has(mesh)
        ? models.add(scene, root, mesh, options) : addObject(root, mesh, options);
    },
    get lights() { return lightRoot('lights').lights; },
    addLight(light) { return addLight(lightRoot('addLight'), light); },
    createGroup(options) { return groupTable('createGroup').create(options); },
    findByName(name) { return groupTable('findByName').findByName(name); },
    findAllByName(name) { return groupTable('findAllByName').findAllByName(name); },
    findById(id) { return groupTable('findById').findById(id); },
    findByTag(query) { return groupTable('findByTag').findByTag(query); },
    tags(object) { return groupTable('tags').tags(object); },
    // The WebGPU record, or the WebGL 2 one in its place (the getter's documentation says to check `backend`).
    get internal() { return (st ?? destroyedScene('internal')).internal as RenderScene; },
    get attachments() { return (st ?? destroyedScene('attachments')).att; },
    get joints() { return st !== null ? st.internal.joints : NO_FLOATS; },
    get transforms() { return st !== null ? st.dyn.transforms : NO_FLOATS; },
    get stretch() { return st !== null && st.dyn.st !== null ? st.dyn.st.ratios : NO_FLOATS; },
    get fields() { return st !== null && st.dyn.fields !== null ? st.dyn.fields.values : NO_FLOATS; },
    get fieldStride() { return st !== null && st.dyn.fields !== null ? st.dyn.fields.layout.floats : 0; },
    fieldOffset(name) {
      const fl = st === null ? null : st.dyn.fields;
      if (fl === null) return -1;
      for (const f of fl.layout.fields) if (f.name === name) return f.offset;
      return -1;
    },
    markFields(first, count) {
      if (st !== null) markFieldsRange(st.dyn, first, count);
    },
    clearColor: internal.clearColor,
    fog: internal.fog,
    get volumeCaps() { return st?.internal.volumes?.caps ?? null; },
    get irradianceGridCaps() { return st?.internal.irradianceGrid?.caps ?? null; },
    updateIrradianceGrid(update) {
      const { irradianceGrid } = (st ?? destroyedScene('updateIrradianceGrid')).internal;
      (irradianceGrid ?? fail('updateIrradianceGrid: no live grid')).update(update);
    },
    get volumes() {
      if (!st) destroyedScene('volumes');
      return volumes ??= volumeObjects
        ? volumeObjects(() => (st ?? destroyedScene('volumes')).internal.volumes)
        : namedObjects([], () => fail('no volumes in the scene'), 'volume');
    },
    ambient: internal.ambient,
    particles: fx !== null ? fx.api : null,
    addEmitter(kind, options) {
      if (!st) destroyedScene('addEmitter');
      if (!fx) return fail('addEmitter: declare particle kinds in SceneOptions.particles');
      return fx.addEmitter(kind, options);
    },
    get instancesAlive() { return st !== null ? st.dyn.alive - st.dyn.reserved : 0; },
    // The statics a renderer spawned are not the game's instances (DynamicSet.reserved).
    maxInstances: internal.dynamic.maxSlots - 1 - internal.dynamic.reserved,
    generationLimit: internal.dynamic.genLimit,
    exposure: 1,
    envIntensity: 1,
    markMoved(first, count) {
      if (st !== null) markDirtyRange(st.dyn, first, count);
    },
    markStretched(first, count) {
      if (st !== null) markStretchedRange(st.dyn, first, count);
    },
    get materials() {
      if (!st) destroyedScene('materials');
      if (materials) return materials;
      const core = () => (st ?? destroyedScene('materials')).internal;
      const slots = st.internal.materialSlot;
      return materials = editor && editableMaterials && slots
        ? editableMaterials(core, editor, slots, MaterialEntry)
        : materialObjects(core);
    },
    get screen() {
      if (screenObject !== null) return screenObject;
      const chain = st?.internal.chain, single = st?.internal.screen?.values;
      // The values a game may set: the single hook's, or each pass's but water's, which the Water object writes.
      const named = new Map<string, ScreenValues>();
      if (chain) { for (const p of chain.plan.passes) if (!p.values.water) named.set(p.name, p.values); }
      else if (single && !single.water) named.set(single.def.name, single);
      if (named.size === 0) return null;
      const made = new Map<string, { readonly params: Params }>();
      const pass = (name: string): { readonly params: Params } => {
        const known = made.get(name);
        if (known) return known;
        const values = named.get(name);
        if (!values) return fail(`scene.screen.pass: no screen pass is called '${name}' (${[...named.keys()].join(', ')})`);
        const entry = { params: screenParamsObject(values) };
        made.set(name, entry);
        return entry;
      };
      // `params` is the one pass's whose hook declares parameters, or the only pass's: a field, so reading it each
      // frame allocates nothing.
      const declared = [...named].filter(([, v]) => v.def.params.length > 0).map(([name]) => name);
      if (declared.length > 1) {
        return screenObject = {
          get params(): Params {
            return fail(`scene.screen.params: several passes have parameters; use scene.screen.pass(name) (${declared.join(', ')})`);
          },
          pass,
        };
      }
      return screenObject = { params: pass(declared[0] ?? [...named.keys()][0]).params, pass };
    },
    setLayerIntensity(layer, value) {
      if (st !== null && layer >= 0 && layer < LIGHT_LAYERS) st.internal.layers[layer] = value;
    },
    get lightCulling() { return st !== null ? st.internal.clusters.mode : lightCulling; },
    set lightCulling(mode: LightCulling) {
      if (st === null) return;
      checkLightCulling(mode);
      st.internal.clusters.mode = mode;
    },
    allocateJoints(count) {
      const s = st ?? destroyedScene('allocateJoints');
      return s.renderer.allocateJoints(s.internal, count);
    },
    freeJoints(first, count) {
      if (st !== null) freeJoints(st.internal, first, count);
    },
    markJoints(first, count) {
      if (st !== null) markJoints(st.internal, first, count);
    },
    pick(ray, hit, mask = ALL_VISIBILITY) {
      if (st === null) return false;
      if (picker === null) fail('pick: no mesh of the scene says pick: true');
      const dyn = st.dyn;
      // Through a camera view's mask (CameraView.mask), the placements whose visibility bits it admits.
      // Every field of the view that changes is written below; these do not.
      const v = pickView ??= { recordWords: INSTANCE_FLOATS, jointWord: I_JOINT_OFFSET, blocks } as unknown as { -readonly [K in keyof PickInstances]: PickInstances[K] };
      v.count = dyn.count; v.handles = dyn.handles; v.mesh = dyn.mesh; v.visible = viewVisibleOf(dyn, mask);
      v.staticSlot = dyn.staticSlot;
      v.transforms = dyn.transforms; v.stretch = dyn.st !== null ? dyn.st.ratios : NO_FLOATS;
      v.joints = st.internal.joints; v.records = dyn.recordsU32; v.firstItem = dyn.firstItem;
      const found = meshPicking!.pickMeshes(picker, ray, v, hit, mask);
      hit.object = found && objects !== null ? objectAt(objects, picker.handle) : null;
      return found;
    },
    get pickBytes() { return picker !== null && st !== null ? picker.bytes : 0; },
    createGuides(options) {
      // Not async: a destroyed scene or one without lines throws at the call, as createLines does.
      const s = st ?? destroyedScene('createGuides');
      if (s.internal.lines === null) fail('createGuides: the scene was created without SceneOptions.lines');
      return import('./scene/guides.ts').then(({ createGuides }) => {
        if (st === null) destroyedScene('createGuides');
        return createGuides({ scene, picker }, options);
      });
    },
    createLines(desc, options) {
      const s = st ?? destroyedScene('createLines');
      if (s.internal.lines === null) fail('createLines: the scene was created without SceneOptions.lines');
      return s.renderer.createLines(s.internal, desc, options);
    },
    pickLines(camera, viewport, cx, cy, hit, slop = 0) {
      if (st === null) { resetPrimitiveHit(hit); return false; }
      const lines = st.internal.lines;
      if (lines === null) fail('pickLines: the scene was created without SceneOptions.lines');
      return linePicking!.pickLineSets(linePicker ??= linePicking!.createLinePicker(), lines, camera, viewport, cx, cy, hit, slop);
    },
    edit() {
      if (st === null) destroyedScene('edit');
      if (editor === null) fail('edit: the scene was created without SceneOptions.editable');
      return editor.edit();
    },
    destroy() {
      const s = st;
      if (s === null) return;
      lightCulling = s.internal.clusters.mode;
      screenObject = null;
      models?.destroy();
      groups?.destroy();
      groups = null;
      st = null;
      materials = volumes = undefined;
      pickView = null;
      blocks.length = 0;
      if (objects !== null) { releaseObjects(objects); objects = null; }
      if (lights !== null) destroyLights(lights);
      // Its queued edits fail and a prepared one is discarded before the scene's GPU side goes.
      editor?.destroy();
      editor = null; // it reaches the scene's content and arenas
      if (fx !== null) fx.release();
      // The labels go with their elements (createLabels).
      labelHost.labels?.release();
      labelHost.canvas = null;
      release(scene, s.internal);
    },
  };
  // addMany (src/scene/many.ts) reaches the scene through this hook.
  manyHosts.set(scene, {
    dyn: () => (st === null ? null : st.dyn),
    reserve(mesh, count) {
      const s = st ?? destroyedScene('addMany');
      if (models && typeof mesh === 'string') mesh = models.many(mesh);
      const content = typeof mesh === 'string' ? meshIndex(mesh) : mesh;
      const index = arenaMesh(s.internal, content);
      if (index < 0) fail(`addMany: mesh ${content} is not in the scene`);
      // New slots at the end of the storage: free ones are reused oldest first, so they would not follow each other.
      const first = s.dyn.count;
      if (count > s.dyn.maxSlots - first) fail(`addMany: no room for a block of ${count} instances (raise SceneOptions.maxInstances)`);
      for (let i = 0; i < count; i++) spawnDynamic(s.dyn, s.internal.arena, s.internal.materials, index, undefined, true);
      return first;
    },
    own(block) {
      for (let i = blocks.length - 1; i >= 0; i--) if (!blocks[i].alive) blocks.splice(i, 1);
      blocks.push(block);
    },
    moved(first, count) {
      if (st !== null) markDirtyRange(st.dyn, first, count);
    },
    show(slot, v) { if (st !== null) setDynamicVisible(st.dyn, st.internal.arena, slot, v); },
    remove(h) { if (st !== null) despawnDynamic(st.dyn, h); },
    editing: () => ({ internal: (st ?? destroyedScene('selectRect')).internal, picker, blocks, objects }),
  });
  return scene;
}

/**
 * The slot of content material `material` in the scene's set (SceneCore.materialSlot): the index itself on a scene
 * without edits, whose calls check the range; on an editable one a material not in the scene throws, naming `call`.
 */
function liveMaterial(core: SceneCore, material: number, call: string): number {
  if (core.materialSlot === undefined) return material;
  const slot = materialSlot(core, material);
  return slot >= 0 ? slot : fail(`${call}: material ${material} is not in the scene (not published yet, or released)`);
}

/**
 * `options` with `materials` (its AddOptions.materials) as slots of an editable scene's set: itself when every one
 * is its own slot, as the build's materials are, else a copy (a spawn naming a material an edit added allocates it).
 */
function inMaterialSlots<O extends { readonly materials?: readonly number[] }>(core: SceneCore, options: O, materials: readonly number[]): O {
  let same = true;
  for (let k = 0; k < materials.length; k++) if (liveMaterial(core, materials[k], 'spawn') !== materials[k]) same = false;
  return same ? options : { ...options, materials: materials.map((m) => liveMaterial(core, m, 'spawn')) };
}

/** The live Params over one screen hook's values (Scene.screen). */
function screenParamsObject(values: ScreenValues): Params {
  const input = new Float64Array(4);
  const ScreenParams = makeParamsClass<ScreenValues>(values.def.params, {
    input, base: () => 0, values: v => v.data, where: v => v.def.name,
    write(v, p) {
      for (let k = 0; k < p.width; k++) {
        const x = Math.fround(input[k]), i = p.offset + k;
        if (v.data[i] !== x) { v.data[i] = x; v.dirty = true; }
      }
    },
  });
  return new ScreenParams(values);
}
