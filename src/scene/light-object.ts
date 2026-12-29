// The scene's lights as objects: `scene.lights.sun.intensity = 2`. Each Light is a view of one slot of the light list
// (src/render/lights.ts): a setter checks its value, writes the slot's record words or its own numbers (LightList.own)
// and marks the slot, with nothing built or read in between, so a light changed every frame allocates nothing
// (test/render/set-light-alloc-probe.ts). `set({ … })`, `addLight` and `remove()` take descriptions and may allocate.
//
// The objects are made at the first read of `scene.lights` (or the first addLight), so a game that never asks pays
// nothing a frame. Lights given as a record are found by name; lights given as a list by index, and by the `name` of
// their entry as well.

import { hexToLinear } from '../core/math/color.ts';
import { fail } from '../core/assert.ts';
import {
  freeLight, freeLightSlot, LIGHT_DIRECTIONAL, LIGHT_FLOATS, LIGHT_OWN, LIGHT_POINT, LIGHT_SPOT, L_INFO, L_POS, markLight, O_COLOR, O_DIR,
  O_INNER, O_INTENSITY, O_OUTER, O_VISIBLE, writeLight, writeLightColor, writeLightDirection, writeSpotCone, type LightList,
} from '../render/lights.ts';
import type { LightDesc, LightKind } from '../scene-contract/content-types.ts';
import { LiveVector } from './instance-transform.ts';
import { checkLightName, closestNames } from './instance-transform.ts';
import type { SceneNode, Tags } from './groups.ts';
// development only {
import { checkLightNames } from './light-names.ts';
// } development only

/** The largest finite float32. */
const F32_MAX = 3.4028234663852886e38;
const KINDS: readonly LightKind[] = ['point', 'spot', 'directional'];
const ALIVE = 0, REMOVED = 1, DESTROYED = 2;

/** What every Light of a scene shares: the light list and the record or list `scene.lights` gives. */
export interface LightRoot {
  readonly list: LightList;
  /** true: lights were given as a record, found by name only; false: a list, found by index and by name. */
  readonly byName: boolean;
  /** The objects by slot. */
  readonly bySlot: (Light | null)[];
  /** What `scene.lights` returns. */
  readonly lights: Record<string, Light>;
  /** Own properties of `lights`, before development diagnostics. */
  readonly target: Record<string, Light>;
  /** Set by the scene: Light.tags. */
  tags?: (light: Light) => Tags;
}

/** The colour a string writes, read by Light.color before it goes into the light. */
const HEX = new Float64Array(3);

function finite(v: unknown, min: number): v is number {
  return typeof v === 'number' && v >= min && v <= F32_MAX;
}

/**
 * A light of the scene. Its setters take effect at the next frame and allocate nothing. A member the light's kind
 * does not have (`position` of a directional light) throws and names the kind. Change `kind`, `castShadows`, `layer`
 * or `channels` with `set({ … })`.
 * @example
 * scene.lights.sun.intensity = 2;
 * scene.lights.sun.color = '#ffe0b0';
 * scene.lights.lamp.position.y = 2.5;
 */
export class Light {
  /** The name it was given (its key in a record, `name` in a list or in addLight), or null. */
  readonly name: string | null;
  /** Its slot in the light list, 0 to `SceneOptions.maxLights` − 1. A light added later may take the slot of a removed one. */
  readonly index: number;
  readonly _list: LightList;
  readonly _root: LightRoot;
  /** ALIVE, REMOVED or DESTROYED. */
  _state: number;
  _position: LiveVector | null;
  _direction: LiveVector | null;
  _color: LiveVector | null;
  /** @internal The group node that places it (groups.ts), else null. */
  _linked: SceneNode | null = null;

  /** @internal Made by the scene. */
  constructor(root: LightRoot, index: number, name: string | null) {
    this.name = name;
    this.index = index;
    this._list = root.list;
    this._root = root;
    this._state = ALIVE;
    this._position = null;
    this._direction = null;
    this._color = null;
  }

  /** False once the light was removed or its scene destroyed; then every other member throws. */
  get alive(): boolean { return this._state === ALIVE; }

