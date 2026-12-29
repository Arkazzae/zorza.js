// The placements of one model: every node's mesh placed once (or once per instance, EXT_mesh_gpu_instancing),
// each primitive extracted as a part with its material, or as a set of points and lines. Hands on the parts in their
// layout groups (static, per skeleton, per morphed or authored node), the materials and the images they first used,
// and the instancing counts the mesh stats report.

import type { Vec3 } from '../asset/pack-format.ts';
import { GlbError, chargeBytes, chargeSteps } from './glb.ts';
import { meshCost, refuseBeyond } from './budget.ts';
import type { PartInput } from './geometry.ts';
import { INSTANCING_EXTENSION, MAX_EXPANDED_VERTICES, readNodeInstances } from './instancing.ts';
import { buildMaterial } from './materials.ts';
import { bindVariants, readMaterialVariants } from './material-variants.ts';
import type { TocMaterialVariants } from '../asset/pack-format.ts';
import type { Mat4 } from './math.ts';
import { extractPrimitive } from './primitives.ts';
import { bindToJoint } from './rigid.ts';
import { animatedSlotsOf, readPointerChannels } from './pointer.ts';
import type { PointerChannel } from './pointer.ts';
import { bakeUv } from './uv.ts';
import { normalFrameTurns } from '../asset/texture-transform.ts';
import { extractLines, LINE_MODES, type SourceLines } from './lines.ts';
import { planShared } from './shared.ts';
import { planStatics } from './statics.ts';
import type { MeshPlacement } from '../asset/placements.ts';
import type { PackBuild } from './build-state.ts';
import type { RiggedModel } from './build-rigs.ts';

/** A glTF material as the model's parts use it: its pack material, and whether that is normal mapped. */
export type MaterialUse = { index: number; normalMapped: boolean };

/** A model with its parts placed: what placeNodes hands the building of its meshes. */
export interface PlacedModel extends RiggedModel {
  readonly materialVariants?: TocMaterialVariants;
  /** glTF image index to pack image, for the images the model's materials sample. */
  readonly imageIndex: Map<number, number>;
  /** The model's points and lines, in node order (TocModel.lines). */
  readonly modelLines: SourceLines[];
  readonly materialMap: Map<number, MaterialUse>;
  /** Per glTF material with a volume, its pack material per scale of the placements baked with it. */
  readonly volumes: Map<number, Map<string, MaterialUse>>;
  /** The pack's material and image counts before this model's. */
  readonly firstMaterial: number;
  readonly imagesBefore: number;
  /** KHR_animation_pointer channels per animation. */
  readonly pointers: PointerChannel[][];
  /** Primitive instances grouped by layout: key −1 static, else asset-local skeleton. */
  readonly groups: Map<number, PartInput[]>;
  /** Nodes that keep their own group, keyed by source index. All authored nodes can change visibility independently. */
  readonly nodeGroups: Map<number, { key: number; parts: PartInput[]; baseName: string; instances: number; placements?: MeshPlacement[] }>;
  /** Where geometry without a skin goes: the static group (−1), or the one mesh of a rigidly animated model (0). */
  readonly unskinnedKey: number;
  /** The meshes kept once (PackInput.sharedGeometry), by glTF mesh: their parts and copies. Empty without the option. */
  readonly sharedGroups: Map<number, { parts: PartInput[]; baseName: string; placements: MeshPlacement[] }>;
  /** EXT_mesh_gpu_instancing nodes expanded, and the instances they were expanded to. */
  readonly instancedNodes: number;
  readonly instanceCount: number;
}

/** What a part costs beyond its arrays: its records, its name and its place in the group lists. */
const PART_RECORD_BYTES = 512;
/** Primitive modes extracted as triangles (primitives.ts): list, strip and fan. */
const TRIANGLE_MODES: readonly unknown[] = [4, 5, 6];

/**
 * materialOf: the pack material of glTF material `gltfIndex` for a part placed with `world`, built on its first use;
 * one with a volume gets one per scale of the placements baked into its parts.
 */
