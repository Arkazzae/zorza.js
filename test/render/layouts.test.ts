// Struct layouts shared with WGSL: offsets are recomputed here from the
// generated WGSL text with the WGSL alignment rules, independently of
// struct-layout.ts, so a padding mistake cannot hide behind a self-comparison.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineStruct, type StructLayout } from '../../src/render/struct-layout.ts';
import {
  InstanceStruct, INSTANCE_BYTES, INSTANCE_FLOATS, I_FLAGS, I_JOINT_OFFSET, I_LIGHTMAP, I_LIGHT_MASK, I_MATERIAL, I_POS_OFFSET,
  I_POS_SCALE, I_TINT, I_TRANSFORM, I_UV0, writeInstanceFloats,
} from '../../src/render/instance-layout.ts';
import { FrameStruct, F_COUNTS, F_EXPOSURE, F_LAYERS, F_VIEW_PROJ } from '../../src/render/frame-uniforms.ts';
import { LightStruct } from '../../src/render/lights.ts';
import { MaterialStruct } from '../../src/render/material-layout.ts';
import forward from '../../shaders/forward.wgsl.ts';
import output from '../../shaders/output.wgsl.ts';
import { DRAW_GROUP, FRAME_GROUP, MATERIAL_GROUP, layoutEntries } from '../../src/render/bindings.ts';
import { OUTPUT_GROUP } from '../../src/render/output-bindings.ts';

const WGSL_TYPES: Record<string, { align: number; size: number }> = {
  f32: { align: 4, size: 4 }, u32: { align: 4, size: 4 }, i32: { align: 4, size: 4 },
  vec2f: { align: 8, size: 8 }, vec3f: { align: 16, size: 12 }, vec4f: { align: 16, size: 16 },
  vec4u: { align: 16, size: 16 }, vec4i: { align: 16, size: 16 }, mat4x4f: { align: 16, size: 64 },
};

/** Independent WGSL layout of `struct Name { … }` found in `source`. */
function wgslLayout(source: string, name: string): { size: number; offsets: Record<string, number> } {
  const m = new RegExp(`struct ${name} \\{([^}]*)\\}`).exec(source);
  assert.ok(m, `struct ${name} not found in WGSL`);
  let offset = 0, align = 0;
  const offsets: Record<string, number> = {};
  for (const line of m[1].split('\n')) {
    const f = /^\s*(\w+):\s*(array<(\w+),\s*(\d+)>|\w+),/.exec(line);
    if (!f) continue;
    const elem = WGSL_TYPES[f[3] ?? f[2]];
    assert.ok(elem, `unknown type in ${line}`);
    const size = f[3] ? Math.ceil(elem.size / elem.align) * elem.align * Number(f[4]) : elem.size;
    offset = Math.ceil(offset / elem.align) * elem.align;
    offsets[f[1]] = offset;
    offset += size;
    align = Math.max(align, elem.align);
  }
  return { size: Math.ceil(offset / align) * align, offsets };
}

function check(layout: StructLayout, source: string): void {
  const w = wgslLayout(source, layout.name);
  assert.equal(layout.size, w.size, `${layout.name} size`);
  assert.deepEqual({ ...layout.offset }, w.offsets, `${layout.name} offsets`);
}

test('struct layout follows WGSL alignment (vec3 padding, arrays, matrices)', () => {
  const s = defineStruct('T', [['a', 'f32'], ['b', 'vec3f'], ['c', 'f32'], ['d', 'vec2f'], ['e', 'vec4f', 2], ['m', 'mat4x4f'], ['z', 'u32']]);
  assert.deepEqual({ ...s.offset }, { a: 0, b: 16, c: 28, d: 32, e: 48, m: 80, z: 144 });
  assert.equal(s.size, 160);
  check(s, s.wgsl);
  assert.throws(() => defineStruct('Bad', [['meta', 'f32']]), /reserved/);
  assert.throws(() => defineStruct('Bad', [['a', 'f32'], ['a', 'u32']]), /duplicate/);
});

test('instance record: 112 bytes, constants match the WGSL compiled into the forward shader', () => {
  assert.equal(INSTANCE_BYTES, 112);
  assert.equal(INSTANCE_FLOATS, 28);
  check(InstanceStruct, forward);
  const w = wgslLayout(forward, 'Instance').offsets;
  const consts: Record<string, number> = {
    posScale: I_POS_SCALE, posOffset: I_POS_OFFSET, uv0: I_UV0, lightmap: I_LIGHTMAP, tint: I_TINT,
    transform: I_TRANSFORM, jointOffset: I_JOINT_OFFSET, material: I_MATERIAL, flags: I_FLAGS, lightMask: I_LIGHT_MASK,
  };
  for (const [k, v] of Object.entries(consts)) assert.equal(v * 4, w[k], k);
});

