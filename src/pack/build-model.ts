// One input of a build: its GLB parsed, its volumes added, then the phases that make its model in a row (rigs,
// placements, meshes, images, clips). What they share is one ModelBuild, which each phase fills for the next; it
// holds the parsed file and goes with it when packInput returns, so the pack-wide state keeps none of it.

import { GlbError, parseGlb, readNodes } from './glb.ts';
import type { Glb, NodeInfo } from './glb.ts';
import { budgetLimits, chargeVolume } from './budget.ts';
import { sceneOptions } from './build-arguments.ts';
import { readAuthored } from './authored.ts';
import { prepareVolumeSection } from './volume-sidecar.ts';
import { rigModel } from './build-rigs.ts';
import { placeNodes } from './build-placements.ts';
import { buildMeshes } from './build-meshes.ts';
import { addModelImages } from './build-model-images.ts';
import { addClips } from './build-clips.ts';
import type { PackBuild } from './build-state.ts';
import type { PackInput } from './build.ts';
import type { TocAuthoredScene } from '../asset/pack-format.ts';

/** An input being packed, as its first phase reads it; each phase adds what it hands the next (RiggedModel, …). */
export interface ModelBuild {
  /** Filled before placement. Mesh building adds the output mesh indices to each source node. */
  readonly authored?: TocAuthoredScene;
  readonly input: PackInput;
  readonly glb: Glb;
  readonly json: any;
  readonly name: string;
  readonly modelIndex: number;
  readonly nodes: NodeInfo;
  readonly nodeDefs: any[];
  readonly meshDefs: any[];
}

function modelNameOf(json: any, file: string): string {
  const candidates = [json.asset?.extras?.name, json.extras?.name, json.scenes?.[json.scene ?? 0]?.extras?.name];
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return c.trim();
  const base = file.replace(/\\/g, '/').split('/').pop() as string;
  return base.replace(/\.glb$/i, '');
}

/** Packs one input into `build`: its model, meshes, materials, images, skeletons and clips. */
export function packInput(build: PackBuild, input: PackInput): void {
  const model = readModel(build, input);
  const rigged = rigModel(build, model);
  const placed = placeNodes(build, rigged);
  const meshed = buildMeshes(build, placed);
  addClips(build, addModelImages(build, meshed));
  if (model.authored) build.models[model.modelIndex].authored = model.authored;
}

/** The input's GLB parsed and its model started: its name, its index, its file's budget and its volumes. */
function readModel(build: PackBuild, input: PackInput): ModelBuild {
  const { options, codecs, warn, addSection, models, densityVolumes, modelFiles } = build;
  // The input's own bytes: its GLB and the sidecar files it brings.
  const inputBytes = input.bytes.length + (input.volumes ?? []).reduce((n, v) => n + v.bytes.length, 0)
    + (input.textureVariants ?? []).reduce((n, v) => n + v.bytes.length, 0);
  const selection = sceneOptions(input, input.file);
  if (selection.sharedGeometry === true && input.impostor !== undefined) {
    throw new GlbError(`${input.file}: sharedGeometry and impostor do not go together: an impostor is baked from vertices in model space`);
  }
  if (input.statics !== undefined && input.impostor !== undefined) {
    throw new GlbError(`${input.file}: statics and impostor do not go together: an impostor is baked from vertices in model space`);
  }
  const glb = parseGlb(input.bytes, input.file, { budget: budgetLimits(inputBytes, options.budget), authored: selection.authored });
  for (const w of glb.warnings) warn(w);
  const json = glb.json;
  // The parsed JSON belongs only to this input. Every phase, including model naming, sees the same scene.
  if (selection.scene !== undefined) json.scene = selection.scene;
  const name = modelNameOf(json, input.file);
  if (models.some((m) => m.name === name)) throw new GlbError(`${input.file}: model name '${name}' is already used by another input`);
  const modelIndex = models.length;
  build.currentModel = modelIndex;
  modelFiles[modelIndex] = { file: glb.file, json: {}, buffers: [], warnings: [], budget: glb.budget };
  for (const volume of input.volumes ?? []) {
    const { name: id, width, height, depth } = volume;
    if (id.length === 0 || densityVolumes.some(v => v.name === id)) throw new GlbError(`${input.file}: volume name '${id}' must be nonempty and unique`);
    chargeVolume(glb, volume, `volume '${id}' (${volume.file})`);
    const payload = prepareVolumeSection(volume, codecs);
    const section = addSection(payload.section);
    densityVolumes.push({ name: id, model: modelIndex, section, width, height, depth, ...(payload.predictor === undefined ? {} : { predictor: payload.predictor }) });
  }
  const nodes = readNodes(glb);
  const authored = readAuthored(glb, nodes, selection, warn);
  const nodeDefs: any[] = json.nodes ?? [];
  const meshDefs: any[] = json.meshes ?? [];
  return { input, glb, json, name, modelIndex, nodes, nodeDefs, meshDefs, authored };
}
