import { fail } from '../core/assert.ts';
import { hexToLinear } from '../core/math/color.ts';
import { materialSlot, type SceneCore } from '../render/backend.ts';
import type { HookParam } from '../render/hook-core.ts';
import { M_BASE_COLOR, M_EMISSIVE, M_PBR, MATERIAL_FLOATS, MG_ATTENUATION, REGION_GLASS, REGION_HOOK } from '../render/material-layout.ts';
import {
  ALPHA_MASK, ALPHA_OPAQUE, FEATURE_GLASS_FALLBACK, FEATURE_IMPOSTOR, hookIn, markParams, setTextureTransform, UNLIT, writeHookParam,
  type MaterialSet,
} from '../render/materials.ts';
import type { TextureSlot } from '../scene-contract/content-types.ts';
import { namedObjects, type NamedObjects } from './object-names.ts';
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

export class MaterialEntry implements Material {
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
        write: (o, p) => writeHookParam(o.core().materials, o.slot(), p.name),
        where: o => `material ${o.index}`,
      });
      classes.set(layout, P);
    }
    return this.fields = new P(this);
  }

  get color(): readonly number[] { return this.colour(M_BASE_COLOR); }
  set color(value: string | ArrayLike<number>) { this.setColour('color', M_BASE_COLOR, value); }
  get emissive(): readonly number[] { return this.colour(M_EMISSIVE); }
  set emissive(value: string | ArrayLike<number>) { this.setColour('emissive', M_EMISSIVE, value); }
  get alpha(): number { return this.number('alpha', M_BASE_COLOR + 3); }
  set alpha(value: number) { this.setNumber('alpha', M_BASE_COLOR + 3, value, 0, 1); }
  get roughness(): number { return this.number('roughness', M_PBR); }
  set roughness(value: number) { this.setNumber('roughness', M_PBR, value, 0, 1); }
  get metallic(): number { return this.number('metallic', M_PBR + 1); }
  set metallic(value: number) { this.setNumber('metallic', M_PBR + 1, value, 0, 1); }
  get normalScale(): number { return this.number('normalScale', M_PBR + 2); }
  set normalScale(value: number) { this.setNumber('normalScale', M_PBR + 2, value, -Infinity, Infinity); }
  get occlusionStrength(): number { return this.number('occlusionStrength', M_PBR + 3); }
  set occlusionStrength(value: number) { this.setNumber('occlusionStrength', M_PBR + 3, value, 0, 1); }

  private where(set: MaterialSet, slot: number, field: string): string {
    return `material ${this.index} (${set.names[slot]}).${field}`;
  }

  private colour(at: number): number[] {
    const o = this.slot() * MATERIAL_FLOATS + at, data = this.core().materials.data;
    return [data[o], data[o + 1], data[o + 2]];
  }

  /** An impostor's block keeps its grid and kind where the normal scale and occlusion strength would be. */
  private checkStored(set: MaterialSet, slot: number, field: string): void {
    if ((field === 'normalScale' || field === 'occlusionStrength') && set.featuresOf[slot] & FEATURE_IMPOSTOR) {
      fail(`${this.where(set, slot, field)}: an impostor material has no ${field}`);
    }
  }

  private number(field: string, at: number): number {
    const slot = this.slot(), set = this.core().materials;
    this.checkStored(set, slot, field);
    return set.data[slot * MATERIAL_FLOATS + at];
  }

  private checkLit(set: MaterialSet, slot: number, field: string): void {
    if (field !== 'color' && field !== 'alpha' && set.featuresOf[slot] & UNLIT) {
      fail(`${this.where(set, slot, field)}: an unlit material draws its colour and alpha only`);
    }
  }

  private setColour(field: 'color' | 'emissive', at: number, value: string | ArrayLike<number>): void {
    const slot = this.slot(), set = this.core().materials;
    this.checkLit(set, slot, field);
    let rgb: ArrayLike<number> = scratch;
    if (typeof value === 'string') {
      if (!hexToLinear(scratch, value)) fail(`${this.where(set, slot, field)} is '${value}', not a colour: '#rrggbb' or '#rgb', or three linear numbers`);
    } else {
      if (value === null || typeof value !== 'object' || !(value.length >= 3)) fail(`${this.where(set, slot, field)} needs 3 numbers`);
      if (field === 'color' && value.length === 4) fail(`${this.where(set, slot, field)} has four numbers; alpha is a field of its own`);
      for (let k = 0; k < 3; k++) {
        if (typeof value[k] !== 'number' || !Number.isFinite(Math.fround(value[k]))) fail(`${this.where(set, slot, field)} has a non-finite number`);
      }
      rgb = value;
    }
    const block = slot * MATERIAL_FLOATS, data = set.data;
    let changed = false;
    for (let k = 0; k < 3; k++) {
      const v = Math.fround(rgb[k]);
      if (data[block + at + k] !== v) { data[block + at + k] = v; changed = true; }
    }
    if (changed) this.changed(set, slot, false);
  }

  private setNumber(field: string, at: number, value: number, min: number, max: number): void {
    const slot = this.slot(), set = this.core().materials;
    this.checkStored(set, slot, field);
    this.checkLit(set, slot, field);
    const v = Math.fround(value);
    if (typeof value !== 'number' || !Number.isFinite(v) || !(value >= min && value <= max)) {
      fail(`${this.where(set, slot, field)} must be ${Number.isFinite(min) ? `a number from ${min} to ${max}` : 'a finite number'}, not ${String(value)}`);
    }
    const o = slot * MATERIAL_FLOATS + at;
    if (set.data[o] === v) return;
    if (field === 'alpha') {
      // The blended stand-in of glass is in the blend class whatever the material declared; its block keeps that class.
      const declared = set.featuresOf[slot] & FEATURE_GLASS_FALLBACK
        ? set.data[(REGION_GLASS * set.count + slot) * MATERIAL_FLOATS + MG_ATTENUATION + 3] : set.alphaOf[slot];
      if (declared === ALPHA_OPAQUE) {
        fail(`${this.where(set, slot, field)}: the material is opaque, and seeing through it needs another pipeline; create it with alphaMode 'mask' or 'blend'`);
      }
    }
    set.data[o] = v;
    this.changed(set, slot, field === 'alpha');
  }

  /**
   * Marks the block for upload. A masked caster's coverage follows its alpha, and a hook's may read any of the values,
   * so the cached shadows are drawn again then.
   */
  private changed(set: MaterialSet, slot: number, alpha: boolean): void {
    markParams(set, slot * MATERIAL_FLOATS);
    if (set.alphaOf[slot] === ALPHA_MASK && (alpha || (set.hookOf?.[slot] ?? 0) !== 0)) set.shadowsStale = true;
  }

  setTextureTransform(slot: TextureSlot, ou: number, ov: number, rotation: number, su: number, sv: number): void {
    setTextureTransform(this.core().materials, this.slot(), slot, ou, ov, rotation, su, sv);
  }
}

export function materialObjects(core: () => SceneCore): NamedObjects<Material> {
  return namedObjects(core().materials.names, i => new MaterialEntry(core, i), 'material');
}