test('frame, light and material structs match their WGSL', () => {
  check(FrameStruct, forward);
  check(FrameStruct, output);
  check(LightStruct, forward);
  check(MaterialStruct, forward);
  const w = wgslLayout(forward, 'Frame').offsets;
  assert.equal(F_VIEW_PROJ * 4, w.viewProj);
  assert.equal(F_LAYERS * 4, w.layers);
  assert.equal(F_EXPOSURE * 4, w.exposure);
  assert.equal(F_COUNTS * 4, w.counts);
  assert.equal(LightStruct.size, 64);
  assert.ok(forward.includes('fn lightRange(') && forward.includes('fn lightIndex('), 'cluster-ready light walk');
  assert.equal(MaterialStruct.size, 48);
  // Uniform buffers need 16-byte multiples; arrays of Light use the struct size as stride.
  assert.equal(FrameStruct.size % 16, 0);
});

test('writeInstanceFloats writes dequantisation, lightmap placement and tint at the record offsets', () => {
  const f = new Float32Array(INSTANCE_FLOATS * 2);
  const meshInfo = new Float32Array(12);
  meshInfo.set([2, 3, 4, 0, -1, -1.5, -2, 0, 8, 8, 0.5, 0.25]);
  const tint = new Float32Array([0, 0, 0, 0, 0.1, 0.2, 0.3, 0.4]);
  writeInstanceFloats(f, INSTANCE_FLOATS, meshInfo, 0, 0.5, 0.25, 0.125, 0, tint, 4);
  const o = INSTANCE_FLOATS;
  assert.deepEqual(Array.from(f.subarray(o + I_POS_SCALE, o + I_POS_SCALE + 3)), [2, 3, 4]);
  assert.deepEqual(Array.from(f.subarray(o + I_POS_OFFSET, o + I_POS_OFFSET + 3)), [-1, -1.5, -2]);
  assert.deepEqual(Array.from(f.subarray(o + I_UV0, o + I_UV0 + 4)), [8, 8, 0.5, 0.25]);
  assert.deepEqual(Array.from(f.subarray(o + I_LIGHTMAP, o + I_LIGHTMAP + 4)), [0.5, 0.25, 0.125, 0]);
  assert.deepEqual(Array.from(f.subarray(o + I_TINT, o + I_TINT + 4)).map(x => +x.toFixed(6)), [0.1, 0.2, 0.3, 0.4]);
  assert.ok(f.subarray(0, INSTANCE_FLOATS).every(x => x === 0));
});

test('bind group tables: every binding is declared in the shader and the layout entries match', () => {
  for (const [group, defs] of [[0, FRAME_GROUP], [1, MATERIAL_GROUP], [2, DRAW_GROUP]] as const) {
    const entries = layoutEntries(defs);
    assert.deepEqual(entries.map(e => e.binding), defs.map((_, i) => i));
    for (const d of defs) assert.ok(forward.includes(`@group(${group}) @binding(${d.binding}) ${d.wgsl};`), d.wgsl);
  }
  for (const d of OUTPUT_GROUP) assert.ok(output.includes(`@group(0) @binding(${d.binding}) ${d.wgsl};`));
  // Reserved group 0 bindings for shadows, environment, lightmaps, probes and light clusters exist with their final types.
  const frame = FRAME_GROUP.map(d => d.wgsl).join('\n');
  for (const t of ['lights: array<Light>', 'texture_depth_2d', 'sampler_comparison', 'texture_cube<f32>', 'texture_2d_array<f32>',
    'probes: array<vec4f>', 'clusterGrid: array<vec2u>', 'clusterLights: array<u32>']) assert.ok(frame.includes(t), t);
  // Group 2: records, transforms, joints, draw order.
  assert.deepEqual(DRAW_GROUP.map(d => /(\w+):/.exec(d.wgsl)![1]), ['instances', 'transforms', 'joints', 'drawOrder']);
  // Stay within the default device limit of 8 storage buffers per shader stage (ARCHITECTURE §14).
  for (const stage of [1, 2]) {
    const n = [...FRAME_GROUP, ...MATERIAL_GROUP, ...DRAW_GROUP].filter(d => (d.visibility & stage) && 'buffer' in d.entry && d.entry.buffer!.type !== 'uniform').length;
    assert.ok(n <= 8, `stage ${stage}: ${n} storage buffers`);
  }
});

test('forward shader exposes the closed variant list', () => {
  for (const entry of ['fn vs_static', 'fn vs_skinned', 'fn fs_opaque', 'fn fs_mask', 'fn fs_blend']) assert.ok(forward.includes(entry), entry);
  assert.ok(output.includes('fn fs_output') && output.includes('fn pbrNeutral'));
});
