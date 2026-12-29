import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { DEVICE_PROFILES, deviceProfile, deviceProfileScript, type ProfileRecord } from '../../tools/device-profiles.ts';

// The script runs as the browser runs it: from its source text, in a realm with only the fake globals below.
const E = {
  VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, SHADER_TYPE: 3, LINK_STATUS: 4, ACTIVE_UNIFORMS: 5, ACTIVE_ATTRIBUTES: 6,
  ACTIVE_UNIFORM_BLOCKS: 7, UNIFORM_BLOCK_INDEX: 8, UNIFORM_BLOCK_DATA_SIZE: 9, UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER: 10,
  UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER: 11, TEXTURE_2D: 0xde1, TEXTURE_3D: 0x806f, TEXTURE_CUBE_MAP: 0x8513,
  RENDERBUFFER: 0x8d41, MAX_TEXTURE_SIZE: 0xd33, MAX_TEXTURE_IMAGE_UNITS: 0x8872, SAMPLER_2D: 0x8b5e,
};

interface Info { name: string; type: number; size: number }

function fake(profile: string) {
  const calls: string[] = [];
  class WebGL2RenderingContext {
    uniforms: Info[] = [];
    getParameter(name: number) { return name === E.MAX_TEXTURE_SIZE ? 32768 : name === E.MAX_TEXTURE_IMAGE_UNITS ? 32 : 0; }
    getError() { return 0; }
    getSupportedExtensions() { return ['EXT_color_buffer_float', 'WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_astc', 'WEBGL_lose_context']; }
    getExtension(name: string) { calls.push(`ext ${name}`); return { name }; }
    texStorage2D() { calls.push('texStorage2D'); }
    shaderSource() {}
    attachShader() {}
    linkProgram() {}
    getShaderParameter(shader: { type: number }) { return shader.type; }
    getProgramParameter(_: unknown, name: number) {
      return name === E.LINK_STATUS ? true : name === E.ACTIVE_UNIFORMS ? this.uniforms.length : 0;
    }
    getActiveUniforms(_: unknown, indices: number[]) { return indices.map(() => -1); }
    getActiveUniform(_: unknown, i: number) { return this.uniforms[i]; }
    getProgramInfoLog() { return ''; }
    useProgram() { calls.push('useProgram'); }
    drawBuffers() {}
    activeTexture() {}
    bindBufferBase() {}
    bindBufferRange() {}
    renderbufferStorage() {}
    renderbufferStorageMultisample() { calls.push('multisample'); }
    texImage2D() {} texStorage3D() {} texImage3D() {} compressedTexImage2D() {} compressedTexImage3D() {}
    enable() {} disable() {} drawArrays() {} drawElements() {} drawArraysInstanced() {} drawElementsInstanced() {} drawRangeElements() {}
  }
  Object.assign(WebGL2RenderingContext.prototype, E);
  const context = createContext({ WebGL2RenderingContext });
  runInContext(deviceProfileScript(deviceProfile(profile)), context);
  return { gl: new WebGL2RenderingContext() as any, calls, record: runInContext('globalThis.__zorzaProfile', context) as ProfileRecord };
}

/** A program whose stages hold the given text, with `uniforms` reported active. */
function program(gl: any, vertex: string, fragment: string, uniforms: Info[]) {
  const made = {};
  for (const [type, source] of [[E.VERTEX_SHADER, vertex], [E.FRAGMENT_SHADER, fragment]] as const) {
    const shader = { type };
    gl.shaderSource(shader, source);
    gl.attachShader(made, shader);
  }
  gl.uniforms = uniforms;
  gl.linkProgram(made);
  return made;
}

const samplers = (n: number): Info[] => Array.from({ length: n }, (_, i) => ({ name: `t${i}`, type: E.SAMPLER_2D, size: 1 }));
const reading = (n: number, guard = ''): string => [
  ...Array.from({ length: n }, (_, i) => `uniform sampler2D t${i};`),
  'void main() {', guard, ...Array.from({ length: n }, (_, i) => `  texture(t${i}, vec2(0));`), guard ? '#endif' : '', '}',
].join('\n');

