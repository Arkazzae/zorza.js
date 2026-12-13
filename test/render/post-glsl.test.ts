// The WebGL 2 TAA and SSR programs (shaders/gl/taa.glsl.ts, examples/support/ssr/ssr.glsl.ts) declare what a GL renderer binds:
// their sampler lists name every sampler they declare, in order, and their uniform blocks are the std140 forms of the
// structs the WebGPU passes write, so one Float32Array serves both. examples/post-check runs them against the twins.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { SSR_COMPOSITE_FRAGMENT_GLSL, SSR_COMPOSITE_GL_SAMPLERS, SSR_TRACE_FRAGMENT_GLSL, SSR_TRACE_GL_SAMPLERS } from '../../examples/support/ssr/ssr.glsl.ts';
import { TAA_FRAGMENT_GLSL, TAA_GL_SAMPLERS } from '../../shaders/gl/taa.glsl.ts';
import { SSR_PARAMS } from '../../examples/support/ssr/ssr-math.ts';
import { TAA_PARAMS } from '../../src/render/taa-math.ts';

const samplers = (text: string): string[] => [...text.matchAll(/^uniform highp sampler2D (\w+);$/gm)].map((m) => m[1]);

test('each program\'s sampler list is the samplers it declares, in order', () => {
  assert.deepEqual(samplers(TAA_FRAGMENT_GLSL), [...TAA_GL_SAMPLERS]);
  assert.deepEqual(samplers(SSR_TRACE_FRAGMENT_GLSL), [...SSR_TRACE_GL_SAMPLERS]);
  assert.deepEqual(samplers(SSR_COMPOSITE_FRAGMENT_GLSL), [...SSR_COMPOSITE_GL_SAMPLERS]);
});

test('the uniform blocks are the WebGPU structs in std140: 28 and 44 floats', () => {
  assert.equal(TAA_PARAMS.size, 112);
  assert.equal(SSR_PARAMS.size, 176);
  assert.match(TAA_FRAGMENT_GLSL, /layout\(std140\) uniform TaaParams \{\n  vec4 rect;\n  vec4 prev;\n  mat4 reproject;\n  vec4 source;\n\} taa;/);
  for (const text of [SSR_TRACE_FRAGMENT_GLSL, SSR_COMPOSITE_FRAGMENT_GLSL]) {
    assert.match(text, /layout\(std140\) uniform SsrParams \{\n  mat4 proj;\n  mat4 invProj;\n  vec4 rect;\n  vec4 trace;\n  vec4 traceSize;\n\} ssr;/);
  }
});
