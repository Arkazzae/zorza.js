// Shadow slots (zorzajs/shadow-slots): a scene with more lamps than shadow views hands the views of one light to
// another while it runs. The views, their atlas tiles and the pipelines stay as the scene was loaded with them, so a
// move allocates nothing on the GPU. The holder's strength, 0 to 1, lives in bits 8 to 15 of the light's shadow word
// (shadow-sample.wgsl.ts), which the caller fades to keep a move out of sight.
//
// createShadowDirector chooses the holders among many lamps and calls the two.
//
// An entry of its own: a game that never moves a slot downloads none of it.

import { fail } from '../core/assert.ts';
import type { Scene } from '../engine.ts';
import { LAMP_AREA, LAMP_DECAY } from '../lights/lamp-bits.ts';
import { LIGHT_DIRECTIONAL, LIGHT_FLOATS, LIGHT_OWN, LIGHT_POINT, LIGHT_SPOT, L_COLOR, L_INFO, L_POS, O_OUTER, writeShadowWord, type LightList } from '../render/lights.ts';
import type { Camera } from '../scene-contract/camera.ts';
import { SHADOW_CASCADE, SHADOW_DEFAULTS, SHADOW_POINT, type ShadowViews } from '../render/shadow-views.ts';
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
 * `from` may be a removed light that held views: `to` takes them at full strength, and the removed light's slot can
 * be used again.
 * @throws {EngineError} Naming the light: of another scene, directional, of the other kind, `to` removed or with
 * views, `from` without views, or a shadow setting of `to` out of range.
 * @example
 * setShadowStrength(scene, far, 0);
 * moveShadow(scene, far, near); // then raise near's strength over 0.4 s
 */
