import type { DrawScene, TextureRecord } from './scene.ts';
import { QUAD_FLOATS } from './quad-layout.ts';
import type { Step } from './group-filters.ts';

/** Only the first pass of a single displacement filter leaves its source intact.
 * With binary RG8 and even scales every lookup is at a texel centre. A clear
 * border on both images keeps clamp-to-edge identical after translation. */
export function translation(step: Step) {
  const values = step.data, width = values[2], height = values[3];
  if (step.kind !== 'offset' || (width & (width - 1)) || (height & (height - 1)) ||
      values[0] % 2 || values[1] % 2 || Math.abs(values[0]) > 65536 || Math.abs(values[1]) > 65536) return;
  let previous: Float32Array | undefined, image: TextureRecord | undefined, version: number | undefined, count = 0;
  let pending = false;
  return {
    valid: false,
    prepare(scene: DrawScene) {
      const t = scene.batchTexture[0];
      if (!step.map!.binary || !scene.visible || scene.batchCount !== 1 || !t || t.width !== 1 || t.height !== 1 ||
          t.renderTarget || scene.features || scene.shapeStream || scene.emissionBuffer || scene.batchEffect?.[0] || scene.batchBlend?.[0]) return false;
      const q = scene.upload, end = scene.visible * QUAD_FLOATS;
      for (let i = 0; i < end; i += QUAD_FLOATS) {
        const x = q[i], y = q[i+1], w = q[i+2], h = q[i+5];
        if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h) ||
            q[i+3] !== 0 || q[i+4] !== 0 || x < 1 || y < 1 || w < 1 || h < 1 || x+w >= width || y+h >= height) return false;
      }
      if (this.valid && previous && t === image && t.revision === version && end === count) {
        const dx = q[0] - previous[0], dy = q[1] - previous[1];
        let i = 0;
        for (; i < end; i += QUAD_FLOATS) {
          if (q[i] - previous[i] !== dx || q[i+1] - previous[i+1] !== dy) break;
          let j = 2;
          while (j < QUAD_FLOATS && previous[i+j] === q[i+j]) j++;
          if (j < QUAD_FLOATS) break;
        }
        if (i === end) {
          values[4] = dx; values[5] = dy;
          pending = true;
          return true;
        }
      }
      if (!previous || previous.length < end) previous = new Float32Array(end);
      for (let i = 0; i < end; i++) previous[i] = q[i];
      count = end;
      image = t;
      version = t.revision;
      return true;
    },
    // A render from outside group.update also writes the scratch image.
    take() {
      this.valid = false;
      if (pending) {
        pending = false;
        return true;
      }
      values[4] = values[5] = 0;
      return false;
    },
  };
}
