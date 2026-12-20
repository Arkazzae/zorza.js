import { fail } from '../core/assert.ts';
import { finite32 } from './camera.ts';
import type { Engine2D } from './engine.ts';
import type { Texture2D, TextureRecord } from './scene.ts';
import { effectTargets } from './group-layer-hook.ts';

export interface MaskPose2D {
  /** Centre in layer pixels, from the top left. */
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  inverse?: boolean;
}

export interface LayerMask2D extends MaskPose2D {
  readonly texture: Texture2D;
  update(): void;
  remove(): void;
}

export interface MaskPass {
  draw(source: TextureRecord, alpha: TextureRecord, output: TextureRecord, words: Float32Array<ArrayBuffer>): void;
  release(): void;
}

function pack(words: Float32Array, pose: MaskPose2D): void {
  const { x, y, width, height, rotation = 0, inverse = false } = pose;
  if (!finite32(x) || !finite32(y) || !finite32(rotation) || !finite32(width) || !finite32(height) ||
    Math.fround(width) <= 0 || Math.fround(height) <= 0 || typeof inverse !== 'boolean') fail('Invalid 2D mask pose');
  words[0] = x; words[1] = y; words[2] = width; words[3] = height;
  words[4] = Math.cos(rotation); words[5] = Math.sin(rotation); words[7] = +inverse;
}

/** Multiply straight layer alpha by a shape or the alpha channel of an RGBA sprite. */
export async function createLayerMask(engine: Engine2D, input: Texture2D,
  options: MaskPose2D & { mask: 'rect' | 'ellipse' | Texture2D }): Promise<LayerMask2D> {
  const host = effectTargets.get(engine) ?? fail('2D layer masks require transparent: true');
  host.checkOpen();
  const { base, textures } = host, { mask, x, y, width, height, rotation = 0, inverse = false } = options;
  const words = new Float32Array(8);
  pack(words, { x, y, width, height, rotation, inverse });
  words[6] = mask === 'rect' ? 0 : mask === 'ellipse' ? 1 : 2;
  const handle = mask === 'rect' || mask === 'ellipse' ? input : mask;
  const source = textures.get(input), alpha = textures.get(handle);
  if (source?.format !== 'rgba8' || alpha?.format !== 'rgba8') {
    fail('2D mask requires live RGBA textures from this engine');
  }
  const prepare = 'gpu' in base ? await (await import('./layer-mask-webgpu.ts')).prepare(base)
    : await (await import('./layer-mask-gl.ts')).prepare(base);
  host.checkOpen();
  if (textures.get(input) !== source || textures.get(handle) !== alpha) fail('2D mask input was destroyed');
  const texture = host.create(source.width, source.height), output = textures.get(texture)!;
  let pass: MaskPass;
  try { pass = prepare(); }
  catch (error) { engine.destroyTexture(texture); throw error; }
  source.users++;
  if (alpha !== source) alpha.users++;
  const previous = new Float32Array(8);
  let removed = false, rendered = false;
  let sourceRevision = 0, alphaRevision = 0, outputRevision = 0;
  const result: LayerMask2D = {
    x, y, width, height, rotation, inverse, texture,
    update() {
      host.checkOpen();
      if (removed || textures.get(texture) !== output) fail('2D mask was removed');
      if (source.width !== output.width || source.height !== output.height) fail('2D mask size mismatch');
      pack(words, result);
      if (rendered && outputRevision === output.revision &&
          sourceRevision === (source.revision ?? 0) && alphaRevision === (alpha.revision ?? 0)) {
        let i = 0;
        while (i < words.length && words[i] === previous[i]) i++;
        if (i === words.length) return;
      }
      // A failure can leave a partly written attachment, even if the caller returns to the previous pose.
      rendered = false;
      pass.draw(source, alpha, output, words);
      previous.set(words);
      sourceRevision = source.revision ?? 0;
      alphaRevision = alpha.revision ?? 0;
      outputRevision = output.revision = (output.revision ?? 0) + 1;
      rendered = true;
    },
    remove() {
      if (removed) return;
      if (textures.has(texture)) engine.destroyTexture(texture);
      source.users--;
      if (source !== alpha) alpha.users--;
      pass.release();
      removed = true;
    },
  };
  return result;
}
