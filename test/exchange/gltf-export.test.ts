import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { attributeValues, compactAttributes } from '../../src/asset/vertex-attributes.ts';
import { exportGltf, gltfInputFromContent, type GltfExportInput, type GltfNode } from '../../src/exchange/index.ts';
import type { MaterialDesc, MeshDesc } from '../../src/scene-contract/content-types.ts';
import { cube, fixture, pixels } from './gltf-fixture.ts';
import { readAccessor, readGlb, validate, type Asset } from './gltf-validate.ts';

const near = (actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance: number, what: string): void => {
  assert.equal(actual.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, `${what}[${i}]: ${actual[i]} is not ${expected[i]}`);
};

function asset(input: GltfExportInput): Asset {
  const out = readGlb(exportGltf(input).files[0].bytes);
  validate(out);
  return out;
}

const node = (a: Asset, name: string): any => a.json.nodes.find((n: any) => n.name === name);

test('the GLB is structurally valid and keeps the hierarchy, visibility, cameras and lights', () => {
  const out = exportGltf(fixture());
  assert.deepEqual(out.files.map((f) => [f.name, f.mimeType]), [['scene.glb', 'model/gltf-binary']]);
  assert.deepEqual(out.losses, [{ element: "light 'sun'.castShadows", detail: 'light shadows are not written' }]);
  const a = asset(fixture());
  const frame = node(a, 'frame');
  assert.deepEqual(frame.translation, [10, 0, 0]);
  assert.deepEqual(frame.scale, [2, 2, 2]);
  assert.deepEqual(frame.children, [a.json.nodes.indexOf(node(a, 'door'))]);
  assert.deepEqual(node(a, 'spare').extensions, { KHR_node_visibility: { visible: false } });
  assert.equal(node(a, 'door').extensions, undefined);
  assert.equal(a.json.extensionsRequired, undefined);
  // The three door placements share one glTF mesh: the frame's override names the mesh's own material.
  assert.equal(frame.mesh, node(a, 'door').mesh);
  assert.deepEqual(a.json.cameras[0], { name: 'eye', type: 'perspective', perspective: { yfov: 0.9, znear: 0.1 } });
  assert.deepEqual(a.json.cameras[1].orthographic, { xmag: 4.5, ymag: 3, znear: 1, zfar: 50 });
  assert.deepEqual(a.json.extensions.KHR_lights_punctual.lights, [
    { name: 'bulb', type: 'point', color: [1, 0.5, 0.25], intensity: 25, range: 12 },
    { name: 'torch', type: 'spot', color: [1, 1, 1], intensity: 100, range: 8, spot: { innerConeAngle: 0.25, outerConeAngle: 0.5 } },
    { name: 'sun', type: 'directional', color: [1, 0.875, 0.75], intensity: 3 },
  ]);
});

test('materials keep their factors, placement and sampler; HDR emissive splits into a strength', () => {
  const a = asset(fixture());
  const [oak, shade] = a.json.materials;
  assert.deepEqual(oak.pbrMetallicRoughness.baseColorFactor, [0.5, 0.25, 0.125, 1]);
  assert.equal(oak.pbrMetallicRoughness.metallicFactor, 0.25);
  assert.equal(oak.pbrMetallicRoughness.roughnessFactor, 0.75);
  assert.equal(oak.normalTexture.scale, 0.5);
  assert.equal(oak.occlusionTexture.strength, 0.5);
  assert.equal(oak.occlusionTexture.index, oak.pbrMetallicRoughness.metallicRoughnessTexture.index);
  assert.deepEqual(oak.normalTexture.extensions.KHR_texture_transform, { offset: [0.25, 0.5], rotation: 0, scale: [2, 3] });
  assert.equal(oak.doubleSided, true);
  assert.deepEqual(a.json.samplers, [{ wrapS: 33071, wrapT: 10497, magFilter: 9728, minFilter: 9987 }]);
  assert.equal(shade.alphaMode, 'MASK');
  assert.equal(shade.pbrMetallicRoughness.metallicFactor, 0);
  assert.equal(shade.pbrMetallicRoughness.baseColorFactor[3], 0.5);
  assert.deepEqual(shade.emissiveFactor, [1, 0.5, 0.25]);
  assert.equal(shade.extensions.KHR_materials_emissive_strength.emissiveStrength, 4);
  assert.deepEqual(shade.extensions.KHR_materials_volume, { thicknessFactor: 0.25, attenuationDistance: 2, attenuationColor: [0.5, 1, 1] });
});

