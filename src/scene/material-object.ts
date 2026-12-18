import { fail } from '../core/assert.ts';
import { materialSlot, type SceneCore } from '../render/backend.ts';
import type { HookParam } from '../render/hook-core.ts';
import { MATERIAL_FLOATS, REGION_HOOK } from '../render/material-layout.ts';
import { hookIn, setTextureTransform, writeHookParam } from '../render/materials.ts';
import type { TextureSlot } from '../scene-contract/content-types.ts';
import type { SceneEditor } from './edits.ts';
import { namedObjects, indexByName, type NamedObjects } from './object-names.ts';
import { makeParamsClass, type Params } from './params-object.ts';

export interface Material {
  /** Hook values shared by every draw using this material. */
  readonly params: Params;
  /** Replace the placement of a slot listed in animatedUv. Rotation is in radians, offsets in tiles. */
  setTextureTransform(slot: TextureSlot, offsetU: number, offsetV: number, rotation: number, scaleU: number, scaleV: number): void;
}

const classes = new WeakMap<readonly HookParam[], new (o: Entry) => Params>();
const empty: readonly HookParam[] = [];

class Entry implements Material {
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
      P = makeParamsClass<Entry>(layout, {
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

export function materialObjects(core: () => SceneCore, editor?: SceneEditor | null): NamedObjects<Material> {
  const map = core().materialSlot;
  if (!map) return namedObjects(core().materials.names, i => new Entry(core, i), 'material');
  // Edits append content indices and reuse renderer slots. Keep identity by content index, resolving each use afresh.
  const entries = new Map<number, Entry>();
  editor?.onPublished(plan => {
    for (const index of plan.release.materials) entries.delete(index);
  });
  function read(i: number): Entry {
    let entry = entries.get(i);
    if (!entry) {
      entry = new Entry(core, i);
      entry.slot();
      entries.set(i, entry);
    }
    return entry;
  }
  function* iterate() {
    for (let i = 0; i < map!.length; i++) if (map![i] >= 0) yield read(i);
  }
  return new Proxy(Object.create(null) as NamedObjects<Material>, {
    get(_, key) {
      if (key === Symbol.iterator) return iterate;
      if (typeof key !== 'string') return undefined;
      if (/^(0|[1-9]\d*)$/.test(key)) return read(Number(key));
      const names = core().materials.names;
      const live = map!.map(slot => names[slot]);
      if ((key === 'then' || key === 'toJSON') && !live.includes(key)) return undefined;
      return read(indexByName(live, key, 'material'));
    },
  });
}
