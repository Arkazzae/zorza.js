// The GLB the quality suite assembles from a model that exists only as .gltf
// (bench/quality/glb-from-gltf.ts): every external buffer and image byte for
// byte in the BIN chunk, the rest of the JSON as the file has it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { glbFromGltf } from '../../bench/quality/glb-from-gltf.ts';
import { bufferViewBytes, parseGlb } from '../../tools/pack/glb.ts';

const BIN = Uint8Array.from({ length: 30 }, (_, i) => i * 7);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 9]);

function gltf(): Record<string, any> {
  return {
    asset: { version: '2.0' },
    buffers: [{ uri: 'Test%20Model.bin', byteLength: 24 }, { uri: 'second.bin', byteLength: 6 }],
    bufferViews: [{ buffer: 0, byteOffset: 4, byteLength: 20 }, { buffer: 1, byteLength: 6 }],
    images: [{ uri: 'base.png' }, { uri: 'photo.JPG', name: 'kept' }],
    materials: [{ name: 'm', extensions: { KHR_texture_transform: { rotation: 0.3 } } }],
  };
}

const files: Record<string, Uint8Array> = { 'Test Model.bin': BIN, 'second.bin': BIN.subarray(24), 'base.png': PNG, 'photo.JPG': JPG };

test('a .gltf with external buffers and images becomes one GLB holding the same bytes', () => {
  const read: string[] = [];
  const glb = parseGlb(glbFromGltf(JSON.stringify(gltf()), (uri) => { read.push(uri); return files[uri]; }), 'test.glb');
  assert.deepEqual(read, ['Test Model.bin', 'second.bin', 'base.png', 'photo.JPG']);
  assert.equal(glb.json.buffers.length, 1);
  assert.equal(glb.json.buffers[0].uri, undefined);
  // The buffer views see what they saw in their own buffers.
  assert.deepEqual(bufferViewBytes(glb, 0, 'view 0'), BIN.subarray(4, 24));
  assert.deepEqual(bufferViewBytes(glb, 1, 'view 1'), BIN.subarray(24, 30));
  // Images are buffer views now, with the MIME type of their extension; nothing else of them changes.
  const [a, b] = glb.json.images;
  assert.deepEqual([a.uri, a.mimeType, b.uri, b.mimeType, b.name], [undefined, 'image/png', undefined, 'image/jpeg', 'kept']);
  assert.deepEqual(bufferViewBytes(glb, a.bufferView, 'image 0'), PNG);
  assert.deepEqual(bufferViewBytes(glb, b.bufferView, 'image 1'), JPG);
  // Every view starts on a 4-byte boundary, as accessors need.
  for (const v of glb.json.bufferViews) assert.equal(v.byteOffset % 4, 0);
  assert.deepEqual(glb.json.materials, gltf().materials);
});

test('a .gltf that embeds data or points elsewhere is refused, not guessed at', () => {
  const embedded = gltf();
  embedded.buffers[0].uri = 'data:application/octet-stream;base64,AAAA';
  assert.throws(() => glbFromGltf(JSON.stringify(embedded), (uri) => files[uri]), /buffers\[0\]: only relative file URIs/);
  const remote = gltf();
  remote.images[1].uri = 'https://example.com/x.png';
  assert.throws(() => glbFromGltf(JSON.stringify(remote), (uri) => files[uri]), /images\[1\]: only relative file URIs/);
  const short = gltf();
  short.buffers[0].byteLength = 99;
  assert.throws(() => glbFromGltf(JSON.stringify(short), (uri) => files[uri]), /buffers\[0\] is 30 bytes, the file says 99/);
});