test('vertex data decodes within the documented tolerance of the values the mesh was built from', () => {
  // Deterministic scattered triangles over a 6 × 2 × 10 box.
  const count = 90;
  let seed = 7;
  const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const positions = Array.from({ length: count * 3 }, (_, i) => random() * [6, 2, 10][i % 3] - 1);
  const normals = Array.from({ length: count }, () => {
    const v = [random() - 0.5, random() - 0.5, random() - 0.5], l = Math.hypot(...v);
    return v.map((x) => x / l);
  }).flat();
  const uvs = Array.from({ length: count * 2 }, () => random() * 4 - 2);
  const colors = Array.from({ length: count * 4 }, () => random());
  const bend = Array.from({ length: count * 2 }, () => random());
  const mesh = buildMesh({ name: 'noise', positions, normals, uvs, colors, indices: Array.from({ length: count }, (_, i) => i), attributes: [{ name: 'bend', size: 2, values: bend }] });
  const a = asset({ nodes: [{ id: 1, mesh: 0 }], meshes: [mesh], materials: [{}] });
  const p = a.json.meshes[0].primitives[0];
  const position = readAccessor(a, p.attributes.POSITION), normal = readAccessor(a, p.attributes.NORMAL), uv = readAccessor(a, p.attributes.TEXCOORD_0);
  for (let i = 0; i < position.length; i++) {
    const extent = mesh.aabbMax[i % 3] - mesh.aabbMin[i % 3];
    assert.ok(Math.abs(position[i] - positions[i]) <= extent / 131070 + 1e-6, `position ${i}`);
  }
  for (let v = 0; v < count; v++) {
    const [ax, ay, az] = normal.slice(v * 3, v * 3 + 3), [bx, by, bz] = normals.slice(v * 3, v * 3 + 3);
    // atan2 of |a × b| and a · b: acos of a float32 dot near 1 would measure its rounding instead.
    const angle = Math.atan2(Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx), ax * bx + ay * by + az * bz);
    assert.ok(angle * 180 / Math.PI < 0.01, `normal ${v}: ${angle}`);
  }
  near(uv, uvs, 4 / 131070 + 1e-6, 'uv');
  near(readAccessor(a, p.attributes.COLOR_0).map((c) => c / 255), colors, 0.5 / 255 + 1e-9, 'colour');
  near(readAccessor(a, p.attributes._bend), bend, 1e-7, '_bend');
  assert.equal(p.attributes.TANGENT, undefined, 'no normal map, no tangents');
});

test('compact custom attributes export as their decoded components without stride padding', () => {
  for (const [format, size] of [['unorm8x4', 1], ['unorm8x4', 3], ['float16x2', 2], ['float16x4', 3], ['float16x4', 4]] as const) {
    const values = Array.from({ length: 3 * size }, (_, i) => format === 'unorm8x4' ? i / (3 * size) : i / 3 - 1);
    const mesh = compactAttributes(buildMesh({
      name: 'plate', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], attributes: [{ name: 'heat', size, values }],
    }), { heat: format });
    const a = asset({ nodes: [{ id: 0, mesh: 0 }], meshes: [mesh] });
    assert.deepEqual(readAccessor(a, a.json.meshes[0].primitives[0].attributes._heat), [...attributeValues(mesh, 'heat')!], `${format}, size ${size}`);
  }
});

