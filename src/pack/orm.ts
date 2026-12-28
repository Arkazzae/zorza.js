// One ORM image from a material's separate occlusion and metallic-roughness images, where the packer can decode both
// (PNG; other encodings are stored as they are and keep a binding of their own) and they are sampled alike. R comes
// from the occlusion image, G and B from the metallic-roughness one, A is 255 (glTF 2.0 § 3.9.2–3.9.3).
import type { TocTextureRef } from '../asset/pack-format.ts';
import { chargeBytes, chargeSteps, GlbError } from './glb.ts';
import type { MaterialContext, ReadRef } from './materials.ts';
import { decodePngPixels, type RgbaPixels } from './png-pixels.ts';
import { encodeRgbaPng } from './png-write.ts';

/** A PNG's size from its header; null for anything else. */
function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.getUint32(0) !== 0x89504e47 || header.getUint32(12) !== 0x49484452) return null;
  return { width: header.getUint32(16), height: header.getUint32(20) };
}

/** The merged image's reference; null where the two keep their own images and bindings. */
export function mergeOrm(ctx: MaterialContext, ao: ReadRef, mr: ReadRef, where: string): TocTextureRef | null {
  if (ao.source === mr.source || ao.texCoord !== mr.texCoord || JSON.stringify(ao.transform) !== JSON.stringify(mr.transform)
    || JSON.stringify(ao.sampler) !== JSON.stringify(mr.sampler)) return null;
  const { glb, images } = ctx;
  const key = `${glb.file}:${ao.source}:${mr.source}`;
  let index = images.merged.get(key);
  if (index === undefined) {
    const sources = [ao.bytes(), mr.bytes()];
    const sizes = sources.map(pngSize);
    if (sizes.some(s => s === null) || sizes[0]!.width !== sizes[1]!.width || sizes[0]!.height !== sizes[1]!.height) return null;
    const pixels: RgbaPixels[] = [];
    try {
      for (const bytes of sources) {
        const n = sizes[0]!.width * sizes[0]!.height;
        chargeBytes(glb, n * 4, `merging occlusion into ${where}`);
        chargeSteps(glb, n / 4, `merging occlusion into ${where}`);
        images.chargeDecoded(glb.file, n * 4, where);
        pixels.push(decodePngPixels(bytes, images.codecs.inflate));
      }
    } catch (error) {
      // An image the decoder cannot read is stored as it is, as before; a budget is not a fault of the image.
      if (error instanceof GlbError && /budget|more than/.test(error.message)) throw error;
      ctx.warn(`${glb.file}: ${where}: occlusion and metallic-roughness are not merged: ${(error as Error).message}`);
      return null;
    }
    const { width, height, rgba } = pixels[0];
    const out = new Uint8Array(rgba);
    for (let k = 0; k < out.length; k += 4) {
      out[k + 1] = pixels[1].rgba[k + 1];
      out[k + 2] = pixels[1].rgba[k + 2];
      out[k + 3] = 255;
    }
    index = images.add(encodeRgbaPng(width, height, out, images.codecs.deflateRaw), `ORM-${mr.name}`, 'image/png', glb.file, ctx.warn);
    images.merged.set(key, index);
  }
  return { texture: index, texCoord: mr.texCoord, sampler: mr.sampler, transform: mr.transform };
}