  /** `'point'`, `'spot'` or `'directional'`. Change it with `set({ kind, … })`. */
  get kind(): LightKind {
    if (this._state !== ALIVE) dead(this, 'kind');
    return KINDS[this._list.kind[this.index]];
  }

  /**
   * Luminous intensity in scene units, 0 or more; the colour is multiplied by it. Local lights fall off as 1/d².
   * @default 1
   * @throws {EngineError} On a negative or non-finite value.
   */
  get intensity(): number {
    if (this._state !== ALIVE) dead(this, 'intensity');
    return this._list.own[this.index * LIGHT_OWN + O_INTENSITY];
  }
  private _checkIntensity(v: number): void {
    if (this._state !== ALIVE) dead(this, 'intensity');
    if (!finite(v, 0)) refuse(this, 'intensity', 'a finite number, 0 or more', v);
  }
  set intensity(v: number) {
    this._checkIntensity(v);
    this._list.own[this.index * LIGHT_OWN + O_INTENSITY] = v;
    writeLightColor(this._list, this.index);
  }

  /**
   * Linear RGB. Reading gives three linear numbers (`color[0]`, or `color.x`, `.y`, `.z`), which may be written one by
   * one. Writing takes a CSS hex string, `'#rgb'` or `'#rrggbb'` in sRGB, or three linear numbers.
   * @default [1, 1, 1]
   * @throws {EngineError} On a string that is not such a colour, or numbers that are not finite.
   */
  get color(): LiveVector {
    if (this._state !== ALIVE) dead(this, 'color');
    return this._color ??= new LiveVector(this._list.own, this.index * LIGHT_OWN + O_COLOR, () => this._colorChanged(), `${label(this)}: color`);
  }
  set color(v: string | ArrayLike<number>) {
    if (this._state !== ALIVE) dead(this, 'color');
    if (typeof v === 'string') {
      if (!hexToLinear(HEX, v)) refuse(this, 'color', "a colour '#rgb' or '#rrggbb', or three linear numbers", v);
      const own = this._list.own, w = this.index * LIGHT_OWN + O_COLOR;
      own[w] = HEX[0]; own[w + 1] = HEX[1]; own[w + 2] = HEX[2];
      writeLightColor(this._list, this.index);
    } else {
      this.color.copy(v);
    }
  }

  /**
   * Where a point or spot light stands, in metres. Its numbers may be written one by one (`position.y = 2`).
   * @throws {EngineError} On a directional light, which has none.
   */
  get position(): LiveVector {
    if (this._state !== ALIVE) dead(this, 'position');
    if (this._list.kind[this.index] === LIGHT_DIRECTIONAL) noMember(this, 'position');
    return this._position ??= new LiveVector(this._list.f32, this.index * LIGHT_FLOATS + L_POS, () => this._positionChanged(), `${label(this)}: position`);
  }
  set position(v: ArrayLike<number>) {
    this.position.copy(v);
  }

  /**
   * The direction a directional light travels, or a spot light's axis, away from the light. Any length but zero; the
   * engine normalises it. A write that leaves it zero keeps the last direction until it is not.
   * @throws {EngineError} On a point light, which has none.
   */
  get direction(): LiveVector {
    if (this._state !== ALIVE) dead(this, 'direction');
    if (this._list.kind[this.index] === LIGHT_POINT) noMember(this, 'direction');
    return this._direction ??= new LiveVector(this._list.own, this.index * LIGHT_OWN + O_DIR, () => this._directionChanged(), `${label(this)}: direction`);
  }
  set direction(v: ArrayLike<number>) {
    this.direction.copy(v);
  }

  /**
   * Distance in metres at which a point or spot light fades to zero; more than 0.
   * @throws {EngineError} On a directional light, and on a value that is not a positive finite number.
   */
  get range(): number {
    if (this._state !== ALIVE) dead(this, 'range');
    if (this._list.kind[this.index] === LIGHT_DIRECTIONAL) noMember(this, 'range');
    return this._list.f32[this.index * LIGHT_FLOATS + L_POS + 3];
  }
  private _checkRange(v: number): void {
    if (this._state !== ALIVE) dead(this, 'range');
    if (this._list.kind[this.index] === LIGHT_DIRECTIONAL) noMember(this, 'range');
    if (!finite(v, 0) || v === 0) refuse(this, 'range', 'a finite number above 0', v);
  }
  set range(v: number) {
    this._checkRange(v);
    this._list.f32[this.index * LIGHT_FLOATS + L_POS + 3] = v;
    markLight(this._list, this.index);
  }