test('tangents and their signs survive, including the one whose stored words are zero', () => {
  // Octahedral (0, 0) is +Z: the first two tangents store it, on a quad facing +X.
  const tangents = [0, 0, 1, 1, 0, 0, 1, -1, 0, 0, -1, -1, 0, 0.6, 0.8, 1];
  const mesh = buildMesh({
    name: 'wall', positions: [0, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1], normals: [1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1], tangents, indices: [0, 1, 2, 0, 2, 3],
  });
  const a = asset({ nodes: [{ id: 0, mesh: 0 }], meshes: [mesh], textures: [{ usage: 'normal', image: pixels([128, 128, 255, 255]) }], materials: [{ normalTexture: 0 }] });
  const found = readAccessor(a, a.json.meshes[0].primitives[0].attributes.TANGENT);
  for (let v = 0; v < 4; v++) {
    const [ax, ay, az, aw] = found.slice(v * 4, v * 4 + 4), [bx, by, bz, bw] = tangents.slice(v * 4, v * 4 + 4);
    const angle = Math.atan2(Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx), ax * bx + ay * by + az * bz);
    assert.ok(angle * 180 / Math.PI < 0.01, `tangent ${v}: ${angle}`);
    assert.equal(aw, bw, `sign ${v}`);
  }
});

test('a second UV set is written as TEXCOORD_1 and named by the slot that samples it', () => {
  const second = [0.5, -2, 1.5, 0, 3, 0.25, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4];
  const bytes = new Uint8Array(Float32Array.from(second).buffer);
  const a = asset({
    nodes: [{ id: 0, mesh: 0 }], meshes: [{ ...cube('c'), secondaryUv: bytes }], textures: [{ usage: 'emissive', image: pixels([1, 2, 3, 255]) }],
    materials: [{ emissive: [1, 1, 1], emissiveTexture: 0, secondaryUv: ['emissive'], uvScaleOffset: [2, 2, 0, 0] }],
  });
  assert.deepEqual(readAccessor(a, a.json.meshes[0].primitives[0].attributes.TEXCOORD_1), second);
  // uvScaleOffset places the primary set only.
  assert.deepEqual(a.json.materials[0].emissiveTexture, { index: 0, texCoord: 1 });
});

test('content without materials takes the engine\'s default one', () => {
  const a = asset({ nodes: [{ id: 0, mesh: 0 }], meshes: [cube('c')] });
  assert.equal(a.json.materials[0].pbrMetallicRoughness.metallicFactor, 0);
});

test('index types follow the vertex numbers, and baseVertex is folded into them', () => {
  const count = 65536;
  const big = buildMesh({ name: 'big', wideIndices: true, positions: Array.from({ length: count * 3 }, (_, i) => i % 3 === 0 ? i / 3000 : i % 2),
    indices: [0, 1, 65535], normals: Array.from({ length: count * 3 }, (_, i) => (i % 3 === 2 ? 1 : 0)) });
  const small = cube('small');
  const shifted: MeshDesc = { ...small, submeshes: [{ firstIndex: 3, indexCount: 3, baseVertex: 4, material: 0 }] };
  const a = asset({ nodes: [{ id: 'a', mesh: 0 }, { id: 'b', mesh: 1 }], meshes: [big, shifted], materials: [{}] });
  const [first, second] = a.json.meshes.map((m: any) => m.primitives[0].indices);
  // 65535 is the restart value of uint16, so it needs uint32.
  assert.equal(a.json.accessors[first].componentType, 5125);
  assert.equal(a.json.accessors[second].componentType, 5123);
  // The cube's second triangle is (1, 2, 3).
  assert.deepEqual(readAccessor(a, second), [5, 6, 7]);
});

