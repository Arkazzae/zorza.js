// The meter of zorzajs/tone createExposureMeter: shaders/post-exposure.wgsl.ts with two numbers more, read from free
// floats of the post uniform (adapt.w: strength, dof.w: centre weight). The stock text stays as it is.

import { editText } from './edit-text.ts';
import exposureWgsl, { EXPOSURE_TRANSPARENT_WGSL } from './post-exposure.wgsl.ts';
import { EXPOSURE_KEY } from '../src/render/post-settings.ts';
import { wgslFloat } from '../src/render/material-layout.ts';

/** `base`: the stock meter, opaque or transparent. */
function weighted(base: string): string {
  return editText(base, [
    ['      let w = 1.0 + 2.0 * clamp(1.0 - r, 0.0, 1.0);\n',
      '      let w = (1.0 + 2.0 * clamp(1.0 - r, 0.0, 1.0)) * (1.0 - post.dof.w * min(r, 1.0));\n', 1],
    ['post.exposure.x / exp2(adapted)', `post.exposure.x / exp2(adapted * post.adapt.w + ${wgslFloat(Math.log2(EXPOSURE_KEY))} * (1.0 - post.adapt.w))`, 1],
  ], 'exposure-weighted.wgsl.ts');
}

export const EXPOSURE_WEIGHTED_WGSL: string = weighted(exposureWgsl);
export const EXPOSURE_WEIGHTED_TRANSPARENT_WGSL: string = weighted(EXPOSURE_TRANSPARENT_WGSL);
