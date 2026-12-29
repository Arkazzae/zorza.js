// CameraView.exposure, .hookShared, .screenParams and .post: what one view of a list draws with in place of the
// scene's and the engine's. A view is drawn after the one before it (its own submission on WebGPU, commands in order on
// WebGL 2), so its values are put in before its frame and the scene's put back after it, through the same records and
// uploads that setHookShared, scene.screen.params and engine.post go through. A value by view reaches what the view's
// frame reads: it is for colour, not for a shape, since a kept shadow keeps what it was drawn with. Loaded with the
// first list that names one of the fields.

import { fail } from '../core/assert.ts';
import type { SceneCore } from './backend.ts';
import { writeFieldValue } from './instance-fields.ts';
import { MATERIAL_FLOATS, REGION_SHARED, SHARED_STRUCTS } from './material-layout.ts';
import { markParams } from './materials.ts';
import type { PostSettings } from './post-settings.ts';
import type { ScreenParamValues } from './screen-hooks.ts';

/** The fields of CameraView read here. */
export interface ViewOwnValues {
  readonly exposure?: number;
  readonly hookShared?: Readonly<Record<string, number | ArrayLike<number>>>;
  readonly screenParams?: Readonly<Record<string, Readonly<Record<string, number | ArrayLike<number>>>>>;
  readonly post?: Readonly<Partial<PostSettings>>;
}

/** A view's values as a backend draws it: enter before the view's frame, leave after it, whatever it did. */
export interface ViewValues {
  enter(): void;
  leave(): void;
  /** The view blooms: a backend that loads bloom by need loads it with the list. */
  readonly bloom: boolean;
}

/** The fields of engine.post a view may replace: uniforms of its own post chain, which size nothing and pick no pipeline. */
export const VIEW_POST_FIELDS = [
  'toneMapper', 'bloom', 'bloomRadius', 'lutStrength', 'vignette', 'grain', 'grainSeed', 'dither', 'exposureCompensation',
  'autoExposureMin', 'autoExposureMax', 'adaptBrighter', 'adaptDarker', 'focusDistance', 'aperture', 'maxBlur', 'sharpen', 'taaBlend',
] as const;
export type ViewPostField = typeof VIEW_POST_FIELDS[number];
const TONE_MAPPERS: readonly unknown[] = ['neutral', 'aces', 'agx', 'none'];
const FIELDS: ReadonlySet<string> = new Set(VIEW_POST_FIELDS);

type Numbers = number | ArrayLike<number>;
type SharedTargets = ReturnType<NonNullable<SceneCore['materials']['shared']>['names']['get']> & {};
interface SharedRecord { readonly targets: SharedTargets; readonly saved: Float32Array; readonly next: Float32Array }
interface PassRecord { readonly values: ScreenParamValues; readonly saved: Float32Array; readonly where: string }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether `value` is `width` finite numbers, as SharedValues.check asks; allocation-free. */
function fits(value: Numbers, width: number): boolean {
  if (typeof value === 'number') return width === 1 && Number.isFinite(value);
  if (value === null || typeof value !== 'object' || value.length !== width) return false;
  for (let k = 0; k < width; k++) if (!Number.isFinite(value[k])) return false;
  return true;
}

/** Every screen pass of `scene` with values a game may set, by the name scene.screen.pass takes. */
function passesOf(scene: SceneCore, what: string): Map<string, PassRecord> {
  const named = new Map<string, PassRecord>();
  const add = (name: string, values: ScreenParamValues): void => { named.set(name, { values, saved: new Float32Array(values.data.length), where: `${what} screenParams.${name}` }); };
  if (scene.chain) for (const p of [...scene.chain.plan.passes, ...scene.chain.plan.inputs?.effects ?? []]) add(p.name, p.values);
  else if (scene.screen) add(scene.screen.values.def.name, scene.screen.values);
  return named;
}

/**
 * The values of view `index`, read every frame from `view`, the object given to prepareViews. Only the fields it names
 * now are read later. Fails, naming the view, on a field, name or value that cannot be drawn.
 */