function materialLookup(
  build: PackBuild, model: RiggedModel, imageIndex: Map<number, number>, materialMap: Map<number, MaterialUse>,
  volumes: Map<number, Map<string, MaterialUse>>, animatedSlots: ReturnType<typeof animatedSlotsOf>,
): (gltfIndex: number, world: Mat4 | null) => MaterialUse {
  const { warn, images, materials, builtMaterials } = build;
  const { glb, modelIndex } = model;
  return (gltfIndex: number, world: Mat4 | null): MaterialUse => {
    let m = materialMap.get(gltfIndex);
    if (!m) {
      const b = buildMaterial(glb, gltfIndex, modelIndex, images, imageIndex, warn, animatedSlots.get(gltfIndex) ?? null);
      m = { index: materials.length, normalMapped: b.normalMapped };
      materials.push(b.material);
      builtMaterials.push(b);
      materialMap.set(gltfIndex, m);
    }
    const b = builtMaterials[m.index], g = b.material.glass;
    if (!g || g.thicknessFactor === 0) return m;
    const scale: Vec3 = world ? [
      Math.hypot(world[0], world[1], world[2]), Math.hypot(world[4], world[5], world[6]), Math.hypot(world[8], world[9], world[10]),
    ] : [1, 1, 1];
    // Axis lengths of rotation-only transforms can differ from one by rounding.
    for (let k = 0; k < scale.length; k++) if (Math.abs(scale[k] - 1) < 1e-6) scale[k] = 1;
    const key = scale.join(',');
    let variants = volumes.get(gltfIndex);
    if (!variants) volumes.set(gltfIndex, variants = new Map());
    const found = variants.get(key);
    if (found) return found;
    const glass = { ...g };
    delete glass.thicknessScale;
    if (scale.some(x => x !== 1)) glass.thicknessScale = scale;
    if (variants.size === 0) {
      b.material.glass = glass;
    } else {
      m = { index: materials.length, normalMapped: b.normalMapped };
      const material = { ...b.material, glass };
      materials.push(material);
      builtMaterials.push({ ...b, material });
    }
    variants.set(key, m);
    return m;
  };
}

/**
 * The scene's plain placements, from the counts its JSON states, before any is extracted: each placement of a
 * triangle primitive is charged at least a part record and 96 bytes a vertex later on (its POSITION read, its
 * normals' work array, and the record the mesh builder keeps twice), so a scene its budget cannot pay is refused
 * now. Instanced nodes are weighed at their first instance.
 */
function chargePlacements(model: RiggedModel, shared: ReadonlyMap<number, unknown>): void {
  const { input, glb, json, nodes, nodeDefs, meshDefs } = model;
  let placedBytes = 0, placedSteps = 0, placedVertices = 0;
  const weighed = new Set<number>();
  for (const i of nodes.order) {
    const n = nodeDefs[i];
    if (n.mesh === undefined || n.extensions?.[INSTANCING_EXTENSION] !== undefined) continue;
    // A mesh kept once is extracted once, whatever places it.
    if (shared.has(i)) {
      if (weighed.has(n.mesh)) continue;
      weighed.add(n.mesh);
    }
    for (const p of Array.isArray(meshDefs[n.mesh]?.primitives) ? meshDefs[n.mesh].primitives : []) {
      const count = json.accessors?.[p?.attributes?.POSITION]?.count;
      if (!TRIANGLE_MODES.includes(p?.mode ?? 4) || !Number.isSafeInteger(count) || count < 1) continue;
      placedBytes += PART_RECORD_BYTES + count * 96;
      placedSteps += 1 + count;
      placedVertices += count;
    }
    // Nodes that share a mesh bake it once each, as instances do (instancing.ts), under the same limit.
    if (placedVertices > MAX_EXPANDED_VERTICES) {
      throw new GlbError(`${input.file}: its nodes place meshes of over ${MAX_EXPANDED_VERTICES} vertices in all (reached at node '${n.name ?? i}'); the packer bakes every placement into the mesh`);
    }
  }
  refuseBeyond(glb, placedBytes, placedSteps, `placing the scene's meshes`);
}

