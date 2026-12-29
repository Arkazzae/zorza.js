// The meshes of one model: its layout groups split by vertex attributes and named, each built (geometry.ts) into
// GPU meshes with their sections and TOC records, the model's box at rest, and the stats of each group with the uv0
// error its textures see. Hands on the meshes written, the skinned ones the clips' poses bound, and the model's stats.

import { customSignature } from '../asset/vertex-streams.ts';
import { encodeAttribute } from '../core/attribute-format.ts';
import type { Vec3, VertexLayoutName } from '../asset/pack-format.ts';
import { GlbError } from './glb.ts';
import { chargeMesh } from './budget.ts';
import { buildMesh } from './geometry.ts';
import type { PartInput } from './geometry.ts';
import type { SkinnedChunk } from './pose-bounds.ts';
import { selectedNodeName } from './select.ts';
import { isIdentity as isIdentityUv } from '../core/math/uv-affine.ts';
import type { PackBuild } from './build-state.ts';
import type { PlacedModel } from './build-placements.ts';
import type { AssetStats } from './build.ts';
import { turn } from '../asset/place-copies.ts';
import { STATIC_BYTES, encodePlacements, type MeshPlacement } from '../asset/placements.ts';

/** uv0 quantisation error, in texels, above which a texture transform's tiling is reported (warning when packing). */
export const UV_TEXEL_LIMIT = 0.5;

/** One mesh to build: its layout key, name, parts, source node (−1 for a shared group) and, kept once, its copies. */
type MeshPlan = { key: number; meshName: string; parts: PartInput[]; node: number; placements?: MeshPlacement[] };

/** A model with its meshes: what buildMeshes hands its images and clips. */
export interface MeshedModel extends PlacedModel {
  /** The pack's skeleton count before this model's: its skeletons' first index. */
  readonly skeletonBase: number;
  readonly stats: AssetStats;
  readonly plan: MeshPlan[];
  /** The model's meshes (TocModel.meshes). */
  readonly meshIndices: number[];
  /** Skinned GPU meshes, for the bounds over the clips' poses once the clips are built. */
  readonly skinnedChunks: { mesh: number; rig: number; stats: number; chunk: SkinnedChunk }[];
  /** The model's box at rest, over its meshes. */
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
}

/** Two per target: [min(0, default, what clips reach), max(1, default, what clips reach)]. */
function weightRangesOf(defaults: readonly number[], keys: Float64Array | undefined): Float64Array {
  const r = new Float64Array(defaults.length * 2);
  for (let t = 0; t < defaults.length; t++) {
    r[t * 2] = Math.min(0, defaults[t], keys ? keys[t * 2] : 0);
    r[t * 2 + 1] = Math.max(1, defaults[t], keys ? keys[t * 2 + 1] : 1);
  }
  return r;
}

/**
 * The groups in the order their meshes are written: by layout key, then per node in node order. Each
 * splits by vertex attributes (PackInput.attributes): the parts without any first, under the group's own name, then
 * a mesh per set of attributes, named after them.
 */
