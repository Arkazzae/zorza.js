// The images of one model and what goes with them: its skeletons' sections, its impostor baked from the parts as
// packed (impostor.ts), the sections of the images it is the first to use, and the variants its input gives
// pre-encoded for them. Hands on the impostor, which the model's TOC record carries.

import type { TocImpostor, TocMaterial } from '../asset/pack-format.ts';
import type { ResolvedCodecs } from './codecs.ts';
import { GlbError, chargeBytes } from './glb.ts';
import type { Glb } from './glb.ts';
import { chargeDecode, chargeImpostor } from './budget.ts';
import type { PartInput } from './geometry.ts';
import type { ImageTable } from './materials.ts';
import { readKtx2, type Ktx2Texture } from './ktx2.ts';
import { bakeImpostor, type ImpostorPart } from './impostor.ts';
import { decodePngPixels } from './png-pixels.ts';
import { encodeRgbaPng } from './png-write.ts';
import type { PackBuild } from './build-state.ts';
import type { MeshedModel } from './build-meshes.ts';

/** A model with its images: what addModelImages hands its clips and TOC record. */
export interface ImagedModel extends MeshedModel {
  readonly impostor: TocImpostor | undefined;
}

/** The model's skeleton sections, its impostor, the images it first used and their given variants, in that order. */
export function addModelImages(build: PackBuild, model: MeshedModel): ImagedModel {
  const { codecs, warn, addSection, images, materials, builtMaterials, skeletons, impostorGrid, imageSection, imageModel, givenVariants } = build;
  const { input, glb, name, modelIndex, rigs, rigid, plan, imageIndex, imagesBefore } = model;

  // Skeletons.
  for (const b of rigs) {
    const section = addSection({
      name: `skeleton/${name}/${b.name}`,
      kind: 'skeleton',
      bytes: new Uint8Array(b.data.buffer, b.data.byteOffset, b.data.byteLength),
      compressible: true,
    });
    skeletons.push({
      name: b.name, model: modelIndex, jointCount: b.jointCount, names: b.names, parents: b.parents, section,
      // Only when its clips animate morph weights, so other packs keep their bytes.
      ...(b.morphWeights && b.morphWeights.length > 0 ? { morphWeights: b.morphWeights } : {}),
    });
  }

  // The impostor, from the parts as packed (model space, UVs as the reader places them), before this input's images
  // get their sections: its two atlases are images of the model like any other.
  let impostor: TocImpostor | undefined;
  if (input.impostor !== undefined) {
    const { grid, tile } = input.impostor, kind = input.impostor.kind ?? 'sphere';
    const parts: ImpostorPart[] = [];
    let skipped = 0;
    for (const { key, parts: group } of plan) {
      // Skinned geometry is in its mesh's space at bind; static and rigid geometry is in the model's.
      if (key >= 0 && rigid === null) { skipped += group.length; continue; }
      for (const part of group) parts.push(impostorPart(part, materials[part.material], builtMaterials[part.material].uv.fold, images, warn, input.file, codecs, glb));
    }
    if (skipped > 0) warn(`${input.file}: the impostor leaves out ${skipped} skinned part${skipped === 1 ? '' : 's'}`);
    if (parts.length === 0) throw new GlbError(`${input.file}: impostor: the model has no static geometry to bake`);
    chargeImpostor(glb, grid, tile, parts, `impostor ${grid}x${tile}`);
    let baked: ReturnType<typeof bakeImpostor>;
    try {
      baked = bakeImpostor(parts, { grid, tile, kind });
    } catch (e) {
      // Its checks of the option and of the geometry do not know the input's file.
      throw e instanceof GlbError ? new GlbError(`${input.file}: ${e.message}`) : e;
    }
    const add = (rgba: Uint8Array, suffix: string, usage: 'impostorColor' | 'impostorNormal'): number => {
      const index = images.add(encodeRgbaPng(baked.size, baked.size, rgba, codecs.deflateRaw), `${name}#${suffix}`, 'image/png', input.file, warn);
      images.use(index, usage);
      impostorGrid.set(index, grid);
      return index;
    };
    impostor = {
      kind, grid, tile, color: add(baked.color, 'impostor-color', 'impostorColor'), normal: add(baked.normal, 'impostor-normal', 'impostorNormal'),
      center: baked.center, radius: baked.radius,
    };
  }

  // Images first used by this input.
  for (let i = imagesBefore; i < images.images.length; i++) {
    const img = images.images[i];
    imageSection[i] = addSection({ name: `image/${name}/${img.name}`, kind: 'image', bytes: img.bytes, compressible: false });
    imageModel[i] = modelIndex;
  }

  // Pre-encoded variants of its images; whether each serves its image's uses is known once every input is read.
  const gltfImages: any[] = glb.json.images ?? [];
  for (const v of input.textureVariants ?? []) {
    const where = `${input.file}: texture variant ${v.file}`;
    const nameOf = (i: number): string => (typeof gltfImages[i]?.name === 'string' && gltfImages[i].name ? gltfImages[i].name : `image${i}`);
    let gi: number;
    if (typeof v.image === 'number') {
      if (!Number.isInteger(v.image) || v.image < 0 || v.image >= gltfImages.length) {
        throw new GlbError(`${where}: no image #${v.image} (the file has ${gltfImages.length})`);
      }
      gi = v.image;
    } else {
      const named = gltfImages.flatMap((_, i) => (nameOf(i) === v.image ? [i] : []));
      if (named.length === 0) throw new GlbError(`${where}: no image is named '${v.image}'`);
      if (named.length > 1) throw new GlbError(`${where}: images ${named.map((i) => `#${i}`).join(', ')} are all named '${v.image}'; give one by its #index`);
      gi = named[0];
    }
    const ti = imageIndex.get(gi);
    if (ti === undefined) throw new GlbError(`${where}: image '${nameOf(gi)}' is not sampled by any material packed from this file`);
    let k: Ktx2Texture;
    try {
      k = readKtx2(v.bytes, v.file, codecs, (size) => chargeBytes(glb, size, `texture variant ${v.file}`));
    } catch (e) {
      throw new GlbError(`${input.file}: texture variant ${(e as Error).message}`);
    }
    (givenVariants[ti] ??= []).push({ ...k, where, file: v.file });
  }
  return Object.assign(model, { impostor });
}

/** Base colour pixels of pack images, decoded once per image (PNG only; the packer reads no other format). */
const decodedImages = new WeakMap<object, { width: number; height: number; rgba: Uint8Array } | null>();

/**
 * One packed part as the impostor bake reads it: positions, normals, uv0 as the reader places it (what the packer
 * baked, then the material's fold), vertex colour, and its material with the base colour pixels.
 */
function impostorPart(
  part: PartInput, material: TocMaterial, fold: readonly number[] | null, images: ImageTable, warn: (m: string) => void, file: string,
  codecs: ResolvedCodecs, glb: Glb,
): ImpostorPart {
  const s = part.prim.streams;
  let uvs: Float32Array | null = s.uv0;
  if (uvs !== null && fold !== null) {
    uvs = uvs.slice();
    for (let v = 0; v < uvs.length; v += 2) { uvs[v] = uvs[v] * fold[0] + fold[2]; uvs[v + 1] = uvs[v + 1] * fold[1] + fold[3]; }
  }
  let texture: ImpostorPart['material']['baseColorTexture'] = null;
  const ref = material.baseColorTexture;
  if (ref !== null) {
    const img = images.images[ref.texture];
    if (!decodedImages.has(img)) {
      let pixels: { width: number; height: number; rgba: Uint8Array } | null = null;
      if (img.mimeType === 'image/png') {
        chargeDecode(glb, img.width, img.height, `the impostor's decode of image '${img.name}'`);
        try { pixels = decodePngPixels(img.bytes, codecs.inflate); } catch (e) { warn(`${file}: impostor: image '${img.name}' could not be decoded (${(e as Error).message}); baked with its material's factor`); }
      } else {
        warn(`${file}: impostor: image '${img.name}' is ${img.mimeType}, which the packer does not decode; baked with its material's factor`);
      }
      decodedImages.set(img, pixels);
    }
    texture = decodedImages.get(img) ?? null;
  }
  return {
    positions: s.position, normals: s.normal, uvs, colors: s.color, indices: part.prim.indices,
    material: {
      baseColorFactor: material.baseColorFactor, baseColorTexture: texture, alphaMode: material.alphaMode,
      alphaCutoff: material.alphaCutoff, doubleSided: material.doubleSided,
    },
  };
}
