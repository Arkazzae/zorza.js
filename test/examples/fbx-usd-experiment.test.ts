// The USD converter and the USDZ writer of examples/fbx-usd-experiment, on small files written here. Every
// expected position is worked out by hand from the formats' transform rules.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toGlb, type Converted } from '../../tools/fbx/scene.ts';
import { importUsd } from '../../examples/fbx-usd-experiment/usd.ts';
import { glbToUsdz } from '../../examples/fbx-usd-experiment/usdz-export.ts';
import { readZip, writeZip } from '../../examples/fbx-usd-experiment/usdz.ts';
import { exportGltf } from '../../src/exchange/index.ts';
import { buildPack } from '../../src/pack/index.ts';
import { fixture } from '../exchange/gltf-fixture.ts';
import { readGlb, validate } from '../exchange/gltf-validate.ts';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

const near = (actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance = 1e-4, what = 'value'): void => {
  assert.equal(actual.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, `${what}[${i}]: ${actual[i]} is not ${expected[i]}`);
};

/** World bounds of everything the engine's packer reads from the converted .glb. */
function packed(converted: Converted) {
  const { glb, losses } = toGlb(converted);
  validate(readGlb(glb));
  const pack = buildPack([{ file: 'a.glb', bytes: glb, authored: true }]);
  return { pack, losses, min: pack.toc.models[0].boundsMin, max: pack.toc.models[0].boundsMax };
}

/** The corners of the first mesh, decoded from the engine's layout, in index order, with their uv0. */
function corners(converted: Converted): { position: number[]; uv: number[] }[] {
  const m = converted.input.meshes![0];
  const v = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const size = m.indexFormat === 'uint32' ? 4 : 2;
  const indices = new DataView(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength);
  return Array.from({ length: m.indices.byteLength / size }, (_, i) => {
    const k = size === 4 ? indices.getUint32(i * 4, true) : indices.getUint16(i * 2, true);
    return {
      position: [0, 1, 2].map((c) => m.aabbMin[c] + v.getUint16(k * 24 + c * 2, true) / 65535 * (m.aabbMax[c] - m.aabbMin[c])),
      uv: [0, 1].map((c) => m.uvMin[c] + v.getUint16(k * 24 + 16 + c * 2, true) / 65535 * (m.uvMax[c] - m.uvMin[c])),
    };
  });
}

// ---------------------------------------------------------------------------
// USD

/** The same right triangle, Z up in centimetres, under translate · rotateZ 90° · scale 2, wound clockwise. */
const usda = `#usda 1.0
(
    metersPerUnit = 0.01
    upAxis = "Z"
)

def Xform "Top"
{
    double3 xformOp:translate = (10, 0, 0)
    quatf xformOp:orient = (0.70710677, 0, 0, 0.70710677)
    float3 xformOp:scale = (2, 2, 2)
    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient", "xformOp:scale"]

    def Mesh "Tri" (
        prepend apiSchemas = ["MaterialBindingAPI"]
    )
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 2, 1]
        uniform token orientation = "leftHanded"
        point3f[] points = [(0, 0, 0), (2, 0, 0), (0, 1, 0)]
        texCoord2f[] primvars:st = [(0, 0), (0, 0.25), (1, 0)] (
            interpolation = "faceVarying"
        )
        uniform token subdivisionScheme = "none"
        rel material:binding = </Top/Paint>
    }

    def Material "Paint"
    {
        token outputs:surface.connect = </Top/Paint/S.outputs:surface>
        def Shader "S"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.5, 0.25, 0.125)
            float inputs:metallic = 0.25
            float inputs:roughness = 0.75
            token[] requiredKeywords
            token outputs:surface
        }
    }
}
`;

test('usda: op order, orientation, axes, units, UVs and a preview surface', async () => {
  const converted = await importUsd(encode(usda));
  const { pack, min, max } = packed(converted);
  // Scale, then turn, then move: (x, y) → (10 − 2y, 2x); Z up (x, y, z) → (x, z, −y), centimetres.
  near(min, [0.08, 0, -0.04], 1e-6);
  near(max, [0.1, 0, 0], 1e-6);
  const c = corners(converted);
  // Clockwise 0,2,1 turned round: points 0, 1, 2, each keeping its own corner's UV, flipped.
  near(c.flatMap((v) => v.position), [0, 0, 0, 2, 0, 0, 0, 1, 0]);
  near(c.flatMap((v) => v.uv), [0, 1, 1, 1, 0, 0.75]);
  const paint = pack.toc.materials.find((m) => m.name === 'Paint')!;
  near(paint.baseColorFactor, [0.5, 0.25, 0.125, 1]);
  near([paint.metallicFactor, paint.roughnessFactor], [0.25, 0.75]);
});

test('usda: an inverted op, a sheared product as two nodes, and what is not composed is reported', async () => {
  const layer = `#usda 1.0
def Xform "a" (
    prepend references = @other.usd@</a>
)
{
    double3 xformOp:translate:pivot = (1, 0, 0)
    float3 xformOp:scale = (2, 1, 1)
    float xformOp:rotateZ = 45
    uniform token[] xformOpOrder = ["xformOp:scale", "xformOp:rotateZ", "!invert!xformOp:translate:pivot"]
    def Mesh "m" {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(1, 0, 0), (2, 0, 0), (1, 1, 0)]
    }
}
`;
  const converted = await importUsd(encode(layer));
  const { min, max, losses } = packed(converted);
  // scale · rotate 45° · (p − (1,0,0)), in centimetres (the default): (0,0) → 0, (1,0) → (√2, √½), (0,1) → (−√2, √½).
  near(min, [-Math.SQRT2 / 100, 0, 0], 1e-6);
  near(max, [Math.SQRT2 / 100, Math.SQRT1_2 / 100, 0], 1e-6);
  assert.ok(converted.input.nodes.length >= 4, 'one node for each op');
  assert.ok(losses.some((l) => l.element === '/a.references' && l.detail.includes('composition')));
});