function meshPlan(model: PlacedModel): MeshPlan[] {
  const { name, rigs, groups, nodeGroups, sharedGroups } = model;
  const keys = [...groups.keys()].sort((a, b) => a - b);
  const bySignature = (parts: PartInput[]): [string, PartInput[]][] => {
    const out = new Map<string, PartInput[]>();
    for (const part of parts) {
      const signature = customSignature(part.prim.streams.custom);
      const list = out.get(signature) ?? [];
      list.push(part);
      out.set(signature, list);
    }
    return [...out].sort((a, b) => (a[0] === '' ? -1 : 0) - (b[0] === '' ? -1 : 0));
  };
  const suffixOf = (signature: string): string => signature === '' ? '' : `@${signature.split(',').map((e) => e.split(':')[0]).join('+')}`;
  const split = keys.map((key) => bySignature(groups.get(key) as PartInput[]));
  const splitNodes = [...nodeGroups].map(([node, g]) => [node, g, bySignature(g.parts)] as const);
  const splitShared = [...sharedGroups].map(([mesh, g]) => [mesh, g, bySignature(g.parts)] as const);
  const groupCount = split.reduce((n, l) => n + l.length, 0) + splitNodes.reduce((n, [, , l]) => n + l.length, 0)
    + splitShared.reduce((n, [, , l]) => n + l.length, 0);
  const plan: MeshPlan[] = [];
  keys.forEach((key, k) => {
    for (const [signature, parts] of split[k]) {
      const base = groupCount === 1 ? name : key < 0 ? `${name}#static` : `${name}#${rigs[key].name}`;
      plan.push({ key, meshName: groupCount === 1 ? base : `${base}${suffixOf(signature)}`, parts, node: -1 });
    }
  });
  // Names taken so far, in a set: a model can have a morphed node per node of the file.
  const planned = new Set(plan.map((p) => p.meshName));
  for (const [node, g, list] of splitNodes) {
    // Display names can repeat. The source index identifies exactly one node even for a shared glTF mesh.
    const label = model.authored ? `node:${node}` : `morph:${g.baseName}`;
    for (const [signature, parts] of list) {
      let meshName = groupCount === 1 ? name : `${name}#${label}${suffixOf(signature)}`;
      if (planned.has(meshName)) meshName = `${meshName}#${node}`;
      planned.add(meshName);
      plan.push({ key: g.key, meshName, parts, node, placements: g.placements });
    }
  }
  for (const [mesh, g, list] of splitShared) {
    for (const [signature, parts] of list) {
      let meshName = groupCount === 1 ? name : `${name}#${g.baseName}${suffixOf(signature)}`;
      if (planned.has(meshName)) meshName = `${meshName}#mesh:${mesh}`;
      planned.add(meshName);
      plan.push({ key: -1, meshName, parts, node: -1, placements: g.placements });
    }
  }
  return plan;
}

/** Grows a box by every copy of the box [lo, hi]: the corners of each, so a turned copy is held loosely. */
function growByCopies(min: Vec3, max: Vec3, lo: ArrayLike<number>, hi: ArrayLike<number>, copies: readonly MeshPlacement[]): void {
  for (const { position, rotation, scale } of copies) {
    for (let k = 0; k < 8; k++) {
      const p = turn(rotation, [0, 1, 2].map((c) => (k >> c & 1 ? hi[c] : lo[c]) * scale[c]));
      for (let c = 0; c < 3; c++) {
        min[c] = Math.min(min[c], p[c] + position[c]);
        max[c] = Math.max(max[c], p[c] + position[c]);
      }
    }
  }
}

/**
 * The one statics section of a model (PackInput.statics), and the records of each placement list in it: meshes that
 * came of one list (split by attributes or by size) share them.
 */
function addStaticsSection(
  build: PackBuild, name: string, plan: readonly MeshPlan[],
): { section: number; ranges: ReadonlyMap<readonly MeshPlacement[], [number, number]> } {
  const ranges = new Map<readonly MeshPlacement[], [number, number]>(), records: MeshPlacement[] = [];
  for (const { placements } of plan) {
    if (placements === undefined || ranges.has(placements)) continue;
    ranges.set(placements, [records.length, placements.length]);
    for (const p of placements) records.push(p);
  }
  if (records.length === 0) return { section: -1, ranges };
  const section = build.addSection({ name: `model/${name}/statics`, kind: 'vertices', bytes: encodePlacements(records, STATIC_BYTES), compressible: true });
  return { section, ranges };
}