test('the .gltf form writes a buffer and images beside the JSON; encoded images pass through byte for byte', () => {
  const png = exportGltf(fixture(), { format: 'gltf' }).files[2].bytes;
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const webp = new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ');
  const input: GltfExportInput = {
    nodes: [{ id: 0, mesh: 0 }], meshes: [cube('c')],
    textures: [{ usage: 'color', bytes: jpeg, mime: 'image/jpeg' }, { usage: 'emissive', bytes: webp, mime: 'image/webp' }, { usage: 'orm', bytes: png, mime: 'image/png' }],
    materials: [{ colorTexture: 0, emissiveTexture: 1, ormTexture: 2 }],
  };
  const out = exportGltf(input, { format: 'gltf', name: 'room 1' });
  assert.deepEqual(out.files.map((f) => f.name), ['room 1.gltf', 'room 1.bin', 'room 1-0.jpg', 'room 1-1.png', 'room 1-2.webp']);
  const json = JSON.parse(new TextDecoder().decode(out.files[0].bytes));
  assert.equal(json.buffers[0].uri, 'room%201.bin');
  assert.deepEqual(json.images.map((i: any) => i.uri), ['room%201-0.jpg', 'room%201-1.png', 'room%201-2.webp']);
  assert.deepEqual(out.files[2].bytes, jpeg);
  assert.deepEqual(out.files[3].bytes, png);
  assert.deepEqual(out.files[4].bytes, webp);
  assert.deepEqual(json.extensionsRequired, ['EXT_texture_webp']);
  validate({ json, buffer: out.files[1].bytes });
  const whole = exportGltf(fixture(), { format: 'gltf' });
  validate({ json: JSON.parse(new TextDecoder().decode(whole.files[0].bytes)), buffer: whole.files[1].bytes });
});

test('pictures the engine compresses while they load are written from their texels, nothing lost', () => {
  const plain = fixture(), given = exportGltf(plain, { format: 'glb' });
  const asked = exportGltf({ ...plain, textures: plain.textures!.map((t) => ({ ...t, compress: true })) }, { format: 'glb' });
  assert.ok(plain.textures!.some((t) => t.image !== undefined));
  assert.deepEqual(asked.files[0].bytes, given.files[0].bytes);
  assert.deepEqual(asked.losses, given.losses);
});

test('a pixel normal map gets the Z the engine reconstructs', async () => {
  const { inflateSync } = await import('node:zlib');
  const a = asset(fixture());
  const normal = a.json.materials[0].normalTexture.index;
  const image = a.json.images[a.json.textures[normal].source], view = a.json.bufferViews[image.bufferView];
  const png = a.buffer.subarray(view.byteOffset, view.byteOffset + view.byteLength);
  const length = new DataView(png.buffer, png.byteOffset + 33).getUint32(0);
  const rows = inflateSync(png.subarray(41, 41 + length));
  // x = 160/255·2 − 1 = 0.2549, y = 128/255·2 − 1 = 0.0039, z = √(1 − x² − y²) = 0.96696 → 250.79.
  assert.deepEqual([...rows.subarray(1, 5)], [160, 128, 251, 255]);
});

test('duplicate ids, parent cycles and missing assets are refused by name', () => {
  const meshes = [cube('c')], materials = [{ name: 'm' }];
  const run = (nodes: GltfNode[], more: Partial<GltfExportInput> = {}) => () => exportGltf({ nodes, meshes, materials, ...more });
  assert.throws(run([{ id: 'a' }, { id: 'a' }]), /node id 'a' is used twice/);
  assert.throws(run([{ id: 'a', parent: 'b' }, { id: 'b', parent: 'c' }, { id: 'c', parent: 'b' }]), /node 'b' is in a parent cycle/);
  assert.throws(run([{ id: 'self', parent: 'self' }]), /node 'self' is in a parent cycle/);
  assert.throws(run([{ id: 'a', parent: 'gone' }]), /node 'a' has parent 'gone'/);
  assert.throws(run([{ id: 'n', mesh: 4 }]), /node 'n' refers to missing mesh 4/);
  assert.throws(run([{ id: 'n', camera: 0 }]), /node 'n' refers to missing camera 0/);
  assert.throws(run([{ id: 'n', light: 0 }]), /node 'n' refers to missing light 0/);
  assert.throws(run([{ id: 'n', mesh: 0, materials: [9] }]), /node 'n', mesh 'c' refers to missing material 9/);
  assert.throws(run([{ id: 'n', mesh: 0 }], { materials: [{ name: 'm', colorTexture: 3 }] }), /material 'm' refers to missing texture 3/);
  assert.throws(run([{ id: 'n', position: [0, NaN, 0] }]), /node 'n' position\[1\]/);
  assert.throws(run([{ id: 'n', rotation: [0, 0, 0, 0] }]), /rotation of length 0/);
  assert.throws(run([{ id: 'n', mesh: 0 }], { materials: [{ name: 'm', secondaryUv: ['orm'], ormTexture: 0 }], textures: [{ usage: 'orm', image: pixels([1, 2, 3, 4]) }] }), /secondary UVs/);
  assert.throws(() => exportGltf({ nodes: [] }, { name: '../x' }), /without a path/);
});

