import { fail } from '../core/assert.ts';
import { hexToLinear } from '../core/math/color.ts';
import { materialSlot, type SceneCore } from '../render/backend.ts';
import type { HookParam } from '../render/hook-core.ts';
import { M_BASE_COLOR, M_EMISSIVE, M_PBR, MATERIAL_FLOATS, MG_ATTENUATION, REGION_GLASS, REGION_HOOK } from '../render/material-layout.ts';
import {
  ALPHA_MASK, ALPHA_OPAQUE, FEATURE_GLASS_FALLBACK, FEATURE_IMPOSTOR, hookIn, markParams, materialOptions, setTextureTransform, UNLIT,
  type MaterialSet,
} from '../render/materials.ts';
import type { TextureSlot } from '../scene-contract/content-types.ts';
import { namedObjects, type NamedObjects } from './instance-transform.ts';
import { makeParamsClass, type Params } from './params-object.ts';

/**
 * A material of the scene, shared by every draw that uses it. A write reaches the next frame and every view; a value
 * that does not change uploads nothing. Instance tints are separate and still multiply the colour. Baked lighting
 * (irradiance grids, lightmaps) keeps the values it was built from.
 */
export interface Material {
  /** Base colour in linear RGB. Set it as MaterialDesc.color: '#rrggbb' (sRGB) or linear numbers. A read is a new array. */
  get color(): readonly number[];
  set color(value: string | ArrayLike<number>);
  /**
   * Opacity from 0 to 1, for a 'mask', 'blend' or 'additive' material. An 'opaque' material refuses another value: it
   * would need another pipeline, so create it with the alpha mode it needs.
   */
  alpha: number;
  /** Emissive colour in linear RGB, which may exceed 1. Set it as MaterialDesc.emissive. Lit materials only. */
  get emissive(): readonly number[];
  set emissive(value: string | ArrayLike<number>);
  /** 0 to 1. Lit materials only. */
  metallic: number;
  /** 0 to 1. Lit materials only. */
  roughness: number;
  /** Any finite number. Lit materials other than impostors. */
  normalScale: number;
  /** 0 to 1. Lit materials other than impostors. */
  occlusionStrength: number;
  /** Hook values shared by every draw using this material. */
  readonly params: Params;
  /** Replace the placement of a slot listed in animatedUv. Rotation is in radians, offsets in tiles. */
  setTextureTransform(slot: TextureSlot, offsetU: number, offsetV: number, rotation: number, scaleU: number, scaleV: number): void;
}

const classes = new WeakMap<readonly HookParam[], new (o: MaterialEntry) => Params>();
const empty: readonly HookParam[] = [];
// A colour string is parsed here before it is compared, so a write allocates nothing.
const scratch = new Float64Array(3);

/** The writable properties: name, offset in the material's block and, for a number, its range. */
const FIELDS: readonly (readonly [field: string, at: number, min?: number, max?: number])[] = [
  ['color', M_BASE_COLOR], ['emissive', M_EMISSIVE], ['alpha', M_BASE_COLOR + 3, 0, 1], ['roughness', M_PBR, 0, 1],
  ['metallic', M_PBR + 1, 0, 1], ['normalScale', M_PBR + 2, -Infinity, Infinity], ['occlusionStrength', M_PBR + 3, 0, 1],
];

/** Merged with the class below: its properties are defined from FIELDS. */
export interface MaterialEntry extends Material {}

export class MaterialEntry {
  readonly core: () => SceneCore;
  readonly index: number;
  private fields?: Params;

  constructor(core: () => SceneCore, index: number) {
    this.core = core;
    this.index = index;
  }

  slot(): number {
    const core = this.core(), slot = materialSlot(core, this.index);
    if (slot < 0 || slot >= core.materials.count) fail(`material ${this.index} is not in the scene`);
    return slot;
  }

  get params(): Params {
    const slot = this.slot();
    if (this.fields) return this.fields;
    const layout = this.core().materials.hookParamsOf?.[slot] ?? empty;
    let P = classes.get(layout);
    if (!P) {
      P = makeParamsClass<MaterialEntry>(layout, {
        input: hookIn,
        base: o => (REGION_HOOK * o.core().materials.count + o.slot()) * MATERIAL_FLOATS,
        values: o => o.core().materials.data,
        // A material with parameters names a hook, for which its scene's build loaded the options' code.
        write: (o, p) => materialOptions.m!.param(o.core().materials, o.slot(), p.name),
        where: o => `material ${o.index}`,
      });
      classes.set(layout, P);
    }
    return this.fields = new P(this);
  }

  setTextureTransform(slot: TextureSlot, ou: number, ov: number, rotation: number, su: number, sv: number): void {
    setTextureTransform(this.core().materials, this.slot(), slot, ou, ov, rotation, su, sv);
  }

