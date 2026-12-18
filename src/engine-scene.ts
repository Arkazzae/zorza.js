// Engine.createScene installs the public methods after loading the scene runtime.

import type { Scene } from './engine.ts';
import { fail } from './core/assert.ts';
import { readTransformRotation, type InstanceTransform } from './scene/instance-transform.ts';
import type { RenderScene } from './render/renderer.ts';
import { arenaMesh, checkLightCulling, materialSlot, type RenderBackend, type SceneCore } from './render/backend.ts';
import { ALL_VISIBILITY } from './scene-contract/views.ts';
import { freeJoints, markJoints } from './render/joints.ts';
import type { ParticleSystemCore } from './fx/particle-system.ts';
import {
  checkUniformMeshScale, despawnDynamic, handleEpoch, isAliveSince, liveSlot, markDirty, markDirtyRange, markFieldsRange, markStretchedRange, setDynamicField,
  setDynamicMorphWeights, setDynamicScale,
  setDynamicMaterial, setDynamicTint, setDynamicUser, setDynamicUvTransform, setDynamicVisible, spawnDynamic, viewVisibleOf, writeUniformScale, type DynamicSet,
} from './render/dynamic-draws.ts';
import {
  attach, createAttachments, detach, ensureSlots, parentOf, setOffset, type Attachments,
} from './scene/attachments.ts';
import type { SceneEditor } from './scene/edits.ts';
import type { MeshPicker, PickInstances } from './scene/mesh-picking.ts';
import type { LinePicker } from './scene/line-picking.ts';
import { resetPrimitiveHit } from './scene/pick-hits.ts';
import type { LightCulling } from './render/cluster-lights.ts';
import { setHookParam, setTextureTransform } from './render/materials.ts';
import { makeParamsClass } from './scene/params-object.ts';
import { LIGHT_LAYERS } from './render/frame-uniforms.ts';
import type { VolumeDensityRegion } from './render/volume-density.ts';
import type { Camera } from './scene-contract/camera.ts';
import { addObject, createObjectRoot, objectAt, releaseObjects, type ObjectRoot } from './scene/instance.ts';
import { manyHosts } from './scene/many-hook.ts';
import { closestNames, indexByName } from './scene/named.ts';
import { addLight, createLightRoot, destroyLights, type LightRoot } from './scene/light-object.ts';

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
/** Scene.pick's view of the dynamic slots, refilled on each call (their arrays are replaced when storage grows). */
const pickInstances: { -readonly [K in keyof PickInstances]: PickInstances[K] } = {
  count: 0, handles: new Int32Array(0), mesh: new Int32Array(0), visible: new Uint8Array(0), transforms: NO_FLOATS, stretch: NO_FLOATS,
};

function destroyedScene(what: string): never {
  return fail(`${what}: the scene was destroyed`);
}

function finiteFloat(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(Math.fround(value));
}

// The midpoint from the largest finite float32 to 2**128 rounds to infinity.
const F32_OVERFLOW = 2 ** 128 - 2 ** 103;

function checkFloats(what: string, a: number, b: number, c: number, d: number): void {
  if (!finiteFloat(a) || !finiteFloat(b) || !finiteFloat(c) || !finiteFloat(d)) fail(`${what}: expected finite float32 values`);
}

/**
 * setTransform's uniform scale `s` for live slot `slot`: a negative one fails as setScale's does when the slot cannot
 * mirror (its mesh is not listed in SceneOptions.stretch). The callers ask before they write anything, so a refused
 * scale leaves the slot as it was. Allocation-free.
 */
function refuseNegativeScale(st: SceneState, slot: number, s: number): void {
  if (s < 0 && !st.dyn.st?.capable[slot]) checkUniformMeshScale(st.dyn.mesh[slot], st.internal.arena.names, s, s, s);
}

/**
 * The uniform scale of an attachment offset (attach, setAttachmentOffset) for child handle `child`, under
 * refuseNegativeScale's rule, since the resolver writes it, times the parent's scale, to the child's word 3. A dead
 * child, and with `attached` an unattached one, is let through, so attach and setOffset still return their false.
 * Allocation-free.
 */
