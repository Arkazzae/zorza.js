// Shadow slots (zorzajs/shadow-slots): a scene with more lamps than shadow views hands the views of one light to
// another while it runs. The views, their atlas tiles and the pipelines stay as the scene was loaded with them, so a
// move allocates nothing on the GPU. The holder's strength, 0 to 1, lives in bits 8 to 15 of the light's shadow word
// (shadow-sample.wgsl.ts), which the caller fades to keep a move out of sight.
//
// An entry of its own: a game that never moves a slot downloads none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import { LIGHT_DIRECTIONAL, writeShadowWord, type LightList } from '../render/lights.ts';
import { POSE, SHADOW_DEFAULTS, type ShadowViews } from '../render/shadow-views.ts';
import type { Light } from './light-object.ts';

/**
 * Whether the light holds shadow views in this scene: the tier's number of shadowed lights and the 32 views decide at
 * load who got them, and moveShadow changes it afterwards. False for a removed light.
 * @example
 * if (!hasShadow(scene, scene.lights.lamp)) moveShadow(scene, scene.lights.farLamp, scene.lights.lamp);
 */
export function hasShadow(scene: Scene, light: Light): boolean {
  const list = scene.internal.lights;
  return light.alive && light._list === list && list.shadowView[light.index] >= 0;
}

/**
 * How dark the light's shadow is: 1 (the start) is the full shadow, 0 is none. Surfaces, light hooks and volumes
 * follow it. It allocates once per scene, then nothing, so a fade can run every frame.
 * @throws {EngineError} For a strength outside 0 to 1, and for a light that is removed, directional or without shadow views.
 * @example
 * setShadowStrength(scene, scene.lights.lamp, Math.min(1, seconds / 0.4));
 */
export function setShadowStrength(scene: Scene, light: Light, strength: number): void {
  const list = scene.internal.lights;
  const i = holder(list, light, 'setShadowStrength');
  if (!(strength >= 0 && strength <= 1)) fail(`setShadowStrength: ${what(light)}: strength must be from 0 to 1, got ${strength}`);
  (list.fade ??= new Uint8Array(list.capacity))[i] = 255 - Math.round(strength * 255);
  writeShadowWord(list, i, true);
}

/**
 * Hands the shadow views of `from`, with their atlas tiles and strength, to `to`, a spot or point light of the same
 * kind without views, whether or not it was declared with castShadows. `to` casts from the next frame, with the near
 * plane, biases and moveThreshold of its own LightDesc.shadow (else the defaults); the tiles keep their size. `from`
 * casts no more. The views are drawn anew in that frame, static casters included: move one light a frame.
 * @throws {EngineError} Naming the light: removed, of another scene, directional, of the other kind, `from` without
 * views, `to` with views, or a shadow setting of `to` out of range.
 * @example
 * setShadowStrength(scene, far, 0);
 * moveShadow(scene, far, near); // then raise near's strength over 0.4 s
 */
export function moveShadow(scene: Scene, from: Light, to: Light): void {
  const list = scene.internal.lights;
  const i = holder(list, from, 'moveShadow'), j = local(list, to, 'moveShadow');
  if (list.kind[i] !== list.kind[j]) fail(`moveShadow: ${what(to)} is not of the kind of ${what(from)}: a point light has six views, a spot light one`);
  if (list.shadowView[j] >= 0) fail(`moveShadow: ${what(to)} already has shadow views`);
  const s = list.descs[j]!.shadow;
  const near = setting(to, 'near', s?.near ?? SHADOW_DEFAULTS.near);
  const normalBias = setting(to, 'normalBias', s?.normalBias ?? SHADOW_DEFAULTS.normalBias);
  const depthBias = setting(to, 'depthBias', s?.depthBias ?? SHADOW_DEFAULTS.depthBias);
  const threshold = setting(to, 'moveThreshold', s?.moveThreshold ?? SHADOW_DEFAULTS.moveThreshold);
  if (!(near > 0)) fail(`moveShadow: ${what(to)}: shadow.near must be positive`);

  const sys: ShadowViews = scene.internal.shadows;
  const first = list.shadowView[i];
  for (let e = 0; e < sys.entries.length; e++) if (sys.entries[e].first === first) sys.entries[e].light = j;
  for (let v = first; v < sys.viewCount && sys.lightOf[v] === i; v++) {
    sys.lightOf[v] = j;
    sys.near[v] = near; sys.normalBias[v] = normalBias; sys.depthBias[v] = depthBias; sys.threshold[v] = threshold;
    // No pose, no static depth and no moving casters: fitted and drawn anew. Until then (a light out of sight or dark)
    // the view samples as lit, as before a first fit, so the old holder's depth is never read through it.
    sys.pose.fill(0, v * POSE, (v + 1) * POSE);
    sys.staticValid[v] = 0;
    sys.liveValid[v] = 0;
    const m = sys.sampleOf[v];
    m.fill(0);
    m[14] = 1;
    m[15] = 1;
  }

  // What each light was loaded with, for a snapshot: a restored scene starts as this one did.
  const loaded = list.loaded ??= new Uint8Array(list.capacity);
  loaded[i] ||= list.wantsShadow[i] + 1;
  loaded[j] ||= list.wantsShadow[j] + 1;
  const fade = list.fade ??= new Uint8Array(list.capacity);
  fade[j] = fade[i];
  fade[i] = 0;
  list.shadowView[j] = first;
  list.wantsShadow[j] = 1;
  list.shadowView[i] = -1;
  list.wantsShadow[i] = 0;
  writeShadowWord(list, i, false);
  writeShadowWord(list, j, true);
}

function what(light: Light): string {
  return light.name !== null ? `light '${light.name}'` : `light ${light.index}`;
}

/** The slot of a live spot or point light of this scene. */
function local(list: LightList, light: Light, where: string): number {
  if (!light.alive) fail(`${where}: ${what(light)} was removed`);
  if (light._list !== list) fail(`${where}: ${what(light)} is of another scene`);
  if (list.kind[light.index] === LIGHT_DIRECTIONAL) fail(`${where}: ${what(light)} is directional: shadow slots are for spot and point lights`);
  return light.index;
}

function holder(list: LightList, light: Light, where: string): number {
  const i = local(list, light, where);
  if (list.shadowView[i] < 0) fail(`${where}: ${what(light)} has no shadow views`);
  return i;
}

function setting(light: Light, name: string, value: number): number {
  if (!Number.isFinite(value)) fail(`moveShadow: ${what(light)}: shadow.${name} must be a finite number`);
  return value;
}