  /**
   * A spot light's inner cone half-angle in radians, 0 to π: full light inside it, fading to the outer angle.
   * @throws {EngineError} On a light that is not a spot, and on a value outside 0 to π.
   */
  get innerAngle(): number {
    if (this._state !== ALIVE) dead(this, 'innerAngle');
    if (this._list.kind[this.index] !== LIGHT_SPOT) noMember(this, 'innerAngle');
    return this._list.own[this.index * LIGHT_OWN + O_INNER];
  }
  private _checkInnerAngle(v: number): void {
    if (this._state !== ALIVE) dead(this, 'innerAngle');
    if (this._list.kind[this.index] !== LIGHT_SPOT) noMember(this, 'innerAngle');
    if (!(typeof v === 'number' && v >= 0 && v <= Math.PI)) refuse(this, 'innerAngle', 'radians from 0 to π', v);
  }
  set innerAngle(v: number) {
    this._checkInnerAngle(v);
    this._list.own[this.index * LIGHT_OWN + O_INNER] = v;
    writeSpotCone(this._list, this.index);
  }

  /**
   * A spot light's outer cone half-angle in radians, 0 to π: no light beyond it.
   * @throws {EngineError} On a light that is not a spot, and on a value outside 0 to π.
   */
  get outerAngle(): number {
    if (this._state !== ALIVE) dead(this, 'outerAngle');
    if (this._list.kind[this.index] !== LIGHT_SPOT) noMember(this, 'outerAngle');
    return this._list.own[this.index * LIGHT_OWN + O_OUTER];
  }
  private _checkOuterAngle(v: number): void {
    if (this._state !== ALIVE) dead(this, 'outerAngle');
    if (this._list.kind[this.index] !== LIGHT_SPOT) noMember(this, 'outerAngle');
    if (!(typeof v === 'number' && v >= 0 && v <= Math.PI)) refuse(this, 'outerAngle', 'radians from 0 to π', v);
  }
  set outerAngle(v: number) {
    this._checkOuterAngle(v);
    this._list.own[this.index * LIGHT_OWN + O_OUTER] = v;
    writeSpotCone(this._list, this.index);
  }

  /**
   * Whether the light shines. A hidden light adds nothing, as with intensity 0, and keeps its intensity for when it
   * is shown again.
   * @default true
   */
  get visible(): boolean {
    if (this._state !== ALIVE) dead(this, 'visible');
    return this._linked?.ownsVisible === true ? this._linked.visible : this._list.own[this.index * LIGHT_OWN + O_VISIBLE] !== 0;
  }
  set visible(v: boolean) {
    if (this._state !== ALIVE) dead(this, 'visible');
    if (typeof v !== 'boolean') refuse(this, 'visible', 'true or false', v);
    // In a group this is the light's own flag: a hidden ancestor still hides it.
    if (this._linked?.ownsVisible === true) { this._linked.visible = v; return; }
    this._list.own[this.index * LIGHT_OWN + O_VISIBLE] = v ? 1 : 0;
    writeLightColor(this._list, this.index);
  }

  /** Its tags (scene.findByTag); the scene needs SceneOptions.groups. */
  get tags(): Tags {
    if (this._state !== ALIVE) dead(this, 'tags');
    return (this._root.tags ?? fail('tags: the scene was created without SceneOptions.groups'))(this);
  }