function refuseNegativeOffset(st: SceneState, child: number, offset: InstanceTransform | ArrayLike<number> | undefined, attached: boolean): void {
  const slot = liveSlot(st.dyn, child);
  if (!offset || slot < 0 || attached && !(st.att.rowOf[slot] >= 0)) return;
  const s = 'length' in offset ? offset[3] : offset.scale;
  if (typeof s === 'number') refuseNegativeScale(st, slot, s);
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
  // Picking's code, loaded by createScene once SceneOptions.pick or SceneOptions.lines asks for it.
  meshPicking: typeof import('./scene/mesh-picking.ts') | null = null, linePicking: typeof import('./scene/line-picking.ts') | null = null,
  // The canvas, and the camera of the last frame drawn into it when it showed `scene` (the objects' pointer events).
  view: { readonly canvas: HTMLCanvasElement | OffscreenCanvas; camera(scene: Scene): Camera | null } | null = null,
  // Whether createScene was given its lights as a record (src/scene/named.ts).
  lightsByName = false,
  materialNames: (string | undefined)[] = [],
  models?: import('./engine-models.ts').SceneModels,
): Scene {
  const att = createAttachments();
  ensureSlots(att, internal.dynamic.capacity);
  let st: SceneState | null = { renderer, internal, dyn: internal.dynamic, att, poseScratch: new Float64Array(7) };
  let lightCulling: LightCulling = internal.clusters.mode;
  let linePicker: LinePicker | null = null;
  function volumeAt(index: number) {
    if (st === null) return;
    const volumes = st.internal.volumes;
    const field = volumes?.fields[index];
    if (field === undefined || volumes === undefined) fail('volume index was not declared by this scene');
    return field;
  }
  function writeVolume(index: number, density: Uint8Array, region?: VolumeDensityRegion): void {
    const field = volumeAt(index);
    if (field !== undefined) st!.internal.volumes!.uploadBytes += field.density.write(density, region);
  }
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
  function spawnInstance(mesh: number | string, options: Parameters<Scene['spawn']>[1]): number {
    const s = st ?? destroyedScene('spawn');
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
    pickable: (mesh) => picker !== null && picker.meshes[mesh] != null,
    pick: (ray, hit) => scene.pick(ray, hit),
    canvas: view?.canvas ?? (null as unknown as HTMLCanvasElement),
    camera: () => (view === null ? null : view.camera(scene)),
  });
  let screenObject: Scene['screen'] = null;
  const labelHost: Scene['labelHost'] = { canvas: view?.canvas ?? null, labels: null };
  // scene.lights, made at its first read or the first addLight.
  let lights: LightRoot | null = null;
  const lightRoot = (what: string): LightRoot => {
    const s = st ?? destroyedScene(what);
    return lights ??= createLightRoot(s.internal.lights, lightsByName);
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
    writeVolume,
    writeVolumeRegion: writeVolume,
    setVolumePose(index, pose) { volumeAt(index)?.setPose(pose); },
    setVolumeMedium(index, medium) { volumeAt(index)?.setMedium(medium); },
    ambient: internal.ambient,
    particles: fx !== null ? fx.api : null,
    addEmitter(kind, options) {
      if (!fx) return fail('addEmitter: declare particle kinds in SceneOptions.particles');
      return fx.addEmitter(kind, options);
    },
    get instancesAlive() { return st !== null ? st.dyn.alive - st.dyn.reserved : 0; },
    // The statics a renderer spawned are not the game's instances (DynamicSet.reserved).
    maxInstances: internal.dynamic.maxSlots - 1 - internal.dynamic.reserved,
    generationLimit: internal.dynamic.genLimit,
    exposure: 1,
    envIntensity: 1,
    spawn: spawnInstance,
    despawn(h) {
      return st !== null && despawnDynamic(st.dyn, h);
    },
    isAlive(h) {
      return st !== null && liveSlot(st.dyn, h) >= 0;
    },
    handleEpoch(h) {
      return st !== null ? handleEpoch(st.dyn, h) : -1;
    },
    isAliveSince(h, epoch) {
      return st !== null && isAliveSince(st.dyn, h, epoch);
    },
    slotOf(h) {
      return st !== null ? liveSlot(st.dyn, h) : -1;
    },
    setTransform(h, transform: InstanceTransform | number, py: number = 0, pz: number = 0,
      qx: number = 0, qy: number = 0, qz: number = 0, qw: number = 1, scale: number = 1) {
      if (st === null) return;
      const dyn = st.dyn, slot = liveSlot(dyn, h);
      if (slot < 0) return;
      const t = dyn.transforms, o = slot * 8;
      if (typeof transform === 'number') {
        checkFloats('setTransform', transform, py, pz, scale);
        checkFloats('setTransform', qx, qy, qz, qw);
        refuseNegativeScale(st, slot, scale);
        t[o] = transform; t[o + 1] = py; t[o + 2] = pz;
        t[o + 4] = qx; t[o + 5] = qy; t[o + 6] = qz; t[o + 7] = qw;
        if (dyn.st === null) t[o + 3] = scale;
        else writeUniformScale(dyn, slot, scale);
      } else {
        writeNamedTransform(st, slot, transform, readTransformRotation(transform, st.poseScratch));
        return;
      }
      markDirty(dyn, slot);
    },
    setPosition(h, px, py, pz) {
      if (st === null) return;
      const dyn = st.dyn, slot = liveSlot(dyn, h);
      if (slot < 0) return;
      // Validate before writing any lane. The hot setter's doubles stay in this call.
      if (typeof px !== 'number' || typeof py !== 'number' || typeof pz !== 'number'
        || !(px > -F32_OVERFLOW && px < F32_OVERFLOW && py > -F32_OVERFLOW && py < F32_OVERFLOW && pz > -F32_OVERFLOW && pz < F32_OVERFLOW)) {
        fail('setPosition: expected finite float32 values');
      }
      const t = dyn.transforms, o = slot * 8;
      t[o] = px; t[o + 1] = py; t[o + 2] = pz;
      markDirty(dyn, slot);
    },
    setRotation(h, axis, radians) {
      if (st === null) return;
      const dyn = st.dyn, slot = liveSlot(dyn, h);
      if (slot < 0) return;
      if (axis !== 'x' && axis !== 'y' && axis !== 'z') fail('setRotation: axis must be x, y or z');
      if (!Number.isFinite(radians)) fail('setRotation: radians must be finite');
      const t = dyn.transforms, o = slot * 8;
      const half = radians * 0.5, sin = Math.sin(half);
      t[o + 4] = axis === 'x' ? sin : 0;
      t[o + 5] = axis === 'y' ? sin : 0;
      t[o + 6] = axis === 'z' ? sin : 0;
      t[o + 7] = Math.cos(half);
      markDirty(dyn, slot);
    },
    syncBody(h, world, body, interpolate = true) {
      if (st === null) return false;
      const dyn = st.dyn, slot = liveSlot(dyn, h), pose = st.poseScratch;
      if (slot < 0 || !world.writePose(body, pose, interpolate)) return false;
      const t = dyn.transforms, o = slot * 8;
      t[o] = pose[0]; t[o + 1] = pose[1]; t[o + 2] = pose[2];
      t[o + 4] = pose[3]; t[o + 5] = pose[4]; t[o + 6] = pose[5]; t[o + 7] = pose[6];
      markDirty(dyn, slot);
      return true;
    },
    markMoved(first, count) {
      if (st !== null) markDirtyRange(st.dyn, first, count);
    },
    setScale(h, sx, sy, sz) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot < 0) return;
      checkFloats('setScale', sx, sy, sz, 0);
      setDynamicScale(st.dyn, slot, sx, sy, sz, st.internal.arena.names);
    },
    setTransformAxes(h, px, py, pz, qx, qy, qz, qw, sx, sy, sz) {
      if (st === null) return;
      const dyn = st.dyn, slot = liveSlot(dyn, h);
      if (slot < 0) return;
      checkFloats('setTransformAxes', px, py, pz, 0);
      checkFloats('setTransformAxes', qx, qy, qz, qw);
      checkFloats('setTransformAxes', sx, sy, sz, 0);
      setDynamicScale(dyn, slot, sx, sy, sz, st.internal.arena.names);
      const t = dyn.transforms, o = slot * 8;
      t[o] = px; t[o + 1] = py; t[o + 2] = pz;
      t[o + 4] = qx; t[o + 5] = qy; t[o + 6] = qz; t[o + 7] = qw;
    },
    markStretched(first, count) {
      if (st !== null) markStretchedRange(st.dyn, first, count);
    },
    setTint(h, r, g, b, a) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot < 0) return;
      checkFloats('setTint', r, g, b, a);
      setDynamicTint(st.dyn, slot, r, g, b, a);
    },
    setField(h, name, x, y, z, w) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicField(st.dyn, slot, name, x, y, z, w);
    },
    setUser(h, a, b, c) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot < 0) return;
      checkFloats('setUser', a, b, c, 0);
      setDynamicUser(st.dyn, slot, a, b, c);
    },
    setUvTransform(h, su, sv, ou, ov) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot < 0) return;
      checkFloats('setUvTransform', su, sv, ou, ov);
      setDynamicUvTransform(st.dyn, st.internal.arena, st.internal.materials, slot, su, sv, ou, ov);
    },
    setTextureTransform(material, slot, ou, ov, rotation, su, sv) {
      if (st !== null) setTextureTransform(st.internal.materials, liveMaterial(st.internal, material, 'setTextureTransform'), slot, ou, ov, rotation, su, sv);
    },
    setHookParam(material, name, x, y, z, w) {
      if (st !== null) setHookParam(st.internal.materials, liveMaterial(st.internal, material, 'setHookParam'), name, x, y, z, w);
    },
    get screen() {
      if (screenObject !== null) return screenObject;
      const values = st?.internal.screen?.values;
      if (!values || values.water) return null;
      const input = new Float64Array(4);
      const Params = makeParamsClass<NonNullable<typeof values>>(values.def.params, {
        input, base: () => 0, values: v => v.data, where: v => v.def.name,
        write(v, p) {
          for (let k = 0; k < p.width; k++) {
            const x = Math.fround(input[k]), i = p.offset + k;
            if (v.data[i] !== x) { v.data[i] = x; v.dirty = true; }
          }
        },
      });
      return screenObject = { params: new Params(values) };
    },
    setMaterial(h, material, submesh) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot < 0) return;
      setDynamicMaterial(st.dyn, st.internal.arena, st.internal.materials, slot, liveMaterial(st.internal, material, 'setMaterial'), submesh, st.internal.dynamicResources.pipelines);
    },
    setVisible(h, v) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicVisible(st.dyn, st.internal.arena, slot, v);
    },
    setMorphWeights(h, weights, offset = 0) {
      if (st === null) return;
      const slot = liveSlot(st.dyn, h);
      if (slot >= 0) setDynamicMorphWeights(st.dyn, slot, weights, offset);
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
    attach(child, parent, options) {
      if (st === null) return false;
      if (options?.keepWorld !== true && liveSlot(st.dyn, parent) >= 0) refuseNegativeOffset(st, child, options?.offset, false);
      return attach(st.att, st.dyn, child, parent, options);
    },
    detach(child) {
      return st !== null && detach(st.att, st.dyn, child);
    },
    setAttachmentOffset(child, offset) {
      if (st === null) return false;
      refuseNegativeOffset(st, child, offset, true);
      return setOffset(st.att, st.dyn, child, offset);
    },
    parentOf(child) {
      return st !== null ? parentOf(st.att, st.dyn, child) : 0;
    },
    pick(ray, hit, mask = ALL_VISIBILITY) {
      if (st === null) return false;
      if (picker === null) fail('pick: no mesh of the scene says pick: true');
      const dyn = st.dyn;
      // Through a camera view's mask (CameraView.mask), the placements whose visibility bits it admits.
      pickInstances.count = dyn.count; pickInstances.handles = dyn.handles; pickInstances.mesh = dyn.mesh; pickInstances.visible = viewVisibleOf(dyn, mask);
      pickInstances.transforms = dyn.transforms; pickInstances.stretch = dyn.st !== null ? dyn.st.ratios : NO_FLOATS;
      const found = meshPicking!.pickMeshes(picker, ray, pickInstances, hit, mask);
      hit.object = found && objects !== null ? objectAt(objects, hit.handle) : null;
      return found;
    },
    get pickBytes() { return picker !== null && st !== null ? picker.bytes : 0; },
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
      st = null;
      if (objects !== null) releaseObjects(objects);
      if (lights !== null) destroyLights(lights);
      // Its queued edits fail and a prepared one is discarded before the scene's GPU side goes.
      editor?.destroy();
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
      for (let i = 0; i < count; i++) spawnDynamic(s.dyn, s.internal.arena, s.internal.materials, index, undefined, true);
      return first;
    },
    moved(first, count) { if (st !== null) markDirtyRange(st.dyn, first, count); },
    show(slot, v) { if (st !== null) setDynamicVisible(st.dyn, st.internal.arena, slot, v); },
    remove(h) { if (st !== null) despawnDynamic(st.dyn, h); },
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
 * `options` with `materials` (its SpawnOptions.materials) as slots of an editable scene's set: itself when every one
 * is its own slot, as the build's materials are, else a copy (a spawn naming a material an edit added allocates it).
 */
function inMaterialSlots<O extends { readonly materials?: readonly number[] }>(core: SceneCore, options: O, materials: readonly number[]): O {
  let same = true;
  for (let k = 0; k < materials.length; k++) if (liveMaterial(core, materials[k], 'spawn') !== materials[k]) same = false;
  return same ? options : { ...options, materials: materials.map((m) => liveMaterial(core, m, 'spawn')) };
}