test('an empty scene is a valid file', () => {
  asset({ nodes: [] });
});

test('every omitted feature is reported with its object', () => {
  const skinned = buildMesh({ name: 'arm', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], joints: new Array(12).fill(0), weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0] });
  const morphed: MeshDesc = { ...cube('face', 1), morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(8 * 8), scales: [1, 0, 0] } };
  const input = gltfInputFromContent({
    meshes: [skinned, morphed],
    textures: [
      { name: 'blocks', usage: 'color', compressed: { format: 'bc7-rgba-unorm-srgb', width: 4, height: 4, levels: [new Uint8Array(16)] } },
      { name: 'view', usage: 'emissive', target: { width: 4, height: 4 } },
    ],
    materials: [{ name: 'water', hook: 'ripple', colorTexture: 0 }, { name: 'glow', alphaMode: 'additive', emissiveTexture: 1, uvScaleOffset: [1, 1, 0, 0] }],
    statics: [{ mesh: 0 }],
  }, [{ id: 'door', name: 'door', mesh: 1, alternatives: ['Cobalt'], lightmap: { atlas: 0, scale: [1, 1], offset: [0, 0] } }], {
    particles: { sparks: {} }, volumes: [{ name: 'mist' }],
  });
  const out = exportGltf(input);
  validate(readGlb(out.files[0].bytes));
  assert.deepEqual(out.losses.map((l) => `${l.element}: ${l.detail}`).sort(), [
    "material 'glow'.alphaMode: additive blending is written as BLEND",
    "material 'water'.hook: the shader hook 'ripple' is not written",
    "mesh 'arm'.skin: joints and weights are not written; the mesh is at its bind pose",
    "mesh 'face'.morph: morph targets are not written",
    "node 'door'.alternatives: the alternative 'Cobalt' is not written",
    "node 'door'.lightmap: the lightmap placement is not written",
    "particles 'sparks': particles are not written",
    "texture 'blocks'.compressed: a block-compressed texture without a source image is not written",
    "texture 'view'.target: a view target texture is not written",
    "volume 'mist': volumes are not written",
  ]);
});

test('a loss met again is listed once and without a count, after those the input carries', () => {
  // The unreadable image is met by both materials and by the tinted copy; red, green and blue are each clamped.
  const out = exportGltf({
    nodes: [{ id: 0, mesh: 0 }, { id: 1, mesh: 0, tint: [1, 0, 0, 1] }, { id: 2, mesh: 0, materials: [1] }],
    meshes: [cube('c')], textures: [{ name: 'view', usage: 'color', target: { width: 4, height: 4 } }],
    materials: [{ name: 'a', color: [2, 2, 2], colorTexture: 0 }, { name: 'b', colorTexture: 0 }],
    losses: [{ element: "node 'x'.user", detail: 'hook user values are not written (2 times)' }],
  });
  assert.deepEqual(out.losses, [
    { element: "node 'x'.user", detail: 'hook user values are not written (2 times)' },
    { element: "material 'a'.color", detail: 'a value outside [0, 1] is clamped' },
    { element: "texture 'view'.target", detail: 'a view target texture is not written' },
  ]);
});

