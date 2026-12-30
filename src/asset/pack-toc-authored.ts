// Optional authored data. The reader loads this module for the first pack that needs it.
// Writers and synchronous inspection always run the full validation below.
import { positionStepProblem } from '../core/math/grid-corner.ts';
import { attributeElementBytes, attributeFormatProblem } from '../core/attribute-format.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';
import type { TocMaterial, TocMesh } from './pack-toc.ts';
import type { UvPlacement } from './texture-transform.ts';
import type { TocFields } from './pack-toc-check.ts';
import type { Pack, PackContent, PackContentOptions } from './pack-reader.ts';
import { PLACEMENT_BYTES, STATIC_BYTES, readPlacements } from './placements.ts';

export { addLobeSlots } from './pack-toc-lobes.ts';

/**
 * Pack.content of a pack that left textures in a library (BuildOptions.library). It reads a view of the pack whose
 * table of contents has the library's entries in those places, with the library's sections after its own, so content()
 * itself needs to know nothing about libraries.
 */
export async function libraryContent(
  pack: Pack, fields: TocFields, modelNames: readonly string[] | undefined, options: PackContentOptions,
): Promise<PackContent> {
  const { toc } = pack, { library } = options;
  const name = toc.library!.name, own = toc.sections.length;
  const held = new Map(library?.toc.textures.map((t) => [t.hash, t]));
  const textures = toc.textures.map((t) => {
    if (t.library === undefined) return t;
    const refuse = (message: string): never => fields.fail(`texture '${t.name}' (hash ${t.hash})`, `is in the library '${name}'${message}`);
    if (library === undefined) return refuse(', which content() was not given; open that pack and pass it as { library }');
    const found = held.get(t.hash);
    const given = `the library given (models from ${library.toc.models.map((m) => m.source).join(', ') || 'no file'}; ${library.toc.textures.length} textures)`;
    if (found === undefined || found.library !== undefined) return refuse(`, and ${given} does not hold it`);
    const missing = t.usages.filter((u) => !found.usages.includes(u));
    if (missing.length > 0) return refuse(`, and ${given} holds it for ${found.usages.join('+')}, not for ${missing.join('+')}`);
    const moved = (section: number): number => (section < 0 ? section : section + own);
    return { ...found, name: t.name, section: moved(found.section), variants: found.variants?.map((v) => ({ ...v, section: moved(v.section) })) };
  });
  // Several textures may name one of the library's: in buffer mode every read would inflate it again.
  const read = new Map<number, Promise<Uint8Array>>();
  const shared = (i: number): Promise<Uint8Array> => {
    let bytes = read.get(i);
    if (bytes === undefined) read.set(i, bytes = library!.section(i));
    return bytes;
  };
  const view = new (pack.constructor as typeof Pack)(
    pack.header, { ...toc, textures, sections: toc.sections.concat(library?.toc.sections ?? []), library: undefined },
    (i) => (i < own ? pack.section(i) : shared(i - own)), undefined, pack.done, pack.verify,
  );
  return view.content(modelNames, options);
}

/** Buffer reads would inflate the same section for every mesh. Streams share the bytes already
 * and must be able to release them through Pack.release(). */
const statics = new WeakMap<Pack, Map<number, Promise<Uint8Array>>>();

/** The placements of the mesh `m`, for the reader. */
export async function readMeshPlacements(pack: Pack, fields: TocFields, m: TocMesh, buffered: boolean): Promise<ReturnType<typeof readPlacements>> {
  const index = m.placements!, range = m.placementRange;
  const fail = (message: string): never => fields.fail(`mesh '${m.name}'`, message);
  if (range === undefined) return readPlacements(await pack.section(index), fail);
  let held = statics.get(pack);
  if (buffered && held === undefined) statics.set(pack, held = new Map());
  let section = held?.get(index);
  if (section === undefined) {
    section = pack.section(index);
    held?.set(index, section);
  }
  const bytes = await section;
  return readPlacements(bytes.subarray(range[0] * STATIC_BYTES, (range[0] + range[1]) * STATIC_BYTES), fail, STATIC_BYTES);
}
import type { PackToc, TocModel } from './pack-toc.ts';
import { checkMaterialVariants } from './pack-toc-variants.ts';
import { checkLobeToc, declaresLobe, optionalFields as lobeFields } from './pack-toc-lobes.ts';
import { checkBumpToc, stateFields, type PlacementTools } from './pack-toc-states.ts';

