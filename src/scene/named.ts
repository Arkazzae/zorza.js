// Names in scene content: createScene takes records by name (`lights: { sun: { … } }`) where it takes lists, and
// resolves them to the lists the backends read before anything is built. Loaded by createScene only for content that
// has a record or a name, so the start of the engine carries none of it (tools/check-architecture.ts, LAZY).

import { fail } from '../core/assert.ts';
import type { LightDesc, NamedMesh, NamedContent, SceneContent } from '../scene-contract/content-types.ts';

/** The content as lists, and whether its lights came as a record (found by name only in `scene.lights`). */
export interface Resolved {
  readonly content: SceneContent;
  readonly lightsByName: boolean;
}

/** Resolves the records and names of `content` to lists; throws on a name that is not valid or not unique. */
function resolveLights(content: NamedContent): Resolved {
  const lights = content.lights;
  if (lights === undefined) return { content: content as SceneContent, lightsByName: false };
  if (Array.isArray(lights)) {
    (lights as readonly LightDesc[]).forEach((l, i) => { if (l?.name !== undefined) checkLightName(l.name, `createScene: lights[${i}]`); });
    return { content: content as SceneContent, lightsByName: false };
  }
  if (lights === null || typeof lights !== 'object') fail('createScene: lights is a list or a record of lights by name');
  const list: LightDesc[] = [];
  for (const [name, light] of Object.entries(lights as Readonly<Record<string, LightDesc>>)) {
    checkLightName(name, `createScene: lights.${name}`);
    if (light === null || typeof light !== 'object') fail(`createScene: lights.${name} is not a light description`);
    if (light.name !== undefined && light.name !== name) fail(`createScene: lights.${name} has name '${light.name}'; in a record the key is the name`);
    list.push(light.name === name ? light : { ...light, name });
  }
  return { content: { ...content, lights: list } as SceneContent, lightsByName: true };
}

function list<T extends object>(input: readonly T[] | Readonly<Record<string, T>>, what: string): readonly T[] {
  if (Array.isArray(input)) return input;
  return Object.entries(input as Readonly<Record<string, T>>).map(([name, value]) => {
    if (!name || /^\d+$/.test(name)) fail(what + ': expected a non-numeric name, got ' + name);
    if (!value || typeof value !== 'object') fail(what + '.' + name + ': expected a description');
    return { ...value, name };
  });
}

export function resolveContent(input: NamedContent): SceneContent {
  const materials = input.materials && list(input.materials, 'materials');
  const names = materials?.map(m => m.name) ?? [];
  const material = (m: string | number) => typeof m === 'number' ? m : indexByName(names, m, 'material');
  const original = list(input.meshes, 'meshes') as readonly NamedMesh[];
  let changed = original !== input.meshes || materials !== input.materials;
  const meshes = original.map(m => {
    if (m.material === undefined && m.submeshes.every(s => typeof s.material === 'number')) return m;
    changed = true;
    const { material: all, ...mesh } = m;
    return { ...mesh, submeshes: m.submeshes.map(s => ({ ...s, material: material(all ?? s.material) })) };
  });
  const statics = input.statics?.map(s => {
    if (typeof s.mesh !== 'string' && !s.materials?.some(m => typeof m === 'string')) return s;
    changed = true;
    const mesh = typeof s.mesh === 'string' ? indexByName(meshes.map(m => m.name), s.mesh, 'mesh') : s.mesh;
    return { ...s, mesh, materials: s.materials?.map(material) };
  });
  return resolveLights(changed ? { ...input, meshes, materials, statics } : input).content;
}

export function resolveNames(input: NamedContent): Resolved {
  return { content: resolveContent(input), lightsByName: input.lights !== undefined && !Array.isArray(input.lights) };
}

/** Names that would hide a member of the record or the list, or read as an index. */
function reservedName(name: string): boolean {
  return name in Array.prototype || /^(0|[1-9]\d*)$/.test(name) || name === '__proto__';
}

/** Checks a light's name for `scene.lights`; `what` names the light in the error. */
export function checkLightName(name: unknown, what: string): void {
  if (typeof name !== 'string' || name === '') fail(`${what}: a light's name is a non-empty string`);
  if (reservedName(name)) fail(`${what}: '${name}' cannot name a light (a member of every list, or an index)`);
}

/** Edit distance of `a` and `b` (insertions, deletions, substitutions), at most `limit` + 1. */
function distance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      row.push(v);
      if (v < best) best = v;
    }
    if (best > limit) return limit + 1;
    prev = row;
  }
  return prev[b.length];
}

/**
 * The names of `names` closest to `key`, best first, at most three: those within a third of the key's length in
 * edits (at least two), or that equal it but for case. Empty when none is that close.
 */
export function closestNames(key: string, names: readonly string[]): string[] {
  const limit = Math.max(2, Math.floor(key.length / 3)), lower = key.toLowerCase();
  return names
    .map((name) => ({ name, d: name.toLowerCase() === lower ? 0 : distance(lower, name.toLowerCase(), limit) }))
    .filter((e) => e.d <= limit)
    .sort((a, b) => a.d - b.d || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, 3)
    .map((e) => e.name);
}

export function indexByName(names: readonly (string | undefined)[], name: string, what: string): number {
  const index = names.indexOf(name);
  if (index < 0) {
    const near = closestNames(name, names.filter((n): n is string => !!n));
    fail("no " + what + " named '" + name + "'" + (near.length ? ". Did you mean " + near.join(', ') + '?' : ''));
  }
  if (names.indexOf(name, index + 1) >= 0) fail("multiple " + what + " entries named '" + name + "', use the index");
  return index;
}

export type NamedObjects<T> = Readonly<Record<string | number, T>> & Iterable<T>;

export function namedObjects<T>(names: readonly (string | undefined)[], make: (index: number) => T, what: string): NamedObjects<T> {
  const target = Object.create(null) as NamedObjects<T>;
  const cache = new Map<number, T>();
  function read(i: number): T {
    if (!cache.has(i)) cache.set(i, make(i));
    return cache.get(i)!;
  }
  const counts = new Map<string, number>();
  for (const name of names) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  names.forEach((name, i) => {
    const alias = name && !/^\d+$/.test(name) ? name : undefined;
    const unique = !!alias && counts.get(alias) === 1;
    Object.defineProperty(target, i, { enumerable: !unique, get: () => read(i) });
    if (alias && !Object.hasOwn(target, alias)) Object.defineProperty(target, alias, {
      enumerable: unique, get: () => read(unique ? i : indexByName(names, alias, what)),
    });
  });
  Object.defineProperty(target, Symbol.iterator, { value: function* () {
    for (let i = 0; i < names.length; i++) yield read(i);
  } });
  let result = target;
  // development only {
  result = new Proxy(target, {
    get(t, key) {
      if (typeof key === 'string' && key !== 'then' && key !== 'toJSON' && !(key in t)) indexByName(names, key, what);
      return Reflect.get(t, key);
    },
  });
  // } development only
  return result;
}
