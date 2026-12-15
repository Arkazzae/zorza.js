import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linearToSrgb, srgbToLinear } from '../../src/core/math/color.ts';
import { outputFragmentGlsl } from '../../shaders/gl/output.glsl.ts';

// For an unfiltered sRGB8 texel the hardware's linear sample need only identify a stored code. Model
// both signs of a conversion error, including the two codes on either side of the transfer's knee.
test('sRGB8 range expansion: a sub-half-code decode error can change the displayed maximum', () => {
  const recover = (sample: number): number => {
    const encoded = Math.fround(linearToSrgb(Math.fround(sample)) * 255);
    return srgbToLinear(Math.round(encoded) / 255);
  };
  for (let q = 0; q <= 255; q++) {
    for (const delta of [-0.49, 0, 0.49]) {
      const sample = srgbToLinear(Math.min(1, Math.max(0, (q + delta) / 255)));
      assert.equal(recover(sample), srgbToLinear(q / 255), `code ${q}, offset ${delta}`);
    }
  }

  // Synthetic fixed-point truncation, not an assumption about a GPU's internal representation. The
  // resolved maximum 168 in the limited GI receiver expands across a display-code boundary.
  const display = (max: number): number => Math.round(255 * linearToSrgb(max / (1 - max)));
  const exact = srgbToLinear(168 / 255);
  const approx = Math.floor(exact * 1024) / 1024;
  assert.ok(Math.abs(255 * linearToSrgb(approx) - 168) < 0.5);
  assert.equal(display(approx), 209);
  assert.equal(display(exact), 210);
  assert.equal(display(recover(approx)), display(exact));
});

test('WebGL 2 recovers only the native sRGB8 sample, before unpremultiplication and range expansion', () => {
  for (const transparent of [false, true]) {
    const full = outputFragmentGlsl(false, transparent);
    assert.doesNotMatch(full, /roundEven|texel\.rgb = mix/);
    const limited = outputFragmentGlsl(true, transparent);
    const native = limited.slice(limited.indexOf('if (all(equal(post.sceneSize'), limited.indexOf('    vec2 tc ='));
    assert.equal(limited.split('roundEven(').length, 2, 'one conversion, none on the filtered scene or sharpening taps');
    assert.match(native, /vec4 texel = texelFetch\(sceneColor, ivec2\(gl_FragCoord.xy\) - outputOrigin, 0\);/);
    const steps = [
      'vec4 texel = texelFetch(',
      'vec3 code = roundEven(linearToSrgb(texel.rgb) * 255.0) / 255.0;',
      'texel.rgb = mix(pow((code + 0.055) / 1.055, vec3(2.4)), code / 12.92, lessThanEqual(code, vec3(0.04045)));',
      transparent ? 'hdr = decodeScene(straight(texel));' : 'hdr = decodeScene(texel.rgb);',
    ];
    let last = -1;
    for (const step of steps) {
      const at = native.indexOf(step);
      assert.ok(at > last, step);
      last = at;
    }
  }
});