test('a tinted placement gets its own material, and a light switched off does not hide the node it shares', () => {
  const a = asset({
    nodes: [{ id: 1, name: 'plain', mesh: 0 }, { id: 2, name: 'red', mesh: 0, tint: [1, 0, 0, 1], light: 0 }],
    meshes: [cube('c')], materials: [{ name: 'white', color: [0.5, 0.5, 0.5] }], lights: [{ kind: 'point', visible: false, color: [2, 1, 0], intensity: 3 }],
  });
  assert.deepEqual(a.json.materials.map((m: any) => m.pbrMetallicRoughness.baseColorFactor), [[0.5, 0.5, 0.5, 1], [0.5, 0, 0, 1]]);
  const red = node(a, 'red');
  assert.equal(red.extensions, undefined);
  assert.deepEqual(a.json.nodes[red.children[0]].extensions, { KHR_node_visibility: { visible: false }, KHR_lights_punctual: { light: 0 } });
  // A colour above 1 moves into the intensity.
  assert.deepEqual(a.json.extensions.KHR_lights_punctual.lights[0], { name: 'light0', type: 'point', color: [1, 0.5, 0], intensity: 6 });
});

test('a rotated texture placement is written as the transform the packer reads back', () => {
  const t = 0.5, c = Math.cos(t), s = Math.sin(t);
  // [sx·cos, sy·sin, −sx·sin, sy·cos] with sx = 2, sy = 3 (KHR_texture_transform).
  const a = asset({
    nodes: [{ id: 0, mesh: 0 }], meshes: [cube('c')], textures: [{ usage: 'emissive', image: pixels([1, 2, 3, 255]) }],
    materials: [{ emissive: [1, 1, 1], emissiveTexture: 0, emissiveUv: [2 * c, 3 * s, -2 * s, 3 * c, 0.1, 0.2] }],
  });
  const found = a.json.materials[0].emissiveTexture.extensions.KHR_texture_transform;
  near([...found.offset, found.rotation, ...found.scale], [0.1, 0.2, 0.5, 2, 3], 1e-12, 'transform');
  const sheared = exportGltf({
    nodes: [{ id: 0, mesh: 0 }], meshes: [cube('c')], textures: [{ usage: 'emissive', image: pixels([1, 2, 3, 255]) }],
    materials: [{ name: 'skew', emissive: [1, 1, 1], emissiveTexture: 0, emissiveUv: [1, 0.5, 0, 1, 0, 0] }],
  });
  assert.deepEqual(sheared.losses, [{ element: "material 'skew'.textureTransform", detail: 'a texture transform with shear is not written' }]);
});

test('content given by name keeps its records', () => {
  const input = gltfInputFromContent({ meshes: { floor: { positions: [0, 0, 0, 1, 0, 0, 0, 0, 1], indices: [0, 2, 1], material: 'tile' } }, materials: { tile: { roughness: 0.5 } }, statics: [{ mesh: 'floor' }] });
  const a = asset(input);
  assert.equal(a.json.materials[0].name, 'tile');
  assert.equal(a.json.nodes[0].name, 'floor');
});

test('a separate occlusion map is written as its own occlusion texture, on its UV set and placement', () => {
  const input = fixture();
  const [oak, shade] = input.materials!;
  const occlusion = { texture: oak.normalTexture!, uv: [2, 0, 0, 2, 0.25, 0] };
  const a = asset({ ...input, materials: [{ ...oak, occlusion, secondaryUv: ['occlusion'] }, shade], meshes: input.meshes!.map((m) => ({ ...m, secondaryUv: new Uint8Array(m.vertexCount * 8) })) });
  const written = a.json.materials[0];
  assert.notEqual(written.occlusionTexture.index, undefined);
  assert.equal(written.occlusionTexture.texCoord, 1);
  assert.equal(written.occlusionTexture.strength, 0.5);
  // The second set keeps its own placement, without the material's uvScaleOffset.
  assert.deepEqual(written.occlusionTexture.extensions.KHR_texture_transform, { offset: [0.25, 0], rotation: 0, scale: [2, 2] });
});

test('a height map is written as EXT_materials_bump, with its space only where it is not the default', () => {
  const input = fixture();
  const [oak, shade] = input.materials!;
  const bump = { texture: oak.normalTexture!, factor: -0.02 };
  const a = asset({ ...input, materials: [{ ...oak, bump }, { ...shade, bump: { ...bump, factor: 0.5, heightSpace: 'world' as const } }] });
  assert.ok(a.json.extensionsUsed.includes('EXT_materials_bump'));
  const [first, second] = a.json.materials.map((m: any) => m.extensions.EXT_materials_bump);
  assert.equal(first.bumpFactor, -0.02);
  assert.equal(first.heightSpace, undefined);
  assert.notEqual(first.bumpTexture.index, undefined);
  assert.equal(second.heightSpace, 'world');
});