// The GLB importer calls the same checks before copying a projection or a light. Keep glTF's original
// clipping planes and magnification signs. Runtime projection limits do not apply to these records.
export function checkAuthoredCamera(fields: TocFields, value: unknown, p: string): void {
  const { fail, fin, obj, oneOf } = fields;
  const c = obj(value, p);
  const type = oneOf(c.type, `${p}.type`, ['perspective', 'orthographic'] as const);
  const q = `${p}.${type}`, projection = obj(c[type], q);
  const near = fin(projection.znear, `${q}.znear`);
  if (type === 'perspective') {
    if (c.orthographic !== undefined) fail(p, 'has two projections');
    const yfov = fin(projection.yfov, `${q}.yfov`);
    if (yfov <= 0 || yfov >= Math.PI) fail(`${q}.yfov`, 'must be between zero and pi radians');
    if (near <= 0) fail(`${q}.znear`, 'must be positive');
    if (projection.aspectRatio !== undefined && fin(projection.aspectRatio, `${q}.aspectRatio`) <= 0) fail(`${q}.aspectRatio`, 'must be positive');
  } else {
    if (c.perspective !== undefined) fail(p, 'has two projections');
    for (const key of ['xmag', 'ymag']) {
      if (fin(projection[key], `${q}.${key}`) === 0) fail(`${q}.${key}`, 'must be nonzero');
    }
    if (near < 0) fail(`${q}.znear`, 'must be nonnegative');
  }
  if (type === 'orthographic' || projection.zfar !== undefined) {
    if (fin(projection.zfar, `${q}.zfar`) <= near) fail(`${q}.zfar`, 'must exceed znear');
  }
}

export function checkAuthoredLight(fields: TocFields, value: unknown, p: string): void {
  const { fail, fin, obj, oneOf, vec } = fields;
  const light = obj(value, p);
  const type = oneOf(light.type, `${p}.type`, ['directional', 'point', 'spot'] as const);
  vec(light.color, `${p}.color`, 3);
  if ((light.color as number[]).some(c => c < 0 || c > 1)) fail(`${p}.color`, 'components must be in [0, 1]');
  const intensity = fin(light.intensity, `${p}.intensity`);
  if (intensity < 0 || !Number.isFinite(Math.fround(intensity))) fail(`${p}.intensity`, 'must be finite and nonnegative in float32');
  if (light.range !== undefined) {
    if (type === 'directional') fail(`${p}.range`, 'directional light has no range');
    const range = Math.fround(fin(light.range, `${p}.range`));
    if (!(range > 0 && range < Infinity)) fail(`${p}.range`, 'must be finite and positive in float32');
  }
  if (type === 'spot') {
    const spot = obj(light.spot, `${p}.spot`);
    const inner = fin(spot.innerConeAngle, `${p}.spot.innerConeAngle`);
    const outer = fin(spot.outerConeAngle, `${p}.spot.outerConeAngle`);
    if (inner < 0 || outer <= inner || outer > Math.PI / 2) fail(`${p}.spot`, 'expected 0 ≤ innerConeAngle < outerConeAngle ≤ pi/2');
  } else if (light.spot !== undefined) fail(`${p}.spot`, 'only a spot light has a cone');
}

function checkExtras(fields: TocFields, value: unknown, p: string): void {
  const { fail, obj } = fields;
  if (value === undefined) return;
  for (const [key, v] of Object.entries(obj(value, p))) {
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') fail(p, 'invalid key');
    if (v !== null && typeof v !== 'string' && typeof v !== 'boolean' && !Number.isFinite(v)) fail(p, 'expected scalar values');
  }
}