/** The model's meshes built and added, with their sections, in plan order. */
export function buildMeshes(build: PackBuild, model: PlacedModel): MeshedModel {
  const { warn, addSection, images, meshes, materials, builtMaterials, skeletons } = build;
  const {
    input, glb, name, modelIndex, selected, rigid, weightKeys, morphOf, firstMaterial, unskinnedKey, instancedNodes, instanceCount,
  } = model;

  // Meshes (their sections come first in the file so geometry streams before textures).
  const skeletonBase = skeletons.length;
  const stats: AssetStats = {
    name, source: input.file, meshes: [], materials: materials.length - firstMaterial, joints: 0, clips: [],
    nodeAnimation: rigid ? { animatedNodes: rigid.animatedCount, staticNodes: rigid.staticCount } : null,
    selectedNodes: selected.map((node) => selectedNodeName(glb, node)),
    textureTransforms: { baked: 0, folded: 0, shader: 0, refused: 0, worstTexels: 0, worstMaterial: '' },
  };
  // Per pack material sampled through a transform: its worst uv0 error in texels, and that texture's without the transform.
  const placedErrors = new Map<number, { texels: number; plain: number; slot: string }>();
  for (let i = firstMaterial; i < materials.length; i++) {
    const uv = builtMaterials[i].uv, tt = stats.textureTransforms;
    if (materials[i].uvBake) tt.baked++;
    if (uv.fold) tt.folded++;
    if (uv.secondary.length > 0 || uv.residual.normal || uv.residual.orm || uv.residual.emissive || uv.residual.transmission || uv.residual.thickness) tt.shader++;
    if (uv.notes.length > 0) tt.refused++;
  }
  const meshIndices: number[] = [];
  // Skinned GPU meshes, for the bounds over the clips' poses once the clips are built.
  const skinnedChunks: { mesh: number; rig: number; stats: number; chunk: SkinnedChunk }[] = [];
  const boundsMin: Vec3 = [Infinity, Infinity, Infinity];
  const boundsMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  const plan = meshPlan(model);
  // The records go first, so that they stream in with the geometry that uses them.
  const statics = input.statics === undefined ? undefined : addStaticsSection(build, name, plan);
  const owners = model.authored && new Map(model.authored.nodes.map(n => [n.source, n]));
  // Splitting the same geometry by visibility node must still charge the largest part's
  // workspace once for the model. Retained bytes and processing steps add up on every call.
  let reservedWork = 0;
  let countedNode = -1;
  for (const { key, meshName, parts, node, placements } of plan) {
    const layout: VertexLayoutName = key < 0 ? 'static' : 'skinned';
    const mo = node >= 0 ? morphOf.get(node) : null;
    const owner = owners?.get(node);
    reservedWork = chargeMesh(glb, parts, `building mesh '${meshName}'`, owners ? reservedWork : 0);
    const mesh = buildMesh(layout, parts, (m) => warn(`${input.file}: mesh '${meshName}': ${m}`), {
      ...(mo ? { weightRanges: weightRangesOf(mo.defaults, weightKeys.get(node)) } : {}),
      // An impostor's quad turns to the camera about its box, so it keeps its own.
      ...(input.positionStep === undefined || input.impostor ? {} : { positionStep: input.positionStep }),
    });
    if (!mesh) {
      warn(`${input.file}: mesh '${meshName}' has no triangles left; skipped`);
      continue;
    }
    const chunkNames = mesh.chunks.length === 1 ? [meshName] : mesh.chunks.map((_, k) => `${meshName}/${k}`);
    // uv0 error in texels, worst texture: see MeshStatsEntry.uv0ErrorTexels.
    let texelError = 0;
    const uvError = mesh.stats.errors;
    const formats: string[] = [];
    let submeshCount = 0;
    mesh.chunks.forEach((chunk, k) => {
      const chunkName = chunkNames[k];
      const vertices = addSection({ name: `mesh/${chunkName}/vertices`, kind: 'vertices', bytes: chunk.vertexBytes, compressible: true });
      const secondaryUv = chunk.secondaryUv ? addSection({
        name: `mesh/${chunkName}/secondary-uv`, kind: 'vertices', bytes: chunk.secondaryUv, compressible: true,
      }) : undefined;
      const attributeSections = mesh.attributes.map((a, j) => {
        const format = model.attributeFormats.get(a.name);
        // Geometry welds and orders float32 values; a compact format is written from what it gives.
        const bytes = format === undefined ? chunk.attributes[j]
          : encodeAttribute(chunk.attributes[j], a.size, format, (value, v) => {
            throw new GlbError(`${model.input.file}: mesh ${chunkName}: attribute ${a.name}: value ${value} at vertex ${v} is outside what ${format} holds`);
          });
        return {
          name: a.name, size: a.size, ...(format === undefined ? {} : { format }),
          section: addSection({ name: `mesh/${chunkName}/attribute/${a.name}`, kind: 'vertices', bytes, compressible: true }),
        };
      });
      const indices = addSection({ name: `mesh/${chunkName}/indices`, kind: 'indices', bytes: chunk.indexBytes, compressible: true });
      const morphSection = chunk.morphBytes ? addSection({ name: `mesh/${chunkName}/morph`, kind: 'morph', bytes: chunk.morphBytes, compressible: true }) : -1;
      meshIndices.push(meshes.length);
      if (chunk.variantBindings && model.materialVariants) {
        for (const binding of chunk.variantBindings) model.materialVariants.bindings.push({ mesh: meshes.length, ...binding });
      }
      if (owner) (owner.meshes ??= []).push(meshes.length);
      let placementSection: number | undefined, placementRange: [number, number] | undefined;
      if (placements) {
        if (statics) {
          placementSection = statics.section;
          placementRange = statics.ranges.get(placements);
        } else {
          placementSection = addSection({ name: `mesh/${chunkName}/placements`, kind: 'vertices', bytes: encodePlacements(placements), compressible: true });
        }
        // With authored, every node that places the mesh owns it.
        for (const source of new Set(placements.map((p) => p.node))) {
          const node = owners ? owners.get(source) : undefined;
          if (node) (node.meshes ??= []).push(meshes.length);
        }
      }
      if (key >= 0) {
        skinnedChunks.push({
          mesh: meshes.length, rig: key, stats: stats.meshes.length,
          chunk: {
            vertexBytes: chunk.vertexBytes, vertexCount: chunk.vertexCount, vertexStride: mesh.vertexStride, ranges: mesh.ranges,
            morphExtents: chunk.morphExtents,
          },
        });
      }
      meshes.push({
        name: chunkName,
        model: modelIndex,
        layout,
        vertexStride: mesh.vertexStride,
        vertexCount: chunk.vertexCount,
        vertices,
        ...(secondaryUv === undefined ? {} : { secondaryUv }),
        // Only on a mesh kept once, so other packs keep their bytes.
        ...(placementSection === undefined ? {} : { placements: placementSection }),
        ...(placementRange === undefined ? {} : { placementRange }),
        // Only on a mesh with attributes, so other packs keep their bytes.
        ...(attributeSections.length > 0 ? { attributes: attributeSections } : {}),
        indices,
        indexFormat: chunk.indexFormat,
        indexCount: chunk.indexCount,
        positionOffset: mesh.ranges.positionOffset,
        positionScale: mesh.ranges.positionScale,
        // Only with a position step, so other packs keep their bytes.
        ...(mesh.positionStep === undefined ? {} : { positionStep: mesh.positionStep }),
        uv0Offset: mesh.ranges.uv0Offset,
        uv0Scale: mesh.ranges.uv0Scale,
        hasUv0: mesh.hasUv0,
        hasUv1: mesh.hasUv1,
        // Only when present, so a pack without vertex colours keeps its bytes.
        ...(mesh.hasColor ? { vertexColors: true } : {}),
        boundsMin: chunk.boundsMin,
        boundsMax: chunk.boundsMax,
        submeshes: chunk.submeshes,
        parts: chunk.parts,
        skeleton: key < 0 ? -1 : skeletonBase + key,
        // Only on a mesh with morph targets, so other packs keep their bytes.
        ...(mo && mesh.morph ? {
          morph: {
            targets: mesh.morph.targets,
            section: morphSection,
            attributes: mesh.morph.attributes,
            scales: mesh.morph.scales,
            weights: mo.defaults,
            ...(mo.names ? { names: mo.names } : {}),
            skeleton: mo.rig < 0 ? -1 : skeletonBase + mo.rig,
            firstWeight: mo.first,
          },
        } : {}),
      });
      // The model's box is the rest pose's: a game stands the model with it.
      if (placements) growByCopies(boundsMin, boundsMax, chunk.restMin, chunk.restMax, placements);
      else for (let c = 0; c < 3; c++) {
        boundsMin[c] = Math.min(boundsMin[c], chunk.restMin[c]);
        boundsMax[c] = Math.max(boundsMax[c], chunk.restMax[c]);
      }
      for (const sm of chunk.submeshes) {
        const mat = materials[sm.material];
        const total = builtMaterials[sm.material].uv.total;
        const set = mat.uvBake ? mat.uvBake.texCoord : 0;
        // Each texture with the map from the stored uv0 to the UV it is sampled with (occlusion shares the ORM slot's).
        const refs = [
          [mat.baseColorTexture, total.baseColor, 'baseColorTexture'], [mat.normalTexture, total.normal, 'normalTexture'],
          [mat.emissiveTexture, total.emissive, 'emissiveTexture'], [mat.occlusion, total.orm, 'occlusionTexture'],
          [mat.roughness, total.orm, 'metallicRoughnessTexture'],
          [mat.specular?.texture ?? null, total.specular, 'specularTexture'],
          [mat.specular?.colorTexture ?? null, total.specularColor, 'specularColorTexture'],
          [mat.glass?.transmissionTexture ?? null, total.transmission, 'transmissionTexture'],
          [mat.glass?.thicknessTexture ?? null, total.thickness, 'thicknessTexture'],
          [mat.clearcoat?.texture ?? null, total.clearcoat, 'clearcoatTexture'],
          [mat.clearcoat?.roughnessTexture ?? null, total.clearcoatRoughness, 'clearcoatRoughnessTexture'],
          [mat.clearcoat?.normalTexture ?? null, total.clearcoatNormal, 'clearcoatNormalTexture'],
          [mat.sheen?.colorTexture ?? null, total.sheenColor, 'sheenColorTexture'],
          [mat.sheen?.roughnessTexture ?? null, total.sheenRoughness, 'sheenRoughnessTexture'],
          [mat.diffuseRoughness?.texture ?? null, total.diffuseRoughness, 'diffuseRoughnessTexture'],
          [mat.iridescence?.texture ?? null, total.iridescence, 'iridescenceTexture'],
          [mat.iridescence?.thicknessTexture ?? null, total.iridescenceThickness, 'iridescenceThicknessTexture'],
          [mat.anisotropy?.texture ?? null, total.anisotropy, 'anisotropyTexture'],
          [mat.bump?.texture ?? null, null, 'bumpTexture'],
        ] as const;
        for (const [ref, map, slot] of refs) {
          if (!ref || ref.texCoord !== set) continue;
          const img = images.images[ref.texture];
          const plain = uvError.uv0 * Math.max(img.width, img.height);
          if (!map || isIdentityUv(map)) {
            texelError = Math.max(texelError, plain);
          } else {
            const [eu, ev] = uvError.uv0Axis;
            const texels = Math.max(
              (Math.abs(map[0]) * eu + Math.abs(map[1]) * ev) * img.width,
              (Math.abs(map[2]) * eu + Math.abs(map[3]) * ev) * img.height,
            );
            texelError = Math.max(texelError, texels);
            const e = placedErrors.get(sm.material);
            if (!e || texels > e.texels) placedErrors.set(sm.material, { texels, plain, slot });
          }
        }
      }
      formats.push(chunk.indexFormat);
      submeshCount += chunk.submeshes.length;
    });
    // Several attribute sets can split one node into consecutive groups. Count its source placements only once.
    const instances = owner && countedNode !== node ? model.nodeGroups.get(node)!.instances : 0;
    countedNode = node;
    stats.meshes.push({
      ...mesh.stats,
      name: meshName,
      layout,
      chunks: mesh.chunks.length,
      indexFormats: formats,
      submeshes: submeshCount,
      hasUv1: mesh.hasUv1,
      hasColor: mesh.hasColor,
      uv0ErrorTexels: texelError,
      instancedNodes: placements ? 0 : key === unskinnedKey && node < 0 ? instancedNodes : Number(instances > 0),
      instances: placements ? 0 : key === unskinnedKey && node < 0 ? instanceCount : instances,
      ...(mesh.positionStep === undefined ? {} : { positionStep: mesh.positionStep }),
      // Set only for a mesh kept once, so the stats of other packs are as they were.
      ...(placements ? { copies: placements.length } : {}),
      rawBytes: mesh.chunks.reduce((n, c) => n + c.vertexBytes.length + c.indexBytes.length, 0),
      poseBounds: null,
    });
  }
  // The 16-bit uv0 grid spans the mesh's UV range, and a texture tiled N times sees N times its error.
  // Half a texel is where a vertex can land on the neighbouring texel: past it, and only where the
  // transform is what took it there, the packer says so.
  for (const [index, e] of placedErrors) {
    const tt = stats.textureTransforms;
    if (e.texels > tt.worstTexels) { tt.worstTexels = e.texels; tt.worstMaterial = materials[index].name; }
    if (e.texels > UV_TEXEL_LIMIT && e.texels > e.plain) {
      warn(
        `${input.file}: material '${materials[index].name}': its texture transform puts the uv0 quantisation error at ` +
          `${e.texels.toFixed(2)} texel of its ${e.slot} (${e.plain.toFixed(2)} without the transform); the 16-bit uv0 grid ` +
          `spans the mesh's UV range, so a texture tiled N times sees N times its error`,
      );
    }
  }
  return Object.assign(model, { skeletonBase, stats, plan, meshIndices, skinnedChunks, boundsMin, boundsMax });
}
