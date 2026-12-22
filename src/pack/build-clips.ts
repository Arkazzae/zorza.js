// The clips of one model and its TOC record: its clips built (skin.ts) and added, the bounds of its skinned meshes
// widened over the clips' poses (pose-bounds.ts), its points and lines with their sections, and the model's record
// and stats, which end its input.

import type { TocLines, TocPropertyTarget, Vec3 } from '../asset/pack-format.ts';
import type { PropertyChannel } from './pointer.ts';
import { GlbError } from './glb.ts';
import { chargePoses } from './budget.ts';
import { cullRadiusOf, poseBounds } from './pose-bounds.ts';
import { selectedNodeName } from './select.ts';
import { buildClips, type MaterialChannels } from './skin.ts';
import type { PackBuild } from './build-state.ts';
import type { ImagedModel } from './build-model-images.ts';

const SKIPPED = ['metallic', 'roughness', 'normalScale', 'occlusionStrength', 'emissive', 'emissiveStrength'];

/**
 * The property channel `c` added to the animation's channels with what its pointer names in this model and the file's
 * value there, or a warning that says why the model cannot animate it. A material with a volume has one pack material
 * per scale of its placements, and each gets the channel.
 */
function addProperty(build: PackBuild, model: ImagedModel, c: PropertyChannel, where: string, out: MaterialChannels): void {
  const { warn, materials } = build;
  const { input, materialMap, volumes, firstMaterial, authored } = model;
  const { property, index } = c;
  const object = property.object === 'material' ? 'materials' : property.object === 'light' ? 'extensions/KHR_lights_punctual/lights' : `${property.object}s`;
  // Each warning is written out whole: the production packer replaces a message that is a literal with its code.
  const pointer = `/${object}/${index}/${property.path}`;
  const add = (target: TocPropertyTarget): void => {
    let at = out.properties.findIndex((t) => t.property === target.property && t.index === target.index);
    if (at < 0) at = out.properties.push(target) - 1;
    out.channels.push({ target: at, path: c.path, interpolation: c.interpolation, input: c.input, output: c.output });
  };
  const name = property.name;
  if (property.object === 'material') {
    const built = materialMap.get(index);
    if (built === undefined) return warn(`${input.file}: ${where} animates ${pointer}, a material no part of the model is drawn with; left out`);
    for (const variant of volumes.get(index)?.values() ?? [built]) {
      const m = materials[variant.index];
      if (m.unlit && SKIPPED.includes(name)) return warn(`${input.file}: ${where} animates ${pointer}, which an unlit material does not draw; left out`);
      if (name === 'normalScale' && !m.normalTexture) return warn(`${input.file}: ${where} animates ${pointer}, but the material has no normal map; left out`);
      if (name === 'occlusionStrength' && !(m.ormPacked && m.occlusion)) return warn(`${input.file}: ${where} animates ${pointer}, but the pack keeps no occlusion map of the material; left out`);
      const rest = name === 'baseColor' ? m.baseColorFactor : name === 'metallic' ? [m.metallicFactor]
        : name === 'roughness' ? [m.roughnessFactor] : name === 'normalScale' ? [m.normalScale]
          : name === 'occlusionStrength' ? [m.occlusionStrength] : name === 'emissive' ? m.emissiveFactor : [m.emissiveStrength];
      const other = name === 'emissive' ? [m.emissiveStrength] : name === 'emissiveStrength' ? [...m.emissiveFactor]
        : name === 'baseColor' && m.alphaMode === 'opaque' ? [0] : undefined;
      add({ property: name, index: variant.index - firstMaterial, rest: [...rest], ...(other ? { other } : {}) });
    }
    return;
  }
  if (!authored) return warn(`${input.file}: ${where} animates ${pointer}, which only a pack made with authored: true keeps; left out`);
  const missing = (): void => warn(`${input.file}: ${where} animates ${pointer}, which is not in the packed scene; left out`);
  let rest: number[];
  if (property.object === 'node') {
    const node = authored.nodes.find((n) => n.source === index);
    if (!node) return missing();
    rest = [node.visible ? 1 : 0];
  } else if (property.object === 'camera') {
    const camera = authored.cameras.find((n) => n.source === index);
    if (!camera) return missing();
    rest = [camera.type === 'perspective' ? camera.perspective.yfov : camera.orthographic.ymag];
  } else {
    const light = authored.lights.find((n) => n.source === index);
    if (!light) return missing();
    // A light without a range takes addAuthoredModel's default, 100.
    rest = name === 'lightColor' ? [...light.color] : [name === 'intensity' ? light.intensity : name === 'range' ? light.range ?? 100
      : name === 'innerAngle' ? light.spot!.innerConeAngle : light.spot!.outerConeAngle];
  }
  add({ property: name, index, rest });
}