test('malformed USD is refused with a message', async () => {
  const refused = (bytes: Uint8Array, message: RegExp) => assert.rejects(importUsd(bytes), message);
  await refused(encode('hello'), /not a usda file/);
  const dense = encode(`#usda 1.0\ndef "a" { int[] x = [${'0,'.repeat(2000)}0] }`);
  await assert.rejects(importUsd(dense, { limits: { bytes: dense.length } }), /more than \d+ values/);
  await refused(encode('PXR-USDC\0\0\0\0\0\0\0\0'), /usdc crate/);
  await refused(writeZip([{ name: 'a.usdc', bytes: encode('PXR-USDC\0\0\0\0') }]), /usdc crate/);
  await refused(encode(usda.slice(0, 400)), /truncated|unclosed/);
  await refused(writeZip([{ name: 'a.usda', bytes: encode(usda) }]).subarray(0, 200), /not a zip archive/);
  await refused(encode(`#usda 1.0\n${'def "a" {'.repeat(100)}`), /deeper than 64/);
  await refused(encode(`#usda 1.0\ndef "a" { int x = ${'['.repeat(100)} }`), /deeper than 64/);
  await refused(encode(usda.replace('[0, 2, 1]', '[0, 2, 9]')), /point 9/);
  await refused(encode(usda.replace('[3]', '[4000000000]')), /runs past/);
  // A texture whose file input connects to itself must end, not recurse.
  const loop = usda.replace('color3f inputs:diffuseColor = (0.5, 0.25, 0.125)', 'color3f inputs:diffuseColor.connect = </Top/T.outputs:rgb>')
    .replace('def Material "Paint"', `def Shader "T" { uniform token info:id = "UsdUVTexture"
        asset inputs:file.connect = </Top/T.outputs:rgb> }\n    def Material "Paint"`);
  await importUsd(encode(loop));
});

test('a property the converter does not read is named in the losses', async () => {
  const layer = usda.replace('uniform token subdivisionScheme = "none"', `uniform token subdivisionScheme = "none"
        float2[] primvars:extra = [(0, 0)]`).replace('float inputs:metallic = 0.25', `float inputs:metallic = 0.25
            float inputs:displacement = 1`);
  const elements = (await importUsd(encode(layer))).losses.map((l) => l.element);
  assert.ok(elements.includes('/Top/Tri.primvars:extra'), elements.join());
  assert.ok(elements.includes('/Top/Paint/S.inputs:displacement'), elements.join());
});

// ---------------------------------------------------------------------------
// USDZ export

test('a static GLB written as USDZ is aligned, stored and reads back with the same bounds and materials', async () => {
  const source = exportGltf(fixture()).files[0].bytes;
  const { usdz, losses } = glbToUsdz(source);
  const entries = readZip(usdz);
  assert.equal(entries[0].name, 'scene.usda');
  for (const e of entries) assert.equal((e.bytes.byteOffset - usdz.byteOffset) % 64, 0, e.name);
  assert.ok(entries.some((e) => e.name.endsWith('.png')));
  assert.ok(losses.some((l) => l.element === 'cameras'));
  assert.ok(losses.some((l) => l.element === 'lights'));
  const back = packed(await importUsd(usdz));
  const original = buildPack([{ file: 'a.glb', bytes: source, authored: true }]);
  near(back.min, original.toc.models[0].boundsMin, 3e-4);
  near(back.max, original.toc.models[0].boundsMax, 3e-4);
  const oak = back.pack.toc.materials.find((m) => m.name === 'oak')!;
  near(oak.baseColorFactor, [0.5, 0.25, 0.125, 1]);
  near([oak.metallicFactor, oak.roughnessFactor], [0.25, 0.75]);
});

test('the USDZ writer refuses what is not a sound GLB', () => {
  const source = exportGltf(fixture()).files[0].bytes;
  assert.throws(() => glbToUsdz(encode('glTF')), /not a glTF 2.0 binary/);
  assert.throws(() => glbToUsdz(source.subarray(0, 100)), /truncated/);
  const json = (value: unknown): Uint8Array => {
    const text = encode(JSON.stringify(value).padEnd(400, ' '));
    const out = new Uint8Array(20 + text.length);
    const view = new DataView(out.buffer);
    [0x46546c67, 2, out.length, text.length, 0x4e4f534a].forEach((v, i) => view.setUint32(i * 4, v, true));
    out.set(text, 20);
    return out;
  };
  const scenes = [{ nodes: [0] }];
  assert.throws(() => glbToUsdz(json({ scenes, nodes: [{ children: [0] }] })), /cycle/);
  assert.throws(() => glbToUsdz(json({ scenes, nodes: 5 })), /missing|malformed/);
  const zeroStride = {
    scenes, nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 1e12, type: 'VEC3' }], bufferViews: [{ byteLength: 0, byteStride: 0 }],
  };
  assert.throws(() => glbToUsdz(json(zeroStride)), /runs past/);
});
