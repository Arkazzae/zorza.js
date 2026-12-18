// The pack-wide state of one build (PackBuild): what every input adds to (sections, materials, images, meshes,
// skeletons, clips, the model records and stats) and what the last part reads to order the sections and write the
// pack. startPackBuild makes it with its two callbacks: warn, which keeps each warning once, and addSection, which
// gives a section its provisional index and the model it loads with.

import type { TocClip, TocMaterial, TocMesh, TocModel, TocSkeleton, TocVolume } from '../asset/pack-format.ts';
import type { ResolvedCodecs } from './codecs.ts';
import { GlbError } from './glb.ts';
import type { Glb } from './glb.ts';
import { ImageTable } from './materials.ts';
import type { BuiltMaterial } from './materials.ts';
import type { Ktx2Texture } from './ktx2.ts';
import type { SectionInput } from './writer.ts';
import type { AssetStats, BuildOptions } from './build.ts';

/** Distinct warnings a pack lists; a file can give one per primitive, and thousands help no one. */
export const MAX_WARNINGS = 1000;

export interface PendingSection {
  input: SectionInput;
  model: number;
  group: 'geometry' | 'image' | 'clip' | 'volume';
  seq: number;
}

/** One build's state, from its first input to the written pack. */
export interface PackBuild {
  /** The options, each read once and checked. */
  readonly options: BuildOptions;
  readonly codecs: ResolvedCodecs;
  readonly warnings: string[];
  /** Warnings past MAX_WARNINGS, counted on each occurrence. */
  unlisted: number;
  readonly warn: (m: string) => void;
  readonly images: ImageTable;
  readonly pending: PendingSection[];
  /** The model a section added now loads with. */
  currentModel: number;
  readonly addSection: (s: SectionInput) => number;
  readonly imageSection: number[];
  /** The model each image was first used by: where its variants load. */
  readonly imageModel: number[];
  /** Per image, the variants given pre-encoded, with the input and file each came from. */
  readonly givenVariants: (Ktx2Texture & { where: string; file: string })[][];
  readonly models: TocModel[];
  readonly meshes: TocMesh[];
  readonly materials: TocMaterial[];
  /** Per pack material, what its build decided (texture placement). */
  readonly builtMaterials: BuiltMaterial[];
  /** Per pack image that is an impostor atlas, its grid (its variants' mip chains keep tiles apart). */
  readonly impostorGrid: Map<number, number>;
  readonly skeletons: TocSkeleton[];
  readonly clips: TocClip[];
  readonly densityVolumes: TocVolume[];
  readonly assets: AssetStats[];
  /**
   * Per model, its file as work after every input is read (texture variants) charges it: the budget alone, without the
   * JSON, buffers and decoded views the rest of the build no longer needs.
   */
  readonly modelFiles: Glb[];
}

/** The state of a build before its first input. */
export function startPackBuild(options: BuildOptions, codecs: ResolvedCodecs): PackBuild {
  const warnings: string[] = [];
  // Remember only displayed warnings. An omitted message counts on each occurrence.
  const warned = new Set<string>();
  // Sections get provisional indices here and are reordered before writing.
  const pending: PendingSection[] = [];
  const build: PackBuild = {
    options,
    codecs,
    warnings,
    unlisted: 0,
    warn: (m: string): void => {
      if (warned.has(m)) return;
      if (warned.size === MAX_WARNINGS) {
        build.unlisted++;
        return;
      }
      warned.add(m);
      warnings.push(m);
    },
    images: new ImageTable(codecs),
    pending,
    currentModel: 0,
    addSection: (s: SectionInput): number => {
      const group = s.kind === 'image' || s.kind === 'clip' || s.kind === 'volume' ? s.kind : 'geometry';
      return pending.push({ input: s, model: build.currentModel, group, seq: pending.length }) - 1;
    },
    imageSection: [],
    imageModel: [],
    givenVariants: [],
    models: [],
    meshes: [],
    materials: [],
    builtMaterials: [],
    impostorGrid: new Map<number, number>(),
    skeletons: [],
    clips: [],
    densityVolumes: [],
    assets: [],
    modelFiles: [],
  };
  return build;
}

/** A refusal while making the variants of image `name`, which names the file whose image it is. */
export function inImage(file: string, name: string, e: unknown): GlbError {
  return e instanceof GlbError ? e : new GlbError(`${file}: image '${name}': ${e instanceof Error ? e.message : String(e)}`);
}