function definitions(fields: TocFields, value: unknown, p: string, check: (fields: TocFields, v: unknown, path: string) => void): number {
  const { arr, fail, int, obj, str } = fields;
  const ids = new Set<number>();
  const list = arr(value, p);
  for (const [i, record] of list.entries()) {
    const path = `${p}[${i}]`, entry = obj(record, path);
    const source = int(entry.source, `${path}.source`, 0, Number.MAX_SAFE_INTEGER);
    if (ids.has(source)) fail(`${path}.source`, 'duplicate definition');
    ids.add(source);
    str(entry.name, `${path}.name`);
    check(fields, entry, path);
  }
  return list.length;
}

/** Source ids can be sparse. Checking parents as we go excludes forward references and cycles in linear time. */
function checkAuthored(fields: TocFields, model: TocModel, i: number, meshes: unknown[]): Map<number, Float32Array> {
  const { arr, bool, fail, int, mul, obj, str, vec } = fields;
  const p = `models[${i}].authored`, scene = obj(model.authored, p);
  int(scene.source, `${p}.source`, -1, Number.MAX_SAFE_INTEGER);
  str(scene.name, `${p}.name`);
  checkExtras(fields, scene.extras, `${p}.extras`);
  const cameras = definitions(fields, scene.cameras, `${p}.cameras`, checkAuthoredCamera);
  const lights = definitions(fields, scene.lights, `${p}.lights`, checkAuthoredLight);
  const usedCameras = new Set<number>(), usedLights = new Set<number>(), worlds = new Map<number, Float32Array>();
  const indices = model.meshes as number[], unassigned = new Set(indices);
  if (unassigned.size !== indices.length) fail(`models[${i}].meshes`, 'duplicate mesh');
  for (const [j, value] of arr(scene.nodes, `${p}.nodes`).entries()) {
    const q = `${p}.nodes[${j}]`, node = obj(value, q);
    const source = int(node.source, `${q}.source`, 0, Number.MAX_SAFE_INTEGER);
    if (worlds.has(source)) fail(`${q}.source`, 'duplicate node');
    const parent = int(node.parent, `${q}.parent`, -1, Number.MAX_SAFE_INTEGER);
    if (parent !== -1 && !worlds.has(parent)) fail(`${q}.parent`, 'must name an earlier node by source index');
    str(node.name, `${q}.name`);
    bool(node.visible, `${q}.visible`);
    vec(node.local, `${q}.local`, 16);
    const m = node.local as number[];
    if (m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) fail(`${q}.local`, 'expected an affine matrix');
    // Camera and light attachments use float32 world matrices. Two finite scales can overflow when composed.
    const world = new Float32Array(m);
    if (parent !== -1) mul(world, worlds.get(parent)!, world);
    if (!world.every(Number.isFinite)) fail(`${q}.local`, 'world transform must be finite in float32');
    worlds.set(source, world);
    checkExtras(fields, node.extras, `${q}.extras`);
    if (node.camera !== undefined) usedCameras.add(int(node.camera, `${q}.camera`, 0, cameras - 1));
    if (node.light !== undefined) usedLights.add(int(node.light, `${q}.light`, 0, lights - 1));
    if (node.meshes !== undefined) {
      const here = new Set<number>();
      for (const [k, key] of arr(node.meshes, `${q}.meshes`).entries()) {
        const path = `${q}.meshes[${k}]`, index = int(key, path, 0, meshes.length - 1);
        const mesh = meshes[index] as { model: number; placements?: unknown };
        // A mesh kept once (PackInput.sharedGeometry) belongs to every node that places it.
        const fresh = unassigned.delete(index) || (mesh.placements !== undefined && !here.has(index));
        if (!fresh || mesh.model !== i) fail(path, 'mesh is repeated or belongs to another model');
        here.add(index);
      }
    }
  }
  if (unassigned.size) fail(`${p}.nodes`, 'every model mesh needs an owner');
  if (usedCameras.size !== cameras) fail(`${p}.cameras`, 'unreferenced camera');
  if (usedLights.size !== lights) fail(`${p}.lights`, 'unreferenced light');
  return worlds;
}