/** The model's clips, pose bounds, points and lines, and its TOC record and stats, added to the build. */
export function addClips(build: PackBuild, model: ImagedModel): void {
  const { options, warn, addSection, materials, meshes, clips, models, assets } = build;
  const {
    input, glb, name, modelIndex, built, selected, rigid, rigs, pointers, materialMap, volumes, firstMaterial, modelLines,
    skeletonBase, stats, meshIndices, skinnedChunks, boundsMin, boundsMax, impostor,
  } = model;

  // Clips. Material channels name the model's materials by their place in its list (TocModel.materials).
  const materialIndices = Array.from({ length: materials.length - firstMaterial }, (_, i) => firstMaterial + i);
  const materialChannels = pointers.map((list, a): MaterialChannels | null => {
    if (list.length === 0) return null;
    const out: MaterialChannels = { targets: [], properties: [], channels: [] };
    // Target of each material and slot, found in a map: an animation can move every material of the file.
    const targetOf = new Map<string, number>();
    for (const c of list) {
      if ('property' in c) {
        addProperty(build, model, c, `animations[${a}]`, out);
        continue;
      }
      const built = materialMap.get(c.material);
      if (built === undefined) {
        warn(`${input.file}: animations[${a}] moves a texture transform of material ${c.material}, which no part of the model is drawn with; left out`);
        continue;
      }
      const glass = materials[built.index].glass;
      if ((c.slot === 'transmission' && !glass?.transmissionTexture) || (c.slot === 'thickness' && !glass?.thicknessTexture)) {
        warn(`${input.file}: animations[${a}] moves ${c.slot} of material ${c.material}, which has no active glass texture; left out`);
        continue;
      }
      for (const variant of volumes.get(c.material)?.values() ?? [built]) {
        const local = variant.index - firstMaterial;
        let target = targetOf.get(`${local} ${c.slot}`) ?? -1;
        if (target < 0) targetOf.set(`${local} ${c.slot}`, (target = out.targets.push({ material: local, slot: c.slot }) - 1));
        out.channels.push({ target, path: c.path, interpolation: c.interpolation, input: c.input, output: c.output });
      }
    }
    return out;
  });
  // With node animation off, a skeleton made only for selected nodes takes no node channels: what clips move stays
  // at rest, selected nodes included (the game poses those), as without a selection.
  const clipRigs = rigid && options.nodeAnimation === false ? rigs.map((r) => (r === rigid ? { ...r, nodeToJoint: new Map<number, number>() } : r)) : rigs;
  const builtClips = buildClips(glb, clipRigs, warn, { materials: materialChannels });
  const clipIndices: number[] = [];
  for (const c of builtClips) {
    const section = addSection({ name: `clip/${name}/${c.name}`, kind: 'clip', bytes: c.data, compressible: true });
    clipIndices.push(clips.length);
    clips.push({
      name: c.name,
      model: modelIndex,
      skeleton: c.skeleton < 0 ? -1 : skeletonBase + c.skeleton,
      duration: c.duration,
      encoding: c.encoding,
      section,
      channelCount: c.channelCount,
      trackCount: c.trackCount,
      ...(c.targets ? { targets: c.targets } : {}),
      ...(c.properties ? { properties: c.properties } : {}),
    });
    stats.clips.push({ name: c.name, channels: c.channelCount, tracks: c.trackCount, keys: c.keyCount, duration: c.duration });
  }
  stats.joints = rigs.reduce((n, b) => n + b.jointCount, 0);

  // Bounds that hold while the clips play: a skinned mesh is culled with one sphere fixed at load,
  // and its bind pose says nothing about a raised arm (pose-bounds.ts). Only meshes whose skeleton
  // has clips are touched; the model's bounds stay those of the rest pose, which place it.
  for (let k = 0; k < rigs.length; k++) {
    const rigClips = builtClips.filter((c) => c.skeleton === k);
    const rigChunks = skinnedChunks.filter((c) => c.rig === k);
    if (rigClips.length === 0 || rigChunks.length === 0) continue;
    chargePoses(glb, rigClips, rigs[k].jointCount, rigChunks.length, `sampling the clips of skeleton '${rigs[k].name}'`);
    const posed = poseBounds(rigs[k], rigClips, rigChunks.map((c) => c.chunk));
    rigChunks.forEach((c, i) => {
      const toc = meshes[c.mesh];
      // What the reader culls with: the dequantisation box, grown by the mesh's bounds where they leave it.
      const boxMax = toc.positionOffset.map((v, a) => v + toc.positionScale[a]);
      const rest = cullRadiusOf(toc.positionOffset, boxMax);
      toc.boundsMin = toc.boundsMin.map((v, a) => Math.min(v, posed.bounds[i].min[a])) as Vec3;
      toc.boundsMax = toc.boundsMax.map((v, a) => Math.max(v, posed.bounds[i].max[a])) as Vec3;
      const now = cullRadiusOf(toc.boundsMin.map((v, a) => Math.min(v, toc.positionOffset[a])), toc.boundsMax.map((v, a) => Math.max(v, boxMax[a])));
      const entry = stats.meshes[c.stats];
      entry.poseBounds ??= { poses: posed.poses, clips: rigClips.length, margin: posed.margin, cullRadius: [] };
      entry.poseBounds.cullRadius.push({ rest, posed: now });
    });
  }

  // Points and lines: a section of positions, of colours if any, of indices if any, per set.
  const lines: TocLines[] = modelLines.map((l) => {
    const vertexCount = l.positions.length / 3, min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < vertexCount; v++) {
      for (let c = 0; c < 3; c++) {
        min[c] = Math.min(min[c], l.positions[v * 3 + c]);
        max[c] = Math.max(max[c], l.positions[v * 3 + c]);
      }
    }
    const bytes = (a: Float32Array | Uint32Array): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    return {
      name: l.name, kind: l.kind, vertexCount,
      positions: addSection({ name: `lines/${name}/${l.name}/positions`, kind: 'vertices', bytes: bytes(l.positions), compressible: true }),
      colors: l.colors === null ? -1 : addSection({ name: `lines/${name}/${l.name}/colors`, kind: 'vertices', bytes: bytes(l.colors), compressible: true }),
      indices: l.indices === null ? -1 : addSection({ name: `lines/${name}/${l.name}/indices`, kind: 'indices', bytes: bytes(l.indices), compressible: true }),
      indexCount: l.indices === null ? 0 : l.indices.length,
      boundsMin: min, boundsMax: max,
    };
  });
  if (meshIndices.length === 0 && lines.length === 0) warn(`${input.file}: no drawable geometry`);
  // The model's box at rest takes in its points and lines too (only when it has some, so other packs keep their bytes).
  let modelMin: Vec3 = meshIndices.length ? boundsMin : [0, 0, 0], modelMax: Vec3 = meshIndices.length ? boundsMax : [0, 0, 0];
  if (lines.length > 0) {
    const seed = meshIndices.length > 0;
    modelMin = [0, 1, 2].map((c) => Math.min(seed ? modelMin[c] : Infinity, ...lines.map((l) => l.boundsMin[c]))) as Vec3;
    modelMax = [0, 1, 2].map((c) => Math.max(seed ? modelMax[c] : -Infinity, ...lines.map((l) => l.boundsMax[c]))) as Vec3;
  }
  // A position or node transform past float32's range leaves the box infinite, which no TOC holds.
  if (![...modelMin, ...modelMax].every(Number.isFinite)) {
    throw new GlbError(`${input.file}: the model's bounds are not finite numbers; a node transform or a position is past the range of float32`);
  }
  models.push({
    name,
    source: input.file,
    meshes: meshIndices,
    materials: materialIndices,
    ...(model.materialVariants && { materialVariants: model.materialVariants }),
    skeleton: rigs.length > 0 ? skeletonBase : -1,
    clips: clipIndices,
    boundsMin: modelMin,
    boundsMax: modelMax,
    ...(lines.length > 0 ? { lines } : {}),
    // Only with a selection, so other packs keep their bytes.
    ...(selected.length > 0 ? {
      nodes: selected.map((node) => ({
        name: selectedNodeName(glb, node),
        source: node,
        joint: (rigid ? rigid.nodeToJoint.get(node) : built[0].nodeToJoint.get(node)) as number,
      })),
    } : {}),
    // Only when asked for, so other packs keep their bytes.
    ...(impostor ? { impostor } : {}),
  });
  if (built.length > 1) warn(`${input.file}: has ${built.length} skins; the model lists only the first as its skeleton`);
  assets.push(stats);
}