test('a profile answers its limits and hands out only its extensions', () => {
  const { gl, calls } = fake('mali');
  assert.equal(gl.getParameter(E.MAX_TEXTURE_SIZE), 8192);
  assert.equal(gl.getParameter(E.MAX_TEXTURE_IMAGE_UNITS), 16);
  assert.deepEqual([...gl.getSupportedExtensions()], ['WEBGL_compressed_texture_astc', 'WEBGL_lose_context']);
  // The browser must not even be asked: asking is what turns an extension on.
  assert.equal(gl.getExtension('EXT_color_buffer_float'), null);
  assert.equal(gl.getExtension('WEBGL_compressed_texture_s3tc'), null);
  assert.equal(calls.length, 0);
});

test('a profile refuses a size and a sample count over its limit with a GL error', () => {
  const { gl, calls, record } = fake('webgl2-floor');
  gl.texStorage2D(E.TEXTURE_2D, 1, 0, 4096, 4);
  assert.equal(gl.getError(), 0x501);
  assert.equal(gl.getError(), 0);
  gl.texStorage2D(E.TEXTURE_2D, 1, 0, 2048, 2048);
  gl.renderbufferStorageMultisample(E.RENDERBUFFER, 8, 0, 4, 4);
  assert.equal(gl.getError(), 0x502);
  assert.deepEqual(calls, ['texStorage2D']);
  assert.equal(record.errors.length, 2);
});

test('a fragment stage with more samplers than the device has does not link', () => {
  const { gl, calls, record } = fake('brave');
  const fits = program(gl, 'void main() {}', reading(13), samplers(13));
  assert.equal(gl.getProgramParameter(fits, E.LINK_STATUS), true);
  const over = program(gl, 'void main() {}', reading(14), samplers(14));
  assert.equal(gl.getProgramParameter(over, E.LINK_STATUS), false);
  assert.match(gl.getProgramInfoLog(over), /14 fragment samplers of 13/);
  assert.equal(record.refusedLinks.length, 1);
  assert.equal(record.errors.length, 0, 'a link the engine saw fail is its to answer');
  gl.useProgram(over);
  assert.equal(gl.getError(), 0x502);
  assert.equal(record.errors.length, 1);
  assert.deepEqual(calls, []);
});

test('samplers of an inactive branch do not count, and varyings count after packing', () => {
  const { gl } = fake('brave');
  const off = program(gl, 'void main() {}', reading(20, '#if defined(MANY) && COUNT > 2'), samplers(20));
  assert.equal(gl.getProgramParameter(off, E.LINK_STATUS), true);
  const varying = (type: string, n: number): [string, string] => [
    [...Array.from({ length: n }, (_, i) => `out ${type} v${i};`), 'void main() {', ...Array.from({ length: n }, (_, i) => `v${i} = ${type}(0);`), '}'].join('\n'),
    [...Array.from({ length: n }, (_, i) => `in ${type} v${i};`), 'void main() {', ...Array.from({ length: n }, (_, i) => `v${i};`), '}'].join('\n'),
  ];
  const floor = fake('webgl2-floor').gl;
  // 56 floats pack into 14 vectors; 16 vec4 are one more than the 15 of the floor.
  assert.equal(floor.getProgramParameter(program(floor, ...varying('float', 56), []), E.LINK_STATUS), true);
  assert.equal(floor.getProgramParameter(program(floor, ...varying('vec4', 16), []), E.LINK_STATUS), false);
});

test('every profile is one script that parses, and an unknown name is refused', () => {
  for (const profile of DEVICE_PROFILES.values()) assert.doesNotThrow(() => runInContext(deviceProfileScript(profile), createContext({})));
  assert.throws(() => deviceProfile('phone'), /--device-profile must be one of webgl2-floor, mali/);
});

test('webgpu-core shows no feature and default limits, and refuses a device that asks for more', async () => {
  class GPUAdapter {
    limits = { maxTextureDimension2D: 32768 };
    features = new Set(['timestamp-query']);
    async requestDevice() { return 'device'; }
  }
  class GPU { async requestAdapter() { return new GPUAdapter(); } }
  const context = createContext({ GPU, GPUAdapter, DOMException });
  runInContext(deviceProfileScript(deviceProfile('webgpu-core')), context);
  const adapter: any = await new GPU().requestAdapter();
  assert.equal(adapter.limits.maxTextureDimension2D, 8192);
  assert.equal(adapter.features.size, 0);
  await assert.rejects(adapter.requestDevice({ requiredFeatures: ['timestamp-query'] }), /no feature timestamp-query/);
  await assert.rejects(adapter.requestDevice({ requiredLimits: { maxTextureDimension2D: 16384 } }), /beyond 8192/);
  assert.equal(await adapter.requestDevice({ requiredLimits: { maxTextureDimension2D: 4096 } }), 'device');
});