  /**
   * Changes several fields at once, `kind`, `castShadows`, `layer` and `channels` among them. Fields left out keep
   * their values; a field the new kind needs and the light does not have (the `position` of a directional light
   * turned into a point) must be given. May allocate.
   * @returns This light.
   * @throws {EngineError} On an unknown field, a field the kind does not take, `castShadows: true` on a light the
   * scene gave no shadow views, a shadowed light changing kind, and a shadow setting other than near, normalBias,
   * depthBias and moveThreshold (the rest size the atlas). A new near plane draws the light's shadow views anew in the
   * next frame.
   * @example
   * scene.lights.lamp.set({ kind: 'spot', direction: [0, -1, 0], innerAngle: 0.3, outerAngle: 0.5 });
   */
  set(fields: LightFields): this {
    if (this._state !== ALIVE) dead(this, 'set');
    if (fields === null || typeof fields !== 'object') fail(`${label(this)}: set expects an object of light fields`);
    for (const key of Object.keys(fields)) {
      if (!SET_FIELDS.includes(key)) {
        if (key === 'name') fail(`${label(this)}: a light keeps its name; remove it and add another`);
        fail(`${label(this)}: set has no field '${key}'${hint(key, SET_FIELDS)}`);
      }
    }
    if (fields.visible !== undefined && typeof fields.visible !== 'boolean') refuse(this, 'visible', 'true or false', fields.visible);
    if (fields.intensity !== undefined) this._checkIntensity(fields.intensity);
    const list = this._list, i = this.index;
    const kind = fields.kind ?? KINDS[list.kind[i]];
    if ((fields.castShadows === true || fields.shadow !== undefined) && list.shadowView[i] < 0) noShadowViews(label(this));
    // Checked before anything is written; a scene with a shadowed light has the function.
    const shadow = fields.shadow === undefined ? list.descs[i]?.shadow : list.tune!(i, fields.shadow);
    const desc = mergeLight(list, i, kind, fields, label(this), this.name, shadow);
    // A component edit may leave the live vector at zero while the renderer keeps its last valid axis.
    const keepDirection = fields.direction === undefined && kind !== 'point' && list.kind[i] !== LIGHT_POINT;
    writeLight(list, i, desc, keepDirection);
    if (fields.visible !== undefined) this.visible = fields.visible;
    return this;
  }

  /**
   * Takes the light out of the scene. Its slot is free for the next `addLight`, its name is gone from `scene.lights`,
   * and every member of this object throws from now on. Shadow views the light had stay with its slot, unused.
   * Calling it again does nothing.
   */
  remove(): void {
    if (this._state !== ALIVE) return;
    this._linked?.gone(this);
    removeLight(this._root, this);
  }

  _colorChanged(): void {
    if (this._state !== ALIVE) dead(this, 'color');
    writeLightColor(this._list, this.index);
  }

  _positionChanged(): void {
    if (this._state !== ALIVE) dead(this, 'position');
    if (this._list.kind[this.index] === LIGHT_DIRECTIONAL) noMember(this, 'position');
    markLight(this._list, this.index);
  }

  _directionChanged(): void {
    if (this._state !== ALIVE) dead(this, 'direction');
    if (this._list.kind[this.index] === LIGHT_POINT) noMember(this, 'direction');
    writeLightDirection(this._list, this.index);
  }
}

/** The fields `Light.set` takes. */
export interface LightFields {
  readonly kind?: LightKind;
  readonly color?: string | ArrayLike<number>;
  readonly intensity?: number;
  readonly position?: ArrayLike<number>;
  readonly direction?: ArrayLike<number>;
  readonly range?: number;
  readonly radius?: number;
  readonly innerAngle?: number;
  readonly outerAngle?: number;
  readonly layer?: number;
  readonly channels?: number;
  readonly castShadows?: boolean;
  readonly visible?: boolean;
  /** For a light with shadow views: what Light.set may change of its LightDesc.shadow, merged over it. */
  readonly shadow?: {
    readonly near?: number;
    readonly normalBias?: number;
    readonly depthBias?: number;
    readonly moveThreshold?: number;
  };
}

const SET_FIELDS: readonly string[] = ['shadow', 'kind', 'color', 'intensity', 'position', 'direction', 'range', 'radius', 'innerAngle', 'outerAngle', 'layer', 'channels', 'castShadows', 'visible'];

function label(light: Light): string {
  return light.name !== null ? `light '${light.name}'` : `light ${light.index}`;
}

