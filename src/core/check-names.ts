// The development copy's check of the names in a material, an options object or a light description: JavaScript points
// at no misspelt field, and the object would be taken as if it were absent. Every import of this module is in a
// development-only region, so the production build has none of it.

// development only {
import { fail } from './assert.ts';

/** The names of 0.7 and of three.js, by what they are now. */
const RENAMED: Readonly<Record<string, string>> = {
  baseColorFactor: 'color (and alpha for its fourth number)', emissiveFactor: 'emissive', roughnessFactor: 'roughness', metallicFactor: 'metallic',
  baseColorTexture: 'colorTexture', baseColorUv: 'colorUv', factor: 'strength', colorFactor: 'color', texture: 'strengthTexture',
  transmissionFactor: 'transmission', thicknessFactor: 'thickness',
  map: 'colorTexture', normalMap: 'normalTexture', roughnessMap: 'ormTexture', metalnessMap: 'ormTexture', emissiveMap: 'emissiveTexture',
  aoMap: 'occlusion', bumpMap: 'bump', opacity: 'alpha', transparent: 'alphaMode', side: 'doubleSided',
};

/** Edit distance of two names, letters compared without case. */
function distance(a: string, b: string): number {
  a = a.toLowerCase(); b = b.toLowerCase();
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** Refuses a name of `object` that `known` does not have, naming the place, the name and the closest name it has. */
export function checkNames(object: object, known: Readonly<Record<string, 1>>, where: string, prefix = '', noun = 'field'): void {
  for (const key of Object.keys(object)) {
    // An accessor is a member of the game's own object, which createApp3D leaves alone: only a written value is a name.
    if (Object.hasOwn(known, key) || Object.getOwnPropertyDescriptor(object, key)!.get !== undefined) continue;
    const renamed = Object.hasOwn(RENAMED, key) ? RENAMED[key] : undefined;
    let closest = '', best = Infinity;
    for (const name of Object.keys(known)) { const d = distance(key, name); if (d < best) { best = d; closest = name; } }
    const hint = renamed !== undefined && Object.hasOwn(known, renamed.split(' ')[0]) ? `${prefix}${renamed}` : `${prefix}${closest}`;
    fail(`${where}: unknown ${noun} ${prefix}${key}; did you mean ${hint}?`);
  }
}
// } development only
