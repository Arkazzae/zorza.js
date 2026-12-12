// Load-time planning of per-axis instance scale (ARCHITECTURE §5, Instance data): which meshes SceneOptions.stretch
// lists, and which get stretch and mirror twin rows and pipelines (the listed ones, and those of instanced statics
// placed with a per-axis or negative scale). Pure: tested in Node.

import { fail } from '../core/assert.ts';
import type { ResolvedContent } from './content-defaults.ts';
import { ALPHA_BLEND, alphaClass } from './materials.ts';
import { staticAxes, staysInstanced } from './static-merge.ts';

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
 * The meshes `stretch` (SceneOptions.stretch) lists, every instance of which is stretch-capable, and those that get
 * stretch and mirror twin rows and pipelines: the listed ones and those of statics placed with a per-axis or negative
 * scale that stay instanced (merged ones bake theirs; `merge` is SceneOptions.mergeStatics). Fails, naming it, on a
 * listed mesh that does not exist.
 */
export function stretchMeshes(
  content: ResolvedContent, stretch: boolean | readonly (number | string)[] | undefined, merge: boolean,
): { listed: Uint8Array; twins: Uint8Array } {
  const n = content.meshes.length, listed = new Uint8Array(n), twins = new Uint8Array(n);
  if (stretch === true) listed.fill(1);
  else if (Array.isArray(stretch)) {
    for (const entry of stretch as readonly (number | string)[]) {
      const i = typeof entry === 'number' ? entry : content.meshes.findIndex(m => m.name === entry);
      if (!(Number.isInteger(i) && i >= 0 && i < n)) fail(`SceneOptions.stretch: no mesh ${typeof entry === 'string' ? `named ${entry}` : entry}`);
      listed[i] = 1;
    }
  }
  twins.set(listed);
  const statics = content.statics;
  if (statics.some(s => staticAxes(s.scale) !== null)) {
    const uses = new Uint32Array(n);
    for (const s of statics) uses[s.mesh]++;
    const mergeable = (m: number): boolean => !(m >= 0 && m < content.materials.length) || (alphaClass(content.materials[m]) !== ALPHA_BLEND
      && content.materials[m].hook === undefined && content.materials[m].shader === undefined);
    for (let si = 0; si < statics.length; si++) {
      if (staticAxes(statics[si].scale) === null) continue;
      if (!merge || staysInstanced(content.meshes, statics, uses, si, mergeable)) twins[statics[si].mesh] = 1;
    }
  }
  return { listed, twins };
}
