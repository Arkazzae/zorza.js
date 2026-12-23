// Names in scene content: createScene takes records by name (`lights: { sun: { … } }`) where it takes lists, and
// resolves them to the lists the backends read before anything is built. Loaded by createScene only for content that
// has a record or a name, so the start of the engine carries none of it (tools/check-architecture.ts, LAZY).

import { fail } from '../core/assert.ts';
import type { LightDesc, MeshDesc, NamedGeometry, NamedMesh, NamedContent, SceneContent } from '../scene-contract/content-types.ts';

import { checkLightName, indexByName } from './instance-transform.ts';
export { checkLightName, closestNames, indexByName, namedObjects, type NamedObjects } from './instance-transform.ts';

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

type Build = (mesh: NamedGeometry & { name: string; material: number }) => MeshDesc;

export function resolveContent(input: NamedContent, build?: Build): SceneContent {
  const materials = input.materials && list(input.materials, 'materials');
  const names = materials?.map(m => m.name) ?? [];
  const material = (m: string | number) => typeof m === 'number' ? m : indexByName(names, m, 'material');
  const original = list<Omit<NamedMesh, 'name'> | NamedGeometry>(input.meshes, 'meshes') as readonly (NamedMesh | (NamedGeometry & { name: string }))[];
  let changed = original !== input.meshes || materials !== input.materials;
  const meshes = original.map(m => {
    if (!('vertices' in m) && 'positions' in m) {
      if (!build) fail('meshes.' + m.name + ': expected a built mesh in a list');
      return build({ ...m, material: material(m.material === undefined ? 0 : m.material) });
    }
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

export function resolveNames(input: NamedContent, build?: Build): Resolved {
  return { content: resolveContent(input, build), lightsByName: input.lights !== undefined && !Array.isArray(input.lights) };
}