function dead(light: Light, member: string): never {
  return fail(light._state === REMOVED
    ? `${label(light)}.${member}: the light was removed; keep the Light that addLight returns for a new one`
    : `${label(light)}.${member}: the scene was destroyed`);
}

function noMember(light: Light, member: string): never {
  return fail(`${label(light)} is a ${KINDS[light._list.kind[light.index]]} light, which has no ${member}; change its kind with set({ kind, … })`);
}

function refuse(light: Light, member: string, expected: string, v: unknown): never {
  return fail(`${label(light)}.${member}: expected ${expected}, got ${typeof v === 'string' ? `'${v}'` : String(v)}`);
}

function noShadowViews(what: string): never {
  return fail(`${what}: shadow views are made with the scene; put the light into the scene's content with castShadows: true and visible: false`);
}

/** The description of light i after `fields`, from its record and own numbers, for writeLight. */
function mergeLight(list: LightList, i: number, kind: LightKind, fields: LightFields, what: string, name: string | null, shadow: LightDesc['shadow']): LightDesc {
  const own = list.own, w = i * LIGHT_OWN, f = list.f32, o = i * LIGHT_FLOATS, was = list.kind[i];
  let color: ArrayLike<number> = fields.color === undefined ? [own[w + O_COLOR], own[w + O_COLOR + 1], own[w + O_COLOR + 2]] : [0, 0, 0];
  if (typeof fields.color === 'string') {
    if (!hexToLinear(color as number[], fields.color)) fail(`${what}.color: expected a colour '#rgb' or '#rrggbb', or three linear numbers, got '${fields.color}'`);
  } else if (fields.color !== undefined) {
    color = fields.color;
  }
  const base = {
    ...(name !== null ? { name } : {}),
    color, intensity: fields.intensity ?? own[w + O_INTENSITY],
    layer: fields.layer ?? list.u32[o + L_INFO + 1], channels: fields.channels ?? list.u32[o + L_INFO + 3],
    castShadows: fields.castShadows ?? list.wantsShadow[i] !== 0,
    ...(shadow !== undefined ? { shadow } : {}),
  };
  const local = was !== LIGHT_DIRECTIONAL;
  const position = fields.position ?? (local ? [f[o + L_POS], f[o + L_POS + 1], f[o + L_POS + 2]] : undefined);
  const range = fields.range ?? (local ? f[o + L_POS + 3] : undefined);
  const radius = fields.radius ?? (list.descs[i] as { radius?: number } | null)?.radius;
  const direction = fields.direction ?? (was !== LIGHT_POINT ? [own[w + O_DIR], own[w + O_DIR + 1], own[w + O_DIR + 2]] : undefined);
  const innerAngle = fields.innerAngle ?? (was === LIGHT_SPOT ? own[w + O_INNER] : undefined);
  const outerAngle = fields.outerAngle ?? (was === LIGHT_SPOT ? own[w + O_OUTER] : undefined);
  const take = (field: keyof LightFields, ok: boolean): void => {
    if (!ok && fields[field] !== undefined) fail(`${what}: a ${kind} light has no ${field}`);
  };
  take('position', kind !== 'directional'); take('range', kind !== 'directional');
  // development only {
  take('radius', kind !== 'directional');
  if (fields.radius !== undefined && !(fields.radius >= 0)) fail(`${what}.radius: expected metres, 0 or more, got ${fields.radius}`);
  // } development only
  take('direction', kind !== 'point'); take('innerAngle', kind === 'spot'); take('outerAngle', kind === 'spot');
  if (kind === 'directional') return { ...base, kind, direction: direction ?? fail(`${what}: a directional light needs a direction`) } as LightDesc;
  if (position === undefined || range === undefined) fail(`${what}: a ${kind} light needs a position and a range`);
  if (kind === 'point') return { ...base, kind, position, range, radius } as LightDesc;
  if (direction === undefined || innerAngle === undefined || outerAngle === undefined) fail(`${what}: a spot light needs a direction, innerAngle and outerAngle`);
  return { ...base, kind, position, range, radius, direction, innerAngle, outerAngle } as LightDesc;
}