/** For every field of MaterialDesc: a material, and the change of that field alone. */
const FIELDS: Record<Exclude<keyof MaterialDesc, keyof typeof UNWRITTEN | 'name'>, readonly [MaterialDesc, MaterialDesc]> = {
  color: [{}, { color: '#ff0000' }], alpha: [{ alphaMode: 'blend' }, { alpha: 0.5 }], emissive: [{}, { emissive: [1, 0, 0] }],
  roughness: [{}, { roughness: 0.2 }], metallic: [{}, { metallic: 0.7 }], normalScale: [{ normalTexture: 1 }, { normalScale: 0.5 }],
  occlusionStrength: [{ ormTexture: 2 }, { occlusionStrength: 0.5 }], alphaMode: [{}, { alphaMode: 'blend' }],
  volumeFade: [{}, { volumeFade: true }], alphaCutoff: [{ alphaMode: 'mask' }, { alphaCutoff: 0.25 }], doubleSided: [{}, { doubleSided: true }],
  hook: [{}, { hook: 'h' }], shader: [{}, { shader: 's' }], unlit: [{}, { unlit: true }], specular: [{}, { specular: { strength: 0.5 } }],
  ior: [{}, { ior: 1.4 }], clearcoat: [{}, { clearcoat: { strength: 1 } }], sheen: [{}, { sheen: { color: [1, 1, 1] } }],
  anisotropy: [{}, { anisotropy: { strength: 0.5 } }], iridescence: [{}, { iridescence: { strength: 1 } }],
  diffuseRoughness: [{}, { diffuseRoughness: { roughness: 0.5 } }], impostor: [{}, { impostor: { grid: 8 } }],
  glass: [{}, { glass: { transmission: 1 } }], fog: [{}, { fog: false }], colorTexture: [{}, { colorTexture: 0 }],
  normalTexture: [{}, { normalTexture: 1 }], ormTexture: [{}, { ormTexture: 2 }], emissiveTexture: [{}, { emissiveTexture: 0 }],
  wrap: [{ colorTexture: 0 }, { wrap: 'clamp' }], sampler: [{ colorTexture: 0 }, { sampler: { magFilter: 'nearest' } }],
  uvScaleOffset: [{ colorTexture: 0 }, { uvScaleOffset: [2, 2, 0, 0] }], colorUv: [{ colorTexture: 0 }, { colorUv: [2, 0, 0, 2, 0, 0] }],
  normalUv: [{ normalTexture: 1 }, { normalUv: [2, 0, 0, 2, 0, 0] }], ormUv: [{ ormTexture: 2 }, { ormUv: [2, 0, 0, 2, 0, 0] }],
  emissiveUv: [{ emissiveTexture: 0 }, { emissiveUv: [2, 0, 0, 2, 0, 0] }], occlusion: [{}, { occlusion: { texture: 2 } }],
  bump: [{}, { bump: { texture: 2, factor: 0.1 } }], alphaToCoverage: [{ alphaMode: 'mask' }, { alphaToCoverage: true }],
  alphaHash: [{ alphaMode: 'mask' }, { alphaHash: true }], depthBias: [{}, { depthBias: -4 }],
  depthTest: [{ alphaMode: 'blend' }, { depthTest: false }], depthWrite: [{ alphaMode: 'blend' }, { depthWrite: true }],
  secondaryUv: [{ normalTexture: 1 }, { secondaryUv: ['normal'] }], animatedUv: [{ colorTexture: 0 }, { animatedUv: ['color'] }],
};
/** Fields the file says nothing of on their own: why. */
const UNWRITTEN = {
  reactive: 'a mark for the engine\'s temporal resolve alone, named on the reference page',
  uvBaked: 'the UVs it describes are written as they are',
  hookParams: 'of a hook, which is listed', hookTextures: 'of a hook, which is listed',
} as const;

