// The parts of a model that has meshes kept once (MeshDesc.placements, PackInput.sharedGeometry): one per copy. Loaded
// by engine-models.ts only when a model of the scene has such a mesh.

import type { SceneModel } from './asset/merge-models.ts';
import { fail } from './core/assert.ts';
import type { MeshPlacement } from './scene-contract/content-types.ts';
import { Instance, type AddOptions } from './scene/instance.ts';

/** The parts scene.add makes of a model with copies, in order. The arrays go by part; `patch` finishes the object. */
export interface CopyPlan {
  /** Each part's mesh, as a scene index and as a pack index. */
  readonly meshes: readonly number[];
  readonly tocMeshes: readonly number[];
  /** What each part is added with over the model's own options. */
  readonly extra: readonly (AddOptions | undefined)[];
  /** The source of each part that is a copy. */
  readonly sources: readonly (MeshPlacement | undefined)[];
  /** Redefines what differs on the model object when its handle is not drawn. */
  patch(o: Instance, parts: readonly Instance[], props: PropertyDescriptorMap): void;
}

/** The plan of `model`, whose meshes are `tocMeshes` in its pack. */
export function planCopies(model: SceneModel, tocMeshes: readonly number[]): CopyPlan {
  const descs = model.copies!;
  const meshes: number[] = [], toc: number[] = [], extra: (AddOptions | undefined)[] = [], sources: (MeshPlacement | undefined)[] = [];
  const part = (i: number, options?: AddOptions, source?: MeshPlacement): void => {
    meshes.push(model.meshes[i]); toc.push(tocMeshes[i]); extra.push(options); sources.push(source);
  };
  // The first part is the model's handle and stands at the model's pose, so it is a mesh in model space. A stretch
  // mesh takes stretch children only, so the handle is a plain mesh when the model has one. A model made of copies
  // alone gets an anchor, never drawn.
  const order = [...descs.keys()];
  let first = order.findIndex((i) => descs[i].placements === undefined && descs[i].stretch !== true);
  if (first < 0) first = order.findIndex((i) => descs[i].placements === undefined);
  const anchored = first < 0;
  if (anchored) part(Math.max(0, descs.findIndex((d) => d.stretch !== true)), { visible: false, castShadows: false });
  else order.unshift(...order.splice(first, 1));
  for (const i of order) {
    const copies = descs[i].placements;
    if (copies === undefined) part(i);
    else for (const copy of copies) {
      const { position, rotation, scale, lightMask, castShadows, visibility } = copy;
      part(i, {
        position, quaternion: rotation, scale, ...(lightMask === undefined ? null : { lightMask }),
        ...(castShadows === undefined ? null : { castShadows }), ...(visibility === undefined ? null : { visibility }),
      }, copy);
    }
  }
  return {
    meshes, tocMeshes: toc, extra, sources,
    patch(o, parts, props) {
      if (!anchored) return;
      // The anchor stays hidden whatever the model is told.
      const drawn = parts.slice(1), proto = Instance.prototype, desc = Object.getOwnPropertyDescriptor(proto, 'visible')!;
      props._drawn = { value: drawn[0] };
      // The anchor casts nothing, so the model answers with its first drawn part.
      const casts = Object.getOwnPropertyDescriptor(proto, 'castShadows')!;
      props.castShadows = {
        get() { return casts.get!.call(drawn[0]); },
        set(value) { for (const p of drawn) casts.set!.call(p, value); },
      };
      props.visible = {
        get() { return desc.get!.call(o._linked !== null ? o : drawn[0]); },
        set(value) {
          if (o._linked !== null) desc.set!.call(o, value);
          else for (const p of drawn) desc.set!.call(p, value);
        },
      };
      props._applyVisible = { value: (v: boolean) => { for (const p of drawn) proto._applyVisible.call(p, v); } };
    },
  };
}

/** addMany takes one mesh, not the copies of one. */
export function refuseMany(key: string): never {
  return fail('addMany: ' + key + ' was packed with sharedGeometry, which places copies of its mesh; use scene.add, or pack it without the option');
}