/** The record of `scene.lights` for the lights of `list` as they are now; `byName`: they came as a record. */
export function createLightRoot(list: LightList, byName: boolean): LightRoot {
  const target: Record<string, Light> = byName ? {} : [] as unknown as Record<string, Light>;
  let lights = target;
  // development only {
  // A list may have hundreds of moving lights. Intercept misses on its prototype so
  // updating a known slot never goes through the name diagnostic. Keep Array methods.
  const diagnostic = new Proxy(byName ? target : Object.create(Array.prototype), {
    get(t, key, receiver) {
      if (typeof key === 'string' && !(key in t) && key !== 'then' && key !== 'toJSON' && !/^\d+$/.test(key)) {
        const names = Object.getOwnPropertyNames(target).filter(k => k !== 'length' && !/^\d+$/.test(k));
        fail(`scene.lights has no light '${key}'${hint(key, names)}`);
      }
      return Reflect.get(t, key, receiver);
    },
  });
  if (byName) lights = diagnostic;
  else Object.setPrototypeOf(target, diagnostic);
  // } development only
  const root: LightRoot = { list, byName, bySlot: new Array<Light | null>(list.capacity).fill(null), lights, target };
  for (let i = 0; i < list.count; i++) {
    const d = list.descs[i];
    if (d !== null) addObject(root, i, d.name ?? null);
  }
  return root;
}

function addObject(root: LightRoot, slot: number, name: string | null): Light {
  const light = new Light(root, slot, name);
  root.bySlot[slot] = light;
  if (!root.byName) Object.defineProperty(root.target, slot, { value: light, enumerable: true, configurable: true });
  if (name !== null) defineName(root, name);
  return light;
}

/** (Re)defines `scene.lights[name]`: the one light of that name, a getter that throws for two or more, or nothing. */
function defineName(root: LightRoot, name: string): void {
  const slots: number[] = [];
  for (let i = 0; i < root.bySlot.length; i++) if (root.bySlot[i]?.name === name) slots.push(i);
  if (slots.length === 0) { delete root.target[name]; return; }
  if (slots.length === 1) {
    Object.defineProperty(root.target, name, { value: root.bySlot[slots[0]], enumerable: root.byName, configurable: true, writable: false });
    return;
  }
  Object.defineProperty(root.target, name, {
    enumerable: false, configurable: true,
    get: () => fail(`scene.lights.${name}: ${slots.length} lights have this name; use scene.lights[${slots.join('] or [')}]`),
  });
}

/** Scene.addLight: writes `desc` into the first free slot and returns its Light. */
export function addLight(root: LightRoot, desc: LightDesc): Light {
  if (desc === null || typeof desc !== 'object') fail('addLight: expected a light description');
  // development only {
  checkLightNames(desc, 'addLight');
  // } development only
  const name = desc.name ?? null;
  if (name !== null) {
    checkLightName(name, 'addLight');
    if (root.bySlot.some((l) => l?.name === name)) fail(`addLight: a light named '${name}' is in the scene already`);
  }
  if (desc.castShadows === true) noShadowViews(name !== null ? `addLight '${name}'` : 'addLight');
  const slot = freeLightSlot(root.list);
  if (slot < 0) fail('addLight: all light slots are taken; raise SceneOptions.maxLights');
  writeLight(root.list, slot, desc);
  return addObject(root, slot, name);
}

function removeLight(root: LightRoot, light: Light): void {
  light._state = REMOVED;
  light._position?._detach(); light._direction?._detach(); light._color?._detach();
  root.bySlot[light.index] = null;
  freeLight(root.list, light.index);
  if (!root.byName) delete root.target[light.index];
  if (light.name !== null) defineName(root, light.name);
}

/** Scene.destroy: every Light of the scene throws from now on. */
export function destroyLights(root: LightRoot): void {
  for (const light of root.bySlot) if (light !== null) light._state = DESTROYED;
}

function hint(key: string, names: readonly string[]): string {
  const close = closestNames(key, names);
  return close.length > 0 ? `; did you mean ${close.map((n) => `'${n}'`).join(' or ')}?` : names.length > 0 ? `; it has ${names.map((n) => `'${n}'`).join(', ')}` : '';
}
