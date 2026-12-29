// GLSL of shaders/exposure-weighted.wgsl.ts. WebGL 2 sets the two numbers as a uniform of the meter's own program.

import { editText } from '../edit-text.ts';
import { EXPOSURE_FRAGMENT_GLSL, EXPOSURE_TRANSPARENT_GLSL } from './bloom.glsl.ts';
import { EXPOSURE_KEY } from '../../src/render/post-settings.ts';
import { wgslFloat } from '../../src/render/material-layout.ts';

/** `base`: the stock meter, opaque or transparent. `meter`: x strength, y centre weight. */
function weighted(base: string): string {
  return editText(base, [
    ['const uint GRID = 16u;\n', 'uniform vec2 meter;\nconst uint GRID = 16u;\n', 1],
    ['      float w = 1.0 + 2.0 * clamp(1.0 - r, 0.0, 1.0);\n',
      '      float w = (1.0 + 2.0 * clamp(1.0 - r, 0.0, 1.0)) * (1.0 - meter.y * min(r, 1.0));\n', 1],
    ['post.exposure.x / exp2(adapted)', `post.exposure.x / exp2(adapted * meter.x + ${wgslFloat(Math.log2(EXPOSURE_KEY))} * (1.0 - meter.x))`, 1],
  ], 'exposure-weighted.glsl.ts');
}

export const EXPOSURE_WEIGHTED_GLSL: string = weighted(EXPOSURE_FRAGMENT_GLSL);
export const EXPOSURE_WEIGHTED_TRANSPARENT_GLSL: string = weighted(EXPOSURE_TRANSPARENT_GLSL);