/** The fields of a lit TOC material that the optional parts of the reader give: the lobes and a separate occlusion map. */
export function optionalFields(
  m: TocMaterial, uv: UvPlacement, warn: (message: string) => void,
): (textureIndex: Parameters<ReturnType<typeof lobeFields>>[0], tools: PlacementTools) => Partial<MaterialDesc> {
  // The lobes take their slots out of `uv`'s second set first.
  const lobes = lobeFields(m, uv, warn);
  return (textureIndex, tools) => ({ ...lobes(textureIndex), ...stateFields(m, uv, warn, textureIndex, tools) });
}

export function checkAuthoredScenes(fields: TocFields, toc: PackToc): PackToc {
  const { fail } = fields;
  if (toc.materials.some(declaresLobe)) {
    checkLobeToc(fields, toc);
  }
  checkBumpToc(fields, toc);
  // Meshes on a shared grid (PackInput.positionStep): the decode box is 65,535 steps on every axis.
  for (const [i, { positionStep: step, positionScale }] of toc.meshes.entries()) {
    if (step === undefined) continue;
    const problem = positionStepProblem(step);
    if (problem !== null) fail(`meshes[${i}].positionStep`, problem);
    for (let c = 0; c < 3; c++) if (positionScale[c] !== 65535 * step) fail(`meshes[${i}].positionScale`, `not 65,535 steps of ${String(step)}`);
  }
  // Compact vertex attributes (TocVertexAttribute.format): a format this engine knows, and a section of its size.
  for (const [i, m] of toc.meshes.entries()) {
    for (const [j, a] of (m.attributes ?? []).entries()) {
      if (a.format === undefined) continue;
      const p = `meshes[${i}].attributes[${j}]`, problem = attributeFormatProblem(a.format, a.size);
      if (problem !== null) fail(`${p}.format`, `'${a.name}' ${problem} (a damaged pack, or one a newer engine wrote)`);
      const bytes = attributeElementBytes(a.size, a.format), held = toc.sections[a.section].rawLength;
      if (held !== m.vertexCount * bytes) fail(`${p}.section`, `holds ${held} bytes, expected ${m.vertexCount} × ${bytes}`);
    }
  }
  // What the copies of all meshes may take: the parts of one mesh, cut by size or by attributes, name the same records
  // and each gets its own. The budget is the pack's, as in pack-toc-check.ts checkWorkAsked, not one section's.
  let left = 1 << 24;
  for (const s of toc.sections) left += 4 * Math.min(s.rawLength, 1032 * s.length);
  for (const [i, m] of toc.meshes.entries()) {
    if (m.placements === undefined) {
      if (m.placementRange !== undefined) fail(`meshes[${i}].placementRange`, 'needs placements');
      continue;
    }
    const p = `meshes[${i}].placements`, held = toc.sections[m.placements];
    if (m.layout !== 'static') fail(p, 'only a static mesh has placements');
    const bytes = m.placementRange === undefined ? PLACEMENT_BYTES : STATIC_BYTES;
    if (held?.kind !== 'vertices' || held.rawLength === 0 || held.rawLength % bytes !== 0) {
      fail(p, `is not a 'vertices' section of a whole number of ${bytes}-byte records`);
    }
    if (m.placementRange !== undefined) {
      const q = `meshes[${i}].placementRange`, range = m.placementRange as unknown, count = held.rawLength / STATIC_BYTES;
      const [first, n] = Array.isArray(range) && range.length === 2 ? range as number[] : [NaN, NaN];
      if (!(Number.isInteger(first) && Number.isInteger(n) && first >= 0 && n >= 1 && first + n <= count)) {
        fail(q, `is not [first, count] within the section's ${count} records`);
      }
    }
    left -= (m.placementRange?.[1] ?? held.rawLength / bytes) * bytes;
    if (left < 0) fail(p, 'the meshes ask for too many copies of the records; cut a mesh into fewer parts or place it less often');
  }
  for (const [i, model] of toc.models.entries()) {
    if (model.materialVariants !== undefined) checkMaterialVariants(fields, toc, i);
    if (model.authored === undefined) continue;
    const worlds = checkAuthored(fields, model, i, toc.meshes);
    model.nodes?.forEach(({ source }, j) => {
      if (!worlds.has(source)) fail(`models[${i}].nodes[${j}].source`, 'not in the authored scene');
    });
  }
  return toc;
}