export function moveShadow(scene: Scene, from: Light, to: Light): void {
  const list = scene.internal.lights;
  // A removed light's views stay with its slot until they are moved.
  const gone = orphaned(list, from);
  const i = gone ? from.index : holder(list, from, 'moveShadow'), j = local(list, to, 'moveShadow');
  const sys: ShadowViews = scene.internal.shadows;
  const first = list.shadowView[i];
  // The views say their kind: a removed light's record no longer does.
  let k = 0;
  while (sys.entries[k].first !== first) k++;
  const held = sys.entries[k].kind;
  if (held === SHADOW_CASCADE) fail(`moveShadow: ${what(from)} is directional: shadow slots are for spot and point lights`);
  if ((held === SHADOW_POINT) !== (list.kind[j] === LIGHT_POINT)) fail(`moveShadow: ${what(to)} is not of the kind of ${what(from)}: a point light has six views, a spot light one`);
  if (list.shadowView[j] >= 0) fail(`moveShadow: ${what(to)} already has shadow views`);
  checkShadow(list, to, 'moveShadow');

  // The views change hands here; the next frame writes the receiver's settings into them and draws them (shadow-frame.ts
  // retune, which Light.set's shadow goes through too).
  for (let e = 0; e < sys.entries.length; e++) {
    if (sys.entries[e].first !== first) continue;
    sys.entries[e].light = j;
    sys.entries[e].shadow = null;
  }
  for (let v = first; v < sys.viewCount && sys.lightOf[v] === i; v++) sys.lightOf[v] = j;

  // What each light was loaded with, for a snapshot: a restored scene starts as this one did.
  const loaded = list.loaded ??= new Uint8Array(list.capacity);
  if (!gone) loaded[i] ||= list.wantsShadow[i] + 1;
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

/** A removed light of this scene whose slot still holds its views. */
function orphaned(list: LightList, light: Light): boolean {
  return !light.alive && light._list === list && list.descs[light.index] === null && list.shadowView[light.index] >= 0;
}

/** How far from its direction a shaped light may shine and cast shadows, in radians (iesLight refuses more). */
const SHAPED_REACH = 80.01 * Math.PI / 180;

/** A light's shape, and the settings its views take from its LightDesc.shadow, checked before it may hold them. */
function checkShadow(list: LightList, light: Light, where: string): void {
  // Where a shaped light's header starts, whose fourth number is its type (src/lights/shapes.ts).
  const shape = list.u32[light.index * LIGHT_FLOATS + L_INFO] >>> 8;
  if (shape !== 0 && list.f32[shape * 4 + 3] === LAMP_AREA) fail(`${where}: ${what(light)} is an area light, which casts no shadows`);
  // A plain lamp with another decay has a header and keeps a spot's cone.
  if (shape !== 0 && list.f32[shape * 4 + 3] !== LAMP_DECAY && list.own[light.index * LIGHT_OWN + O_OUTER] > SHAPED_REACH) fail(`${where}: ${what(light)} shines farther than 80 degrees from its direction, which a shadow does not reach`);
  const s = list.descs[light.index]!.shadow;
  const near = setting(light, where, 'near', s?.near ?? SHADOW_DEFAULTS.near);
  setting(light, where, 'normalBias', s?.normalBias ?? SHADOW_DEFAULTS.normalBias);
  setting(light, where, 'depthBias', s?.depthBias ?? SHADOW_DEFAULTS.depthBias);
  setting(light, where, 'moveThreshold', s?.moveThreshold ?? SHADOW_DEFAULTS.moveThreshold);
  if (!(near > 0)) fail(`${where}: ${what(light)}: shadow.near must be positive`);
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

function setting(light: Light, where: string, name: string, value: number): number {
  if (!Number.isFinite(value)) fail(`${where}: ${what(light)}: shadow.${name} must be a finite number`);
  return value;
}

/** What createShadowDirector takes. */
export interface ShadowDirectorOptions {
  /**
   * The spot and point lights it chooses among. Those that hold shadow views now are its slots; at least one must.
   * A light not listed keeps its shadow.
   */
  readonly candidates: readonly Light[];
  /** Seconds a shadow takes to fade out, and to fade in. @default 0.4 */
  readonly fade?: number;
  /** A lamp farther from the eye than this many of its ranges is not chosen. @default 3 */
  readonly maxRanges?: number;
  /**
   * How much more a waiting lamp must weigh than a holder to take its slot, 1 or more. It keeps two equal lamps from
   * swapping every frame. @default 1.4
   */
  readonly loyalty?: number;
  /**
   * Whether the lamp can be seen at all, such as whether its room is open to the player. It is asked in every update
   * for each near candidate that shines, so it must not allocate.
   */
  readonly reach?: (light: Light) => boolean;
}

/** Decides which lamps cast shadows. From createShadowDirector. */
export interface ShadowDirector {
  /**
   * How much a lamp matters beside the others: a factor on its weight, 1 at the start, 0 for no shadow at all.
   * @throws {EngineError} For a light that is not a candidate, and a priority below 0 or not finite.
   */
  setPriority(light: Light, priority: number): void;
  /**
   * Weighs the lamps as the camera sees them and fades and moves shadows; call it once a frame, before the frame. With
   * several cameras, such as the players of a split screen, each lamp weighs what it weighs to the camera to which it
   * matters most. It allocates nothing from the second call with as many cameras.
   * @param dt Seconds since the last call; more than 0.1 counts as 0.1, so that no shadow jumps after a pause.
   * @throws {EngineError} For an empty list of cameras.
   */
  update(cameras: Camera | readonly Camera[], dt: number): void;
}

/** Seconds in which a lamp that darkens or leaves sight loses most of its weight: a flicker takes no slot from it. */
const SETTLE = 0.5;
/** The weight of a lamp whose light falls entirely outside the view. */
const OUTSIDE = 0.5;
/** The longest step one update takes. */
const MAX_STEP = 0.1;

/**
 * Chooses which of many lamps hold the scene's shadow views: by distance, view, brightness, range and each lamp's
 * priority. A holder keeps its full shadow until a lamp that weighs more waits for a slot; then its shadow fades out,
 * the views move, and the new holder's shadow fades in. At most one move an update.
 *
 * The director owns the shadows of its candidates: moveShadow and setShadowStrength on them would fight it.
 * @throws {EngineError} For no candidates, a candidate that is removed, of another scene, directional, listed twice
 * or with a shadow setting out of range, candidates none of which holds shadow views, and an option out of range.
 * @example
 * const director = createShadowDirector(scene, { candidates: lamps, reach: lamp => rooms.seen(lamp.name) });
 * engine.run(scene, camera, dt => director.update(camera, dt));
 */
export function createShadowDirector(scene: Scene, options: ShadowDirectorOptions): ShadowDirector {
  const list = scene.internal.lights, layers = scene.internal.layers;
  const where = 'createShadowDirector';
  const lamps = [...options.candidates];
  const fade = options.fade ?? 0.4, maxRanges = options.maxRanges ?? 3, loyalty = options.loyalty ?? 1.4;
  const reach = options.reach;
  const n = lamps.length;
  if (n === 0) fail(`${where}: candidates is empty`);
  if (!(fade > 0 && fade < Infinity)) fail(`${where}: fade must be a number of seconds above 0, got ${fade}`);
  if (!(maxRanges > 0 && maxRanges < Infinity)) fail(`${where}: maxRanges must be above 0, got ${maxRanges}`);
  if (!(loyalty >= 1 && loyalty < Infinity)) fail(`${where}: loyalty must be 1 or more, got ${loyalty}`);

  const index = new Map<Light, number>();
  /** Slot of a candidate that holds views, plus 1; 0 for one that waits. */
  const held = new Int32Array(n);
  let slots = 0;
  for (let i = 0; i < n; i++) {
    const light = lamps[i];
    const j = local(list, light, where);
    if (index.has(light)) fail(`${where}: ${what(light)} is listed twice`);
    index.set(light, i);
    checkShadow(list, light, where);
    if (list.shadowView[j] >= 0) held[i] = ++slots;
  }
  if (slots === 0) fail(`${where}: no candidate holds shadow views; declare some with castShadows, within the scene's shadow casters`);

  const priority = new Float64Array(n).fill(1);
  /** Brightness in view, which follows a rise at once and a fall over SETTLE seconds. */
  const level = new Float64Array(n);
  const score = new Float64Array(n);
  /** Nothing of the lamp's light can be seen now: its shadow may go at once. */
  const dark = new Uint8Array(n);
  const wanted = new Uint8Array(n);
  // Per slot: the candidate that holds it (−1: its views are lost), the kind of its lamps, its shadow strength, and
  // whether it gives way. A removed holder stays its slot's holder until a waiting lamp takes the views.
  const holder = new Int32Array(slots), strength = new Float64Array(slots), leaving = new Uint8Array(slots), kinds = new Uint8Array(slots);
  for (let i = 0; i < n; i++) {
    if (held[i] === 0) continue;
    const k = held[i] - 1;
    holder[k] = i;
    kinds[k] = list.kind[lamps[i].index];
    strength[k] = 1 - (list.fade?.[lamps[i].index] ?? 0) / 255;
  }
  /** The best candidates of one kind, best first. */
  const best = new Int32Array(slots);
  // Writes every strength once, so that the list has its array and a later frame allocates nothing.
  for (let k = 0; k < slots; k++) setShadowStrength(scene, lamps[holder[k]], strength[k]);

  // Per camera of the update, eight numbers: eye, unit view direction and the cone that holds the frustum (cos 0 or
  // less: everything). And the step. Numbers pass between the parts of an update here: an argument or a return would be
  // boxed.
  let views = new Float64Array(8), cameras = 1;
  const step = new Float64Array(1);

  function look(camera: Camera, at: number): void {
    const p = camera.position, t = camera.target;
    const ortho = camera.projection === 'orthographic';
    // An orthographic camera stands far off along its direction: distance counts from what it looks at.
    const from = ortho ? t : p;
    views[at] = from[0]; views[at + 1] = from[1]; views[at + 2] = from[2];
    const x = t[0] - p[0], y = t[1] - p[1], z = t[2] - p[2], l = Math.sqrt(x * x + y * y + z * z) || 1;
    views[at + 3] = x / l; views[at + 4] = y / l; views[at + 5] = z / l;
    const half = Math.tan(camera.fovY * 0.5) * Math.sqrt(1 + camera.aspect * camera.aspect);
    views[at + 6] = ortho ? -1 : 1 / Math.sqrt(1 + half * half);
    views[at + 7] = ortho ? 0 : half / Math.sqrt(1 + half * half);
  }

  function weigh(): void {
    const f = list.f32, keep = Math.exp(-step[0] / SETTLE);
    for (let i = 0; i < n; i++) {
      const light = lamps[i], k = held[i] - 1;
      score[i] = 0;
      dark[i] = 1;
      // Below every live lamp, so that a removed holder is the first to give way.
      if (!light.alive) { level[i] = 0; score[i] = -1; continue; }
      const j = light.index, o = j * LIGHT_FLOATS, c = o + L_COLOR;
      const range = f[o + L_POS + 3], far = maxRanges * range;
      // What the lamp is to the camera to which it matters most: below 0 while it is too far from every one.
      let matters = -1;
      for (let at = 0; at < cameras * 8; at += 8) {
        const x = f[o + L_POS] - views[at], y = f[o + L_POS + 1] - views[at + 1], z = f[o + L_POS + 2] - views[at + 2];
        const d2 = x * x + y * y + z * z;
        if (!(d2 < far * far)) continue;
        const along = x * views[at + 3] + y * views[at + 4] + z * views[at + 5];
        const aside = Math.sqrt(Math.max(0, d2 - along * along));
        const seen = views[at + 6] > 0 && aside * views[at + 6] - along * views[at + 7] > range ? OUTSIDE : 1;
        const near = 1 - Math.sqrt(d2) / far;
        matters = Math.max(matters, near * near * seen);
      }
      let now = Math.max(f[c], f[c + 1], f[c + 2]) * layers[list.u32[o + L_INFO + 1]];
      dark[i] = now > 0 ? 0 : 1;
      if (matters < 0) { level[i] = 0; continue; }
      if (now > 0 && reach !== undefined && !reach(light)) { now = 0; dark[i] = 1; }
      let was = level[i];
      was = now >= was ? now : now + (was - now) * keep;
      level[i] = was = was > 1e-4 ? was : 0;
      const s = priority[i] * Math.sqrt(was) * matters;
      // A holder that already gives way has lost its claim: it comes back only by outweighing the one that waits.
      score[i] = k >= 0 && leaving[k] === 0 ? s * loyalty : s;
    }
  }

  /** Marks the best candidates of one kind, as many as it has slots, and the holders that give way to them. */
  function choose(kind: number): void {
    let count = 0;
    for (let k = 0; k < slots; k++) if (holder[k] >= 0 && kinds[k] === kind) count++;
    if (count === 0) return;
    let used = 0;
    // Holders first: a lamp that waits must weigh more, not as much.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < n; i++) {
        if ((held[i] !== 0) !== (pass === 0) || !(score[i] > 0) || list.kind[lamps[i].index] !== kind) continue;
        let at = used;
        while (at > 0 && score[best[at - 1]] < score[i]) at--;
        if (at === count) continue;
        for (let m = Math.min(used, count - 1); m > at; m--) best[m] = best[m - 1];
        best[at] = i;
        if (used < count) used++;
      }
    }
    let waiting = 0;
    for (let m = 0; m < used; m++) {
      wanted[best[m]] = 1;
      if (held[best[m]] === 0) waiting++;
    }
    // As many holders give way as lamps wait, the lightest first.
    for (; waiting > 0; waiting--) {
      let least = -1;
      for (let k = 0; k < slots; k++) {
        const i = holder[k];
        if (i < 0 || wanted[i] !== 0 || leaving[k] === 2 || kinds[k] !== kind) continue;
        if (least < 0 || score[i] < score[holder[least]]) least = k;
      }
      if (least < 0) break;
      leaving[least] = 2;
    }
  }

  return {
    setPriority(light, value) {
      const i = index.get(light) ?? fail(`setPriority: ${what(light)} is not a candidate of this director`);
      if (!(value >= 0 && value < Infinity)) fail(`setPriority: ${what(light)}: priority must be 0 or more, got ${value}`);
      priority[i] = value;
    },
    update(camera, dt) {
      step[0] = dt > 0 ? Math.min(dt, MAX_STEP) : 0;
      const several = Array.isArray(camera);
      cameras = several ? (camera as readonly Camera[]).length : 1;
      if (cameras === 0) fail('update: the list of cameras is empty');
      if (views.length < cameras * 8) views = new Float64Array(cameras * 8);
      // A holder whose views the game moved away takes its slot with it. A removed one leaves them for the next lamp,
      // which starts unseen.
      for (let k = 0; k < slots; k++) {
        const i = holder[k];
        if (i < 0) continue;
        // Asked first: it reads the light list alone, so a director of a destroyed scene stays quiet.
        if (orphaned(list, lamps[i])) {
          strength[k] = 0;
          list.fade![lamps[i].index] = 255;
          continue;
        }
        if (hasShadow(scene, lamps[i])) continue;
        holder[k] = -1;
        held[i] = 0;
      }
      if (several) for (let c = 0; c < cameras; c++) look((camera as readonly Camera[])[c], c * 8);
      else look(camera as Camera, 0);
      weigh();
      wanted.fill(0);
      choose(LIGHT_POINT);
      choose(LIGHT_SPOT);
      // 2 is this update's choice; what stays 1 gave way before and is wanted again, or is no longer needed.
      for (let k = 0; k < slots; k++) leaving[k] = leaving[k] === 2 ? 1 : 0;

      for (let k = 0; k < slots; k++) {
        const i = holder[k];
        if (i < 0 || !lamps[i].alive) continue;
        const target = leaving[k] !== 0 || priority[i] === 0 ? 0 : 1;
        const was = strength[k];
        // A shadow nobody can see gives way at once; a shown one a step at a time.
        const next = leaving[k] !== 0 && dark[i] !== 0 ? 0
          : target > was ? Math.min(target, was + step[0] / fade) : Math.max(target, was - step[0] / fade);
        if (next === was) continue;
        strength[k] = next;
        // As setShadowStrength writes it, without passing the number.
        list.fade![lamps[i].index] = 255 - Math.round(next * 255);
        writeShadowWord(list, lamps[i].index, true);
      }

      // One move: the heaviest waiting lamp for which a slot has faded out.
      let from = -1, to = -1;
      for (let k = 0; k < slots; k++) {
        if (holder[k] < 0 || leaving[k] === 0 || strength[k] !== 0) continue;
        const kind = kinds[k];
        for (let i = 0; i < n; i++) {
          if (wanted[i] === 0 || held[i] !== 0 || list.kind[lamps[i].index] !== kind) continue;
          if (to < 0 || score[i] > score[to]) { to = i; from = k; }
        }
      }
      if (to < 0) return;
      const old = holder[from];
      moveShadow(scene, lamps[old], lamps[to]);
      held[old] = 0;
      held[to] = from + 1;
      holder[from] = to;
      leaving[from] = 0;
    },
  };
}