  static {
    for (const [field, at, min, max] of FIELDS) {
      Object.defineProperty(this.prototype, field, {
        configurable: true,
        get(this: MaterialEntry) { return read(this, field, at, min); },
        set(this: MaterialEntry, value: unknown) { write(this, field, at, value, min, max); },
      });
    }
  }
}

const where = (o: MaterialEntry, set: MaterialSet, slot: number, field: string): string =>
  `material ${o.index} (${set.names[slot]}).${field}`;

/** An impostor's block keeps its grid and kind where the normal scale and occlusion strength would be. */
function checkStored(o: MaterialEntry, set: MaterialSet, slot: number, field: string): void {
  if ((field === 'normalScale' || field === 'occlusionStrength') && set.featuresOf[slot] & FEATURE_IMPOSTOR) {
    fail(`${where(o, set, slot, field)}: an impostor material has no ${field}`);
  }
}

/** A property of FIELDS: a number, or for a row without a range a colour, which is a new array. */
function read(o: MaterialEntry, field: string, at: number, min: number | undefined): number | number[] {
  const slot = o.slot(), set = o.core().materials, data = set.data, from = slot * MATERIAL_FLOATS + at;
  checkStored(o, set, slot, field);
  return min === undefined ? [data[from], data[from + 1], data[from + 2]] : data[from];
}

function write(o: MaterialEntry, field: string, at: number, value: unknown, min: number | undefined, max = 0): void {
  const slot = o.slot(), set = o.core().materials, data = set.data, to = slot * MATERIAL_FLOATS + at;
  checkStored(o, set, slot, field);
  if (field !== 'color' && field !== 'alpha' && set.featuresOf[slot] & UNLIT) {
    fail(`${where(o, set, slot, field)}: an unlit material draws its colour and alpha only`);
  }
  if (min === undefined) {
    let rgb = scratch as ArrayLike<number>;
    if (typeof value === 'string') {
      if (!hexToLinear(scratch, value)) fail(`${where(o, set, slot, field)} is '${value}', not a colour: '#rrggbb' or '#rgb', or three linear numbers`);
    } else {
      rgb = value as ArrayLike<number>;
      if (rgb === null || typeof rgb !== 'object' || !(rgb.length >= 3)) fail(`${where(o, set, slot, field)} needs 3 numbers`);
      if (field === 'color' && rgb.length === 4) fail(`${where(o, set, slot, field)} has four numbers; alpha is a field of its own`);
      for (let k = 0; k < 3; k++) {
        if (typeof rgb[k] !== 'number' || !Number.isFinite(Math.fround(rgb[k]))) fail(`${where(o, set, slot, field)} has a non-finite number`);
      }
    }
    let changed = false;
    for (let k = 0; k < 3; k++) {
      const v = Math.fround(rgb[k]);
      if (data[to + k] !== v) { data[to + k] = v; changed = true; }
    }
    if (changed) mark(set, slot, false);
    return;
  }
  const v = Math.fround(value as number);
  if (typeof value !== 'number' || !Number.isFinite(v) || !(value >= min && value <= max)) {
    fail(`${where(o, set, slot, field)} must be ${Number.isFinite(min) ? `a number from ${min} to ${max}` : 'a finite number'}, not ${String(value)}`);
  }
  if (data[to] === v) return;
  if (field === 'alpha') {
    // The blended stand-in of glass is in the blend class whatever the material declared; its block keeps that class.
    const declared = set.featuresOf[slot] & FEATURE_GLASS_FALLBACK
      ? data[(REGION_GLASS * set.count + slot) * MATERIAL_FLOATS + MG_ATTENUATION + 3] : set.alphaOf[slot];
    if (declared === ALPHA_OPAQUE) {
      fail(`${where(o, set, slot, field)}: the material is opaque, and seeing through it needs another pipeline; create it with alphaMode 'mask' or 'blend'`);
    }
  }
  data[to] = v;
  mark(set, slot, field === 'alpha');
}

/**
 * Marks the block for upload. A masked caster's coverage follows its alpha, and a hook's may read any of the values,
 * so the cached shadows are drawn again then.
 */
function mark(set: MaterialSet, slot: number, alpha: boolean): void {
  markParams(set, slot * MATERIAL_FLOATS);
  if (set.alphaOf[slot] === ALPHA_MASK && (alpha || (set.hookOf?.[slot] ?? 0) !== 0)) set.shadowsStale = true;
}

export function materialObjects(core: () => SceneCore): NamedObjects<Material> {
  return namedObjects(core().materials.names, i => new MaterialEntry(core, i), 'material');
}