/** Every node of the model placed: its parts extracted and grouped, its materials built in order of first use. */
export function placeNodes(build: PackBuild, model: RiggedModel): PlacedModel {
  const { warn, images, materials, builtMaterials } = build;
  const { input, glb, nodes, nodeDefs, meshDefs, built, underJoint, skinToLocal, attributes, rigid, morphTargets } = model;

  // Materials, in order of first use.
  const imageIndex = new Map<number, number>();
  /** The model's points and lines, in node order (TocModel.lines). */
  const modelLines: SourceLines[] = [];
  const materialMap = new Map<number, MaterialUse>();
  // Only volumes need separate parameter blocks when placements baked into geometry differ in scale.
  const volumes = new Map<number, Map<string, MaterialUse>>();
  const firstMaterial = materials.length;
  const imagesBefore = images.images.length;
  // KHR_animation_pointer tracks on texture transforms: the slots they move are known before the materials are built.
  const pointers = readPointerChannels(glb, warn);
  const animatedSlots = animatedSlotsOf(pointers);
  const materialOf = materialLookup(build, model, imageIndex, materialMap, volumes, animatedSlots);
  const variants = readMaterialVariants(glb);
  const materialVariants: TocMaterialVariants | undefined = variants && { names: variants.names, bindings: [], prepared: true };

  // Primitive instances grouped by layout: key −1 static, else asset-local skeleton.
  const groups = new Map<number, PartInput[]>();
  const nodeGroups: PlacedModel['nodeGroups'] = new Map();
  // Where geometry without a skin goes: the static group, or the one mesh of a rigidly animated model.
  const unskinnedKey = rigid ? 0 : -1;
  // EXT_mesh_gpu_instancing: nodes and instances expanded (never skinned, so all in that group), for the report.
  let instancedNodes = 0;
  let instanceCount = 0;
  let expandedVertices = 0;
  const customInstanceAttributes = new Set<string>();
  // With statics every mesh node is a static; without, sharedGeometry may keep some meshes once.
  const statics = input.statics === undefined ? undefined : planStatics(model);
  const sharedPlan = statics === undefined ? planShared(model, warn)
    : new Map([...statics].flatMap(([i, s]) => (s.baked || s.placements.length === 0 ? [] : [[i, s.placements] as const])));
  const sharedGroups: PlacedModel['sharedGroups'] = new Map();
  chargePlacements(model, sharedPlan);
  for (const i of nodes.order) {
    const n = nodeDefs[i];
    if (n.mesh === undefined) {
      if (n.extensions?.[INSTANCING_EXTENSION] !== undefined) {
        warn(`${input.file}: node '${n.name ?? i}' has ${INSTANCING_EXTENSION} but no mesh; ignored (the extension defines nothing for such a node)`);
      }
      continue;
    }
    const mesh = meshDefs[n.mesh];
    if (!Array.isArray(mesh?.primitives)) throw new GlbError(`${input.file}: meshes[${n.mesh}] has no primitives array`);
    const skinned = n.skin !== undefined;
    const key = skinned ? (skinToLocal.get(n.skin) as number) : unskinnedKey;
    if (!skinned && underJoint[i] === 1) {
      warn(`${input.file}: static mesh node '${n.name ?? i}' is parented to a joint; baked at its rest position (it will not follow animation)`);
    }
    const baseName = typeof n.name === 'string' && n.name ? n.name : typeof mesh.name === 'string' && mesh.name ? mesh.name : `node${i}`;
    // A static nothing of shows is not packed; one that cannot be shared is baked for its node.
    const own = statics?.get(i);
    if (own !== undefined && own.placements.length === 0) continue;
    // An instanced node is its mesh placed once per instance and not once more at the node itself
    // (instancing.ts); an ordinary node is the same loop with its one placement.
    // A mesh kept once (shared.ts): the node adds its placements, and the first such node extracts the parts, in the
    // mesh's own space.
    const copies = sharedPlan.get(i);
    let shared = copies === undefined ? undefined : sharedGroups.get(n.mesh);
    if (copies !== undefined) {
      const first = shared === undefined;
      if (shared === undefined) sharedGroups.set(n.mesh, shared = { parts: [], baseName: typeof mesh.name === 'string' && mesh.name ? mesh.name : baseName, placements: [] });
      for (const copy of copies) shared.placements.push(copy);
      if (!first) continue;
    }
    const instances = shared ? null : readNodeInstances(glb, i, nodes.world[i] as Mat4);
    const placements = instances ? instances.count : 1;
    if (instances) {
      if (rigid && (rigid.animated[i] || rigid.selected[i])) {
        const how = rigid.animated[i] ? 'animated' : 'selected';
        throw new GlbError(
          `${input.file}: node '${n.name ?? i}' is ${how} and uses ${INSTANCING_EXTENSION}; ${how === 'animated' ? 'an animated' : 'a selected'} node that is itself instanced is not supported ` +
            `(instanced nodes below ${how === 'animated' ? 'an animated' : 'a selected'} node are)`,
        );
      }
      instancedNodes++;
      instanceCount += placements;
      for (const name of instances.custom) customInstanceAttributes.add(name);
    }
    // In a rigidly animated model every placement is baked at the rest pose like static geometry and
    // then follows one joint: that of the node's nearest animated ancestor (or the node itself), else the root.
    const joint = rigid ? rigid.follows[i] : -1;
    for (let k = 0; k < placements; k++) {
      const world = instances ? instances.world(k) : skinned || shared ? null : nodes.world[i];
      let extracted = 0, lined = 0;
      // Each placement of each primitive is a part of its own (records and names), extracted anew.
      const used = { bytes: glb.budget.bytes, steps: glb.budget.steps }, placed: PartInput[] = [];
      chargeBytes(glb, mesh.primitives.length * PART_RECORD_BYTES, `placement ${k} of nodes[${i}] ('${baseName}')`);
      chargeSteps(glb, mesh.primitives.length, `placement ${k} of nodes[${i}] ('${baseName}')`);
      for (let p = 0; p < mesh.primitives.length; p++) {
        // Warnings name the node, not the instance: one line for a problem every instance shares.
        const primName = mesh.primitives.length > 1 ? `${baseName}#${p}` : baseName;
        const mappings = variants?.byPrimitive.get(mesh.primitives[p]);
        // Points and lines (modes 0 to 3) are sets of their own (lines.ts), baked at the node's rest placement.
        if (LINE_MODES.includes(mesh.primitives[p]?.mode)) {
          const lineName = instances ? (mesh.primitives.length > 1 ? `${baseName}[${k}]#${p}` : `${baseName}[${k}]`) : primName;
          const set = extractLines(glb, n.mesh, p, lineName, world ?? (nodes.world[i] as Mat4), warn);
          if (set !== null && instances && k === 0) {
            // Instanced points and lines are baked once per instance, and held to the same limit as triangles.
            expandedVertices += (set.positions.length / 3) * placements;
            if (expandedVertices > MAX_EXPANDED_VERTICES) {
              throw new GlbError(
                `${input.file}: ${INSTANCING_EXTENSION} expands to over ${MAX_EXPANDED_VERTICES} vertices ` +
                  `(reached at node '${n.name ?? i}' with ${placements} instances); the packer bakes every instance into the mesh`,
              );
            }
          }
          if (set !== null) {
            if (skinned || joint >= 0) warn(`${input.file}: points or lines '${lineName}' are drawn at rest; they do not follow ${skinned ? 'the skin' : 'the animated nodes'}`);
            if (mappings && materialVariants) {
              (materialVariants.lines ??= []).push({
                line: modelLines.length, material: materialOf(mesh.primitives[p].material ?? -1, world).index,
                mappings: bindVariants(glb, mappings, world, materialOf),
              });
            }
            modelLines.push(set);
            lined++;
          }
          continue;
        }
        const prim = extractPrimitive(glb, n.mesh, p, primName, {
          world,
          jointRemap: skinned ? built[key].slotToJoint : null,
          warn,
          ...(attributes.length > 0 ? { attributes } : {}),
        });
        if (!prim) continue;
        extracted++;
        if (instances) {
          // Each instance is its own part, named like the node it stands for, so a game can hide one
          // and the split into uint16 meshes can fall between two instances.
          prim.name = mesh.primitives.length > 1 ? `${baseName}[${k}]#${p}` : `${baseName}[${k}]`;
          if (k === 0) {
            expandedVertices += prim.streams.count * placements;
            if (expandedVertices > MAX_EXPANDED_VERTICES) {
              throw new GlbError(
                `${input.file}: ${INSTANCING_EXTENSION} expands to over ${MAX_EXPANDED_VERTICES} vertices ` +
                  `(reached at node '${n.name ?? i}' with ${placements} instances); the packer bakes every instance into the mesh`,
              );
            }
          }
        }
        if (joint >= 0) {
          chargeBytes(glb, prim.streams.count * 8, `binding part '${primName}' to its joint`);
          bindToJoint(prim.streams, joint);
        }
        const m = materialOf(prim.material, world);
        // The share of the material's texture placement that only the UVs can carry (uv.ts).
        const bake = materials[m.index].uvBake;
        if (materials[m.index].secondaryUv) {
          const set = bake?.texCoord === 1 ? 0 : 1;
          const alternate = set === 1 ? prim.streams.uv1 : prim.streams.uv0;
          if (!alternate) warn(`${input.file}: part '${primName}' has no TEXCOORD_${set} for the material's second UV set; it samples a single texel`);
          if (!alternate) chargeBytes(glb, prim.streams.count * 8, `part '${primName}' second UV set`);
          prim.streams.secondaryUv = alternate ?? new Float32Array(prim.streams.count * 2);
        }
        if (bake && !bakeUv(prim.streams, bake)) {
          warn(
            `${input.file}: part '${primName}' has no TEXCOORD_${bake.texCoord}, which the textures of material ` +
              `'${materials[m.index].name}' are placed with; they show a single texel on it`,
          );
        }
        // three.js and Babylon.js light a normal map with the file's tangents as given, whatever its
        // transform; the shader's turn for a normal map placed on its own applies to them as well.
        if (k === 0 && prim.streams.tangent && normalFrameTurns(builtMaterials[m.index].uv)) {
          warn(
            `${input.file}: part '${primName}' has tangents from the file, and material '${materials[m.index].name}' ` +
              `places its normal map turned against its other textures: the shader turns those tangents with it, ` +
              `which three.js and Babylon.js do not`,
          );
        }
        const part: PartInput = { prim, material: m.index, normalMapped: m.normalMapped, instanced: instances !== null, moving: joint > 0 };
        if (instances) part.source = { node: i, instance: k };
        if (mappings) {
          part.variantMappings = bindVariants(glb, mappings, world, materialOf);
          // A variant's normal map needs the mirrored seams split, as one of the default material would.
          part.normalMapped ||= part.variantMappings.some((v) => builtMaterials[v.material].normalMapped);
        }
        placed.push(part);
        if (shared) {
          shared.parts.push(part);
        } else if (model.authored || morphTargets.has(i) || own !== undefined) {
          const g = nodeGroups.get(i) ?? { key, parts: [] as PartInput[], baseName, instances: instances?.count ?? 0, placements: own?.placements };
          g.parts.push(part);
          nodeGroups.set(i, g);
        } else {
          const list = groups.get(key) ?? [];
          list.push(part);
          groups.set(key, list);
        }
      }
      // Whether a primitive can be used does not depend on where it is placed: a mesh that gives
      // nothing for one instance gives nothing for the rest, however many the file claims.
      if (extracted === 0 && lined === 0) break;
      if (k === 0 && placements > 1) {
        // Every other instance costs what the first did, and its parts what the mesh builder charges for them: an
        // instance count with no bytes behind it is refused here, not after the instances are extracted.
        const mesh0 = meshCost(placed);
        refuseBeyond(glb, (glb.budget.bytes - used.bytes + mesh0.bytes) * (placements - 1), (glb.budget.steps - used.steps + mesh0.steps) * (placements - 1),
          `expanding ${placements} instances of nodes[${i}] ('${baseName}') (${INSTANCING_EXTENSION})`);
      }
    }
  }
  if (customInstanceAttributes.size > 0) {
    warn(
      `${input.file}: ${INSTANCING_EXTENSION} per-instance attributes ${[...customInstanceAttributes].join(', ')} are ignored ` +
        `(only TRANSLATION, ROTATION and SCALE are baked)`,
    );
  }
  return Object.assign(model, {
    imageIndex, modelLines, materialMap, volumes, firstMaterial, imagesBefore, pointers, groups, nodeGroups, unskinnedKey,
    sharedGroups,
    instancedNodes, instanceCount, materialVariants,
  });
}
