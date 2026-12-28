// Optional authored data. The reader loads this module for the first pack that needs it.
// Writers and synchronous inspection always run the full validation below.
import { attributeElementBytes, attributeFormatProblem } from '../core/attribute-format.ts';
import type { MaterialDesc } from '../scene-contract/content-types.ts';
import type { TocMaterial } from './pack-toc.ts';
import type { UvPlacement } from './texture-transform.ts';
import type { TocFields } from './pack-toc-check.ts';
import { PLACEMENT_BYTES, readPlacements } from './placements.ts';

export { addLobeSlots } from './pack-toc-lobes.ts';

/** The placement section of the mesh `name`, for the reader. */
export function readMeshPlacements(fields: TocFields, bytes: Uint8Array, name: string): ReturnType<typeof readPlacements> {
  return readPlacements(bytes, (message) => fields.fail(`mesh '${name}'`, message));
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
      for (const [k, key] of arr(node.meshes, `${q}.meshes`).entries()) {
        const path = `${q}.meshes[${k}]`, index = int(key, path, 0, meshes.length - 1);
        const mesh = meshes[index] as { model: number; placements?: unknown };
        // A mesh kept once (PackInput.sharedGeometry) belongs to every node that places it.
        const fresh = unassigned.delete(index) || (mesh.placements !== undefined && (node.meshes as unknown[]).indexOf(key) === k);
        if (!fresh || mesh.model !== i) fail(path, 'mesh is repeated or belongs to another model');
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
  for (const [i, m] of toc.meshes.entries()) {
    if (m.placements === undefined) continue;
    const p = `meshes[${i}].placements`, held = toc.sections[m.placements];
    if (m.layout !== 'static') fail(p, 'only a static mesh has placements');
    if (held?.kind !== 'vertices' || held.rawLength === 0 || held.rawLength % PLACEMENT_BYTES !== 0) {
      fail(p, `is not a 'vertices' section of a whole number of ${PLACEMENT_BYTES}-byte records`);
    }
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