export function createViewValues(
  scene: SceneCore, post: PostSettings, view: ViewOwnValues, index: number, intoCanvas: boolean,
): ViewValues {
  const what = `view ${index}:`;
  const named = {
    exposure: view.exposure !== undefined, hookShared: view.hookShared !== undefined,
    screenParams: view.screenParams !== undefined, post: view.post !== undefined,
  };
  if (!intoCanvas && (named.exposure || named.post)) {
    fail(`${what} ${named.exposure ? 'exposure' : 'post'} is for a canvas view: a view into a texture keeps scene-linear light, so the view that shows it applies them`);
  }
  const shared = scene.materials.shared;
  if (named.hookShared && shared === undefined) fail(`${what} hookShared: no hook of the scene declares shared values`);
  const records = new Map<string, SharedRecord>();
  if (named.hookShared) {
    for (const [name, targets] of shared!.names) {
      const { width } = targets[0].param;
      records.set(name, { targets, saved: new Float32Array(width), next: new Float32Array(width) });
    }
  }
  const passes = named.screenParams ? passesOf(scene, what) : new Map<string, PassRecord>();
  // Made once: a message is put together for every value every frame otherwise.
  const sharedWhere = `${what} hookShared`;
  if (named.screenParams && passes.size === 0) fail(`${what} screenParams: the scene has no screen pass (SceneOptions.screen)`);

  const checkExposure = (v: unknown): void => {
    if (!(typeof v === 'number' && v >= 0 && v < Infinity)) fail(`${what} exposure: ${String(v)} is not a finite number of at least 0`);
  };
  const checkPost = (name: string, v: unknown): void => {
    if (!FIELDS.has(name)) {
      fail(`${what} post: '${name}' is not a field a view can have; it is the engine's (${VIEW_POST_FIELDS.join(', ')} are a view's)`);
    }
    if (name === 'toneMapper' ? !TONE_MAPPERS.includes(v) : !Number.isFinite(v)) {
      fail(`${what} post.${name}: ${String(v)} is not ${name === 'toneMapper' ? 'a tone mapper' : 'a finite number'}`);
    }
  };

  // What enter() changed, for leave() to put back.
  // In a typed array: a fraction kept in a variable of the closure is boxed each time.
  const exposure = new Float64Array(1);
  let exposed = false;
  const sharedSet: SharedRecord[] = [], passesSet: PassRecord[] = [];
  let sharedCount = 0, passCount = 0;
  // The engine's numbers that the view replaced, a bit of postSet each, and the tone mapper.
  const kept = new Float64Array(VIEW_POST_FIELDS.length);
  let postSet = 0, toneMapper: PostSettings['toneMapper'] | null = null;

  // What setHookShared does, into every hook that declares the name. Its loops allocate a few bytes a call, which a
  // frame that puts values in and back for every view must not; numbers go through typed arrays for the same reason.
  // The table is read anew: an edit may have regrown it.
  const writeShared = (targets: SharedTargets, from: Float32Array): void => {
    const set = scene.materials;
    for (let i = 0; i < targets.length; i++) {
      const { id, param, values } = targets[i], at = (REGION_SHARED * set.count + id * SHARED_STRUCTS) * MATERIAL_FLOATS;
      let changed = false;
      for (let k = 0; k < param.width; k++) {
        const o = param.offset + k;
        if (values[o] !== from[k]) { values[o] = set.data[at + o] = from[k]; changed = true; }
      }
      // A value lies within one vec4f, so within one struct of the table.
      if (changed) markParams(set, at + param.offset - param.offset % MATERIAL_FLOATS);
    }
  };

  const applyShared = (): void => {
    const values = view.hookShared;
    if (values === undefined) return;
    if (!isObject(values)) fail(`${what} hookShared: expected an object of values by name`);
    // Every name and value is checked before any is written.
    const first = sharedCount;
    for (const name in values) {
      const value = values[name] as Numbers, record = records.get(name);
      // A number and an array's element are read apart: one variable for both boxes every fraction, every frame.
      if (record === undefined || !fits(value, record.next.length)) shared!.check(sharedWhere, name, value);
      const { targets, saved, next } = record!, { param, values: held } = targets[0];
      if (typeof value === 'number') next[0] = value;
      else next.set(value);
      for (let k = 0; k < param.width; k++) saved[k] = held[param.offset + k];
      sharedSet[sharedCount++] = record!;
    }
    for (let i = first; i < sharedCount; i++) writeShared(sharedSet[i].targets, sharedSet[i].next);
  };
  const applyPasses = (): void => {
    const values = view.screenParams;
    if (values === undefined) return;
    if (!isObject(values)) fail(`${what} screenParams: expected an object of values by pass name`);
    for (const passName in values) {
      const pass = passes.get(passName);
      if (pass === undefined) fail(`${what} screenParams: no screen pass is called '${passName}' (${[...passes.keys()].join(', ')})`);
      const given = values[passName];
      if (!isObject(given)) fail(`${what} screenParams.${passName}: expected an object of values by parameter name`);
      const { data, def } = pass.values;
      pass.saved.set(data);
      passesSet[passCount++] = pass;
      for (const name in given) {
        let k = 0;
        while (k < def.params.length && def.params[k].name !== name) k++;
        if (k === def.params.length) {
          fail(`${what} screenParams.${passName}: '${name}' is not a parameter of screen hook '${def.name}' (${def.params.map((q) => q.name).join(', ') || 'it declares none'})`);
        }
        writeFieldValue(data, 0, def.params[k], given[name], pass.where);
      }
      for (let k = 0; k < data.length; k++) if (data[k] !== pass.saved[k]) { pass.values.dirty = true; break; }
    }
  };
  // Each field by its own name: one read or written through a variable key boxes a fraction, every view of every frame.
  const applyPost = (): void => {
    const values = view.post;
    if (values === undefined) return;
    if (!isObject(values)) fail(`${what} post: expected an object of engine.post fields`);
    for (const name in values) if (!FIELDS.has(name)) checkPost(name, (values as Record<string, unknown>)[name]);
    if (values.toneMapper !== undefined) {
      checkPost('toneMapper', values.toneMapper);
      toneMapper = post.toneMapper; post.toneMapper = values.toneMapper;
    }
    let v: number | undefined;
    if ((v = values.bloom) !== undefined) { if (!Number.isFinite(v)) checkPost('bloom', v); kept[0] = post.bloom; post.bloom = v; postSet |= 1; }
    if ((v = values.bloomRadius) !== undefined) { if (!Number.isFinite(v)) checkPost('bloomRadius', v); kept[1] = post.bloomRadius; post.bloomRadius = v; postSet |= 2; }
    if ((v = values.lutStrength) !== undefined) { if (!Number.isFinite(v)) checkPost('lutStrength', v); kept[2] = post.lutStrength; post.lutStrength = v; postSet |= 4; }
    if ((v = values.vignette) !== undefined) { if (!Number.isFinite(v)) checkPost('vignette', v); kept[3] = post.vignette; post.vignette = v; postSet |= 8; }
    if ((v = values.grain) !== undefined) { if (!Number.isFinite(v)) checkPost('grain', v); kept[4] = post.grain; post.grain = v; postSet |= 16; }
    if ((v = values.grainSeed) !== undefined) { if (!Number.isFinite(v)) checkPost('grainSeed', v); kept[5] = post.grainSeed; post.grainSeed = v; postSet |= 32; }
    if ((v = values.dither) !== undefined) { if (!Number.isFinite(v)) checkPost('dither', v); kept[6] = post.dither; post.dither = v; postSet |= 64; }
    if ((v = values.exposureCompensation) !== undefined) { if (!Number.isFinite(v)) checkPost('exposureCompensation', v); kept[7] = post.exposureCompensation; post.exposureCompensation = v; postSet |= 128; }
    if ((v = values.autoExposureMin) !== undefined) { if (!Number.isFinite(v)) checkPost('autoExposureMin', v); kept[8] = post.autoExposureMin; post.autoExposureMin = v; postSet |= 256; }
    if ((v = values.autoExposureMax) !== undefined) { if (!Number.isFinite(v)) checkPost('autoExposureMax', v); kept[9] = post.autoExposureMax; post.autoExposureMax = v; postSet |= 512; }
    if ((v = values.adaptBrighter) !== undefined) { if (!Number.isFinite(v)) checkPost('adaptBrighter', v); kept[10] = post.adaptBrighter; post.adaptBrighter = v; postSet |= 1024; }
    if ((v = values.adaptDarker) !== undefined) { if (!Number.isFinite(v)) checkPost('adaptDarker', v); kept[11] = post.adaptDarker; post.adaptDarker = v; postSet |= 2048; }
    if ((v = values.focusDistance) !== undefined) { if (!Number.isFinite(v)) checkPost('focusDistance', v); kept[12] = post.focusDistance; post.focusDistance = v; postSet |= 4096; }
    if ((v = values.aperture) !== undefined) { if (!Number.isFinite(v)) checkPost('aperture', v); kept[13] = post.aperture; post.aperture = v; postSet |= 8192; }
    if ((v = values.maxBlur) !== undefined) { if (!Number.isFinite(v)) checkPost('maxBlur', v); kept[14] = post.maxBlur; post.maxBlur = v; postSet |= 16384; }
    if ((v = values.sharpen) !== undefined) { if (!Number.isFinite(v)) checkPost('sharpen', v); kept[15] = post.sharpen; post.sharpen = v; postSet |= 32768; }
    if ((v = values.taaBlend) !== undefined) { if (!Number.isFinite(v)) checkPost('taaBlend', v); kept[16] = post.taaBlend; post.taaBlend = v; postSet |= 65536; }
  };
  const leavePost = (): void => {
    if (toneMapper !== null) { post.toneMapper = toneMapper; toneMapper = null; }
    if (postSet === 0) return;
    if (postSet & 1) post.bloom = kept[0];
    if (postSet & 2) post.bloomRadius = kept[1];
    if (postSet & 4) post.lutStrength = kept[2];
    if (postSet & 8) post.vignette = kept[3];
    if (postSet & 16) post.grain = kept[4];
    if (postSet & 32) post.grainSeed = kept[5];
    if (postSet & 64) post.dither = kept[6];
    if (postSet & 128) post.exposureCompensation = kept[7];
    if (postSet & 256) post.autoExposureMin = kept[8];
    if (postSet & 512) post.autoExposureMax = kept[9];
    if (postSet & 1024) post.adaptBrighter = kept[10];
    if (postSet & 2048) post.adaptDarker = kept[11];
    if (postSet & 4096) post.focusDistance = kept[12];
    if (postSet & 8192) post.aperture = kept[13];
    if (postSet & 16384) post.maxBlur = kept[14];
    if (postSet & 32768) post.sharpen = kept[15];
    if (postSet & 65536) post.taaBlend = kept[16];
    postSet = 0;
  };

  const leave = (): void => {
    if (exposed) { scene.exposure = exposure[0]; exposed = false; }
    leavePost();
    while (sharedCount > 0) {
      const record = sharedSet[--sharedCount];
      writeShared(record.targets, record.saved);
    }
    while (passCount > 0) {
      const pass = passesSet[--passCount], { data } = pass.values;
      for (let k = 0; k < data.length; k++) {
        if (data[k] === pass.saved[k]) continue;
        data.set(pass.saved);
        pass.values.dirty = true;
        break;
      }
    }
  };
  const enter = (): void => {
    const e = view.exposure;
    if (named.exposure && e !== undefined) {
      checkExposure(e);
      exposure[0] = scene.exposure; exposed = true;
      scene.exposure = exposure[0] * e;
    }
    if (named.hookShared) applyShared();
    if (named.screenParams) applyPasses();
    if (named.post) applyPost();
  };
  // Every mistake the list is given with is refused now, not in its first frame.
  try { enter(); } finally { leave(); }
  return { enter, leave, bloom: named.post && (view.post?.bloom ?? 0) > 0 };
}