test('every field of MaterialDesc is written to the file or listed in losses', () => {
  const triangle = buildMesh({ name: 't', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2], uvs: [0, 0, 1, 0, 0, 1] });
  const texture = (name: string, usage: 'color' | 'normal' | 'orm') => ({ name, usage, image: { width: 4, height: 4, data: new Uint8Array(64).fill(128) } });
  const out = (material: MaterialDesc): { file: string; losses: string[] } => {
    const result = exportGltf({
      meshes: [{ ...triangle, secondaryUv: new Uint8Array(3 * 8) }], materials: [{ name: 'm', ...material }],
      textures: [texture('c', 'color'), texture('n', 'normal'), texture('o', 'orm')], nodes: [{ id: 'a', name: 'a', mesh: 0 }],
    }, { format: 'glb' });
    const { materials, samplers, textures } = readGlb(result.files[0]!.bytes).json;
    return { file: JSON.stringify([materials, samplers, textures]), losses: result.losses.map((l) => `${l.element}: ${l.detail}`) };
  };
  for (const [field, [base, change]] of Object.entries(FIELDS)) {
    const before = out(base), after = out({ ...base, ...change });
    assert.ok(after.file !== before.file || after.losses.some((l) => !before.losses.includes(l)), `${field} is dropped in silence`);
  }
});

test('the render states a file cannot hold are listed', () => {
  const triangle = buildMesh({ name: 't', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
  const lost = (material: MaterialDesc): string[] => exportGltf({ meshes: [triangle], materials: [{ name: 'm', ...material }], nodes: [{ id: 'a', name: 'a', mesh: 0 }] })
    .losses.map((l) => l.element.replace('material \'m\'.', ''));
  assert.deepEqual(lost({ depthBias: { constant: 2, slope: 1 } }), ['depthBias']);
  assert.deepEqual(lost({ alphaMode: 'blend', depthTest: false, depthWrite: true }), ['depthTest', 'depthWrite']);
  assert.deepEqual(lost({ alphaMode: 'mask', alphaToCoverage: true }), ['alphaToCoverage']);
  assert.deepEqual(lost({ alphaMode: 'mask', alphaHash: true }), ['alphaHash']);
  // What changes nothing drawn is no loss.
  assert.deepEqual(lost({ depthBias: { constant: 0 }, depthWrite: true }), []);
});

test('what glTF cannot keep of a lamp\'s size, a negative glow, an over-bright tint and shared copies is listed', () => {
  const wheel = {
    ...buildMesh({ name: 'wheel', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], indices: [0, 1, 2] }),
    placements: [{ position: [2, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], node: 0, instance: -1 }] as const,
  };
  const input = gltfInputFromContent({
    meshes: [wheel],
    materials: [{ name: 'm', emissive: [-1, 0.5, 0], glass: { transmission: 1, attenuationColor: [1.5, 1, 0.2], attenuationDistance: 1, thickness: 0.1 } }],
    lights: [{ kind: 'point', name: 'lamp', position: [0, 1, 0], range: 5, radius: 0.3 }],
  }, [{ mesh: 0, name: 'bare' }, { mesh: 0, name: 'placed', source: { node: 0, instance: -1 } }]);
  const out = exportGltf(input);
  const elements = out.losses.map((l) => l.element);
  for (const element of ["node 'bare'.placements", "light 'lamp'.radius", "material 'm'.emissive", "material 'm'.glass.attenuationColor"]) {
    assert.ok(elements.includes(element), `${element} in ${elements.join()}`);
  }
  assert.ok(!elements.includes("node 'placed'.placements"));
  const json = readGlb(out.files[0].bytes).json;
  assert.deepEqual(json.materials[0].extensions.KHR_materials_volume.attenuationColor.map((v: number) => Math.round(v * 10) / 10), [1, 1, 0.2]);
  assert.deepEqual(json.materials[0].emissiveFactor, [0, 0.5, 0]);
});
