import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { QUAD_FRAGMENT, QUAD_VERTEX } from '../../src/2d/quad-gl-shaders.ts';
import { quadFragment, quadVertex } from '../../src/2d/quad-gl-variants.ts';
import { QUAD_WGSL } from '../../src/2d/quad-webgpu-shaders.ts';
import { quadShader } from '../../src/2d/quad-webgpu-variants.ts';

test('moving quad variants behind the lazy renderer preserves each assembled shader', () => {
  const withSampler = { source: 'fn mapped() -> vec4f { return vec4f(0.5); }', color: 'let color = mapped() * in.tint;',
    sampler: true, glow: ' * 0.75' };
  const withoutSampler = { source: 'fn hook() -> vec4f { return vec4f(1.0); }', color: 'let color = hook() * in.tint;',
    sampler: false, glow: '' };
  const glRead = { head: 'vec4 read() { return vec4(0.5); }', sample: 'vec4 c = read() * color;', glow: ' * 0.75' };
  const shaders: string[] = [];
  for (const emission of [false, true]) {
    for (const read of [undefined, withSampler, withoutSampler]) shaders.push(quadShader(emission, read));
    shaders.push(quadVertex(emission));
    for (const read of [undefined, glRead]) {
      for (const sdr of [false, true]) shaders.push(quadFragment(emission, read, sdr));
    }
  }
  assert.equal(QUAD_WGSL, quadShader(false));
  assert.equal(QUAD_VERTEX, quadVertex(false));
  assert.equal(QUAD_FRAGMENT, quadFragment(false));
  assert.equal(createHash('sha256').update(JSON.stringify(shaders)).digest('hex'),
    'e30760920329b4a0b4358720b8cd8db240756cb1c053ef7ebf71a515d52ab3c8');
});
