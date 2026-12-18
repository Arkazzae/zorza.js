import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUAD_FRAGMENT, QUAD_VERTEX } from '../../src/2d/quad-gl-shaders.ts';
import { quadFragment, quadVertex } from '../../src/2d/quad-gl-variants.ts';
import { QUAD_WGSL } from '../../src/2d/quad-webgpu-shaders.ts';
import { quadShader } from '../../src/2d/quad-webgpu-variants.ts';

test('stock quads filter in both backends and custom reads replace the whole sampler', () => {
  const withSampler = { source: 'fn mapped() -> vec4f { return vec4f(0.5); }', color: 'let color = mapped() * in.tint;',
    sampler: true, glow: ' * 0.75' };
  const withoutSampler = { source: 'fn hook() -> vec4f { return vec4f(1.0); }', color: 'let color = hook() * in.tint;',
    sampler: false, glow: '' };
  const glRead = { head: 'vec4 read() { return vec4(0.5); }', sample: 'vec4 c = read() * color;', glow: ' * 0.75' };
  for (const emission of [false, true]) {
    for (const read of [undefined, withSampler, withoutSampler]) {
      const shader = quadShader(emission, read);
      assert.equal(shader.includes('textureLoad(source'), !read);
      assert.equal(shader.includes('var nearest: sampler'), read?.sampler ?? true);
      assert.equal(shader.includes('in.emission'), emission);
      assert.equal(shader.includes('color.rgb * color.a'), !!read, 'only a custom read still needs premultiplication');
      if (read) assert.ok(shader.includes(read.source) && shader.includes(read.color));
    }
    assert.equal(quadVertex(emission).includes('glow = emission'), emission);
    for (const read of [undefined, glRead]) {
      for (const sdr of [false, true]) {
        const shader = quadFragment(emission, read, sdr);
        assert.equal(shader.includes('texelFetch(source'), !read);
        assert.equal(shader.includes('bloomEmission'), sdr);
        assert.equal(shader.includes('c.rgb * c.a'), !!read, 'only a custom read still needs premultiplication');
        assert.equal(shader.includes('flat in float glow'), emission);
        if (read) assert.ok(shader.includes(read.head) && shader.includes(read.sample));
      }
    }
  }
  assert.equal(QUAD_WGSL, quadShader(false));
  assert.equal(QUAD_VERTEX, quadVertex(false));
  assert.equal(QUAD_FRAGMENT, quadFragment(false));
});
