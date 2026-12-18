import { fail } from '../core/assert.ts';
import { materialSlot, type SceneCore } from '../render/backend.ts';
import type { HookParam } from '../render/hook-core.ts';
import { MATERIAL_FLOATS, REGION_HOOK } from '../render/material-layout.ts';
import { hookIn, setTextureTransform, writeHookParam } from '../render/materials.ts';
import type { TextureSlot } from '../scene-contract/content-types.ts';
import { namedObjects, type NamedObjects } from './object-names.ts';
import { makeParamsClass, type Params } from './params-object.ts';

export interface Material {
  /** Hook values shared by every draw using this material. */
  readonly params: Params;
  /** Replace the placement of a slot listed in animatedUv. Rotation is in radians, offsets in tiles. */
  setTextureTransform(slot: TextureSlot, offsetU: number, offsetV: number, rotation: number, scaleU: number, scaleV: number): void;
}

const classes = new WeakMap<readonly HookParam[], new (o: MaterialEntry) => Params>();
const empty: readonly HookParam[] = [];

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

  setTextureTransform(slot: TextureSlot, ou: number, ov: number, rotation: number, su: number, sv: number): void {
    setTextureTransform(this.core().materials, this.slot(), slot, ou, ov, rotation, su, sv);
  }
}

export function materialObjects(core: () => SceneCore): NamedObjects<Material> {
  return namedObjects(core().materials.names, i => new MaterialEntry(core, i), 'material');
}
