// Load-time planning of per-axis instance scale (ARCHITECTURE §5, Instance data): which meshes SceneOptions.stretch
// lists, and which get stretch and mirror twin rows and pipelines (the listed ones, and those of instanced statics
// placed with a per-axis or negative scale). Pure: tested in Node.

import { fail } from '../core/assert.ts';
import type { ResolvedContent } from './content-defaults.ts';
import { alphaClass, impostorFeatures } from './materials.ts';
import { materialMerges, staticAxes, staysInstanced, staticReadsTargets } from './static-merge.ts';
import type { StretchOptions, StretchPlan } from './forward-variants.ts';

/**
 * GL spawns every static: it spawns those of a mesh with twins on the twin rows itself, with `twins` as the list for
 * the time (gl/scene.ts), and `listed` stays SceneOptions.stretch's. WebGPU only spawns statics that read render
 * targets, such as glass: the meshes of those with a per-axis scale are listed while they spawn, and `listed` is
 * `own`, SceneOptions.stretch's list, again after (renderer.ts), so the game's spawns of them are refused as on GL.
 */
export function buildStretchPlan(
  content: ResolvedContent, opts: StretchOptions & { readonly hooks?: unknown; readonly shaders?: unknown }, readsTargets: ((m: number) => boolean) | null,
  vertexStage: (m: number) => boolean = () => false,
): StretchPlan {
  // As renderer.ts's hookMap: with an empty list the scene has no hook, and its meshes with attributes stay instanced.
  const hooked = [opts.hooks, opts.shaders].some((list) => Array.isArray(list) && list.length > 0);
  for (const [i, s] of content.statics.entries()) checkStaticScale(s.scale, i);
  const { listed, twins } = stretchMeshes(content, opts.stretch, readsTargets !== null && opts.mergeStatics !== false, hooked, vertexStage);
  const own = readsTargets === null ? undefined : listed.slice();
  if (readsTargets !== null) for (const s of content.statics) {
    if (staticAxes(s.scale) && (content.meshes[s.mesh].clusterLod || content.meshes[s.mesh].clusterStream || staticReadsTargets(content.meshes, s, readsTargets))) listed[s.mesh] = twins[s.mesh] = 1;
  }
  // GL keeps every twin variant unless the caller chose static-only stretch.
  const fixed = readsTargets === null ? opts.stretch === 'static' : !listed.includes(1);
  const stretchMaterials = fixed && !opts.editable && twins.includes(1)
    ? staticStretchMaterials(content, twins, readsTargets === null) : undefined;
  return { listed, twins, stretchMaterials, own };
}

/** A static's scale: a number, or three numbers (a per-axis scale, negative for a mirrored axis); none 0. */
export function checkStaticScale(scale: number | ArrayLike<number>, i: number): void {
  if (typeof scale === 'number') {
    if (!(Number.isFinite(scale) && scale !== 0)) fail(`static ${i}: scale must be a finite number other than 0, got ${scale}`);
    return;
  }
  if (!(scale !== null && typeof scale === 'object' && scale.length >= 3)) fail(`static ${i}: scale must be a number or three numbers`);
  for (let k = 0; k < 3; k++) {
    if (!(Number.isFinite(scale[k]) && scale[k] !== 0)) fail(`static ${i}: scale component ${k} must be a finite number other than 0, got ${scale[k]}`);
  }
}

/**
 * Meshes enabled globally or with `stretch: true` (MeshDesc.stretch), every instance of which is stretch-capable, and those that get
 * stretch and mirror twin rows and pipelines: the listed ones and those of statics placed with a per-axis or negative
 * scale that stay instanced (merged ones bake theirs; `merge` is SceneOptions.mergeStatics).
 */
function stretchMeshes(
  content: ResolvedContent, stretch: StretchOptions['stretch'], merge: boolean, hooked: boolean, vertexStage: (m: number) => boolean,
): { listed: Uint8Array; twins: Uint8Array } {
  const n = content.meshes.length, listed = new Uint8Array(n), twins = new Uint8Array(n);
  if (stretch === true) listed.fill(1);
  for (let i = 0; i < n; i++) if (content.meshes[i].stretch === true) listed[i] = 1;
  twins.set(listed);
  const statics = content.statics;
  if (statics.some(s => staticAxes(s.scale) !== null)) {
    const uses = new Uint32Array(n);
    for (const s of statics) uses[s.mesh]++;
    // A scene with hooks carries attributes into a merged mesh unless edits may update them (static-merge.ts), so they are
    // no reason here; hook-streams.ts may not be loaded yet, so staysInstanced is not left to ask it. Without hooks such a
    // mesh stays instanced. A twin too many is not free: an edit replaces no mesh with twins.
    const meshes = !hooked ? content.meshes : content.meshes.map((m) =>
      (m.attributes?.length && !(m as { readonly mutable?: boolean }).mutable ? { ...m, attributes: undefined } : m));
    const mergeable = (m: number, attributes?: unknown): boolean => !attributes && (!(m >= 0 && m < content.materials.length)
      || materialMerges(alphaClass(content.materials[m]), vertexStage(m), impostorFeatures(content.materials[m]), content.materials[m]));
    for (let si = 0; si < statics.length; si++) {
      if (staticAxes(statics[si].scale) === null) continue;
      if (!merge || staysInstanced(meshes, statics, uses, si, mergeable)) twins[statics[si].mesh] = 1;
    }
  }
  return { listed, twins };
}

/**
 * In a fixed world with no dynamic stretch list, only materials assigned to stretch twins need their extra
 * variants. Bit 0 allows the regular winding and bit 1 the mirror. WebGL spawns all placements of a twin mesh
 * through its regular stretch variant before applying scale. It needs both steps even for a mirrored placement.
 * An absent mask preserves every combination for later edits, dynamic overrides and spawned glass.
 */
function staticStretchMaterials(content: ResolvedContent, twins: Uint8Array, spawned: boolean): Uint8Array {
  const mask = new Uint8Array(content.materials.length);
  for (const s of content.statics) {
    if (!twins[s.mesh]) continue;
    const a = staticAxes(s.scale);
    if (!a && !spawned) continue;
    const mirror = a && (Number(a[0] < 0) ^ Number(a[1] < 0) ^ Number(a[2] < 0));
    const bits = mirror ? (spawned ? 3 : 2) : 1;
    const subs = content.meshes[s.mesh].submeshes;
    for (let i = 0; i < subs.length; i++) mask[s.materials?.[i] ?? subs[i].material] |= bits;
  }
  return mask;
}
