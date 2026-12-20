import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPack, GlbError, glbFromGltf, type GltfOptions } from '../../src/pack/index.ts';
import { bufferViewBytes, parseGlb } from '../../src/pack/glb.ts';
import { decodePercentBytes } from '../../src/pack/gltf.ts';
import { textureGlb } from './texture-glb.ts';

const json = (fields: object = {}) => JSON.stringify({ asset: { version: '2.0' }, ...fields });
const buffer = (uri: string, byteLength = 1) => ({ uri, byteLength });
const single = (uri: string, length = 1) => json({ buffers: [buffer(uri, length)] });

test('JSON glTF with relative and embedded resources packs like the original textured GLB', async () => {
  const original = textureGlb();
  const model = parseGlb(original, 'tri.glb');
  const sidecar = bufferViewBytes(model, model.json.images[0].bufferView, 'colour');
  const embedded = bufferViewBytes(model, model.json.images[1].bufferView, 'data');
  model.json.buffers[0].uri = '../mesh%201.bin';
  model.json.images[0] = { name: 'colour', uri: './maps/c%20o.PNG?v=1' };
  model.json.images[1] = { name: 'data', uri: 'data:image/png;base64,' + Buffer.from(embedded).toString('base64') };
  const files = new Map([['../mesh%201.bin', model.buffers[0]], ['./maps/c%20o.PNG?v=1', sidecar]]);
  const requested: string[] = [];
  const converted = await glbFromGltf(JSON.stringify(model.json), {
    async resolve(uri) {
      requested.push(uri);
      return files.get(uri)!;
    },
  });
  assert.deepEqual(requested, [...files.keys()]);
  const { images } = parseGlb(converted, 'tri.glb').json;
  assert.ok(images.every((i: any) => i.uri === undefined && i.mimeType === 'image/png'));
  const pack = (bytes: Uint8Array) => buildPack([{ file: 'tri.glb', bytes }]).bytes;
  assert.deepEqual(pack(converted), pack(original));
});

test('each resource begins on a four-byte boundary and retains its own bytes', async () => {
  const scratch = new Uint8Array(4);
  const bytes = await glbFromGltf(json({
    buffers: [buffer('a', 3), buffer('b', 2)],
    bufferViews: [{ buffer: 0, byteLength: 3 }, { buffer: 1, byteOffset: 1, byteLength: 1 }],
    images: [{ uri: 'data:image/webp,%ff%00+' }, { uri: 'a.ktx2' }, { uri: 'b', mimeType: 'image/jpeg' }],
    extras: { title: 'Żółć' },
  }), {
    resolve(uri) { return scratch.fill(uri === 'a' ? 1 : uri === 'b' ? 2 : 3).subarray(1); },
  });
  scratch.fill(0);
  assert.equal(bytes.length % 4, 0);
  assert.equal(new DataView(bytes.buffer).getUint32(8, true), bytes.length);
  const glb = parseGlb(bytes, 'a.glb');
  assert.equal(glb.json.extras.title, 'Żółć');
  assert.deepEqual(glb.json.buffers, [{ byteLength: 19 }]);
  assert.deepEqual([...glb.buffers[0]], [1, 1, 1, 0, 2, 2, 0, 0, 255, 0, 43, 0, 3, 3, 3, 0, 2, 2, 2]);
  assert.equal(bytes.at(-1), 0);
  assert.deepEqual([...bufferViewBytes(glb, 1, 'second')], [2]);
  assert.deepEqual(glb.json.images, [
    { bufferView: 2, mimeType: 'image/webp' }, { bufferView: 3, mimeType: 'image/ktx2' }, { bufferView: 4, mimeType: 'image/jpeg' },
  ]);
});

test('JSON-only assets omit the BIN chunk and inline-only files need no resolver', async () => {
  const bytes = await glbFromGltf(json());
  assert.equal(new DataView(bytes.buffer).getUint32(12, true) + 20, bytes.length);
  assert.deepEqual(parseGlb(bytes, 'scene.glb').buffers, []);
  const data = await glbFromGltf(single('DATA:application/octet-stream;BASE64,%2Fw%3D%3D'), { maxBytes: 1 });
  assert.deepEqual([...parseGlb(data, 'a.glb').buffers[0]], [255]);
  const image = await glbFromGltf(json({ images: [{ uri: 'data:image/jpeg;base64,AQI=' }] }));
  assert.deepEqual([...parseGlb(image, 'image.glb').buffers[0]], [1, 2]);
});

test('meshopt placeholders stay separate from the relocated compressed source', async () => {
  for (const name of ['EXT_meshopt_compression', 'KHR_meshopt_compression']) {
    const bytes = await glbFromGltf(json({
      buffers: [{ byteLength: 12 }, buffer('data:,A'), buffer('data:,BC', 2)],
      extensionsRequired: [name],
      bufferViews: [{ buffer: 0, byteLength: 12, extensions: { [name]: { buffer: 2, byteOffset: 1, byteLength: 1 } } }],
    }));
    const glb = parseGlb(bytes, 'compressed.glb'), view = glb.json.bufferViews[0];
    assert.equal(view.buffer, 1);
    assert.ok(glb.fallback?.has(1));
    assert.deepEqual(view.extensions[name], { buffer: 0, byteOffset: 5, byteLength: 1 });
    assert.equal(glb.buffers[0][5], 67);
  }
});

test('bad input and unsafe addresses are refused before any external read', async () => {
  let reads = 0;
  const options = { resolve: () => { reads++; return new Uint8Array(4); } };
  for (const uri of ['https://a.com', 'file:///path', 'blob:x', '//a', '/root', 'C:\\path', '%2F%2Fhost', '..\\x',
    '%00x', ' https://a.com', '%ZZ', '?q', '', 'http%3A//host', 'h\nttp://example.com']) {
    await assert.rejects(glbFromGltf(single(uri), options), GlbError);
  }
  for (const input of ['[', 'null', '{}', json({ buffers: {} }), json({ buffers: [null] }), json({ buffers: [{}] }),
    json({ buffers: [{ byteLength: 1 }] }), single('a', 0), single('b', 1.5), json({ images: [{ uri: 'image' }] }),
    json({ images: [{ uri: 'map.png', bufferView: 0 }] }), json({ images: [{ uri: 'map.png' }, { bufferView: 0, mimeType: 'image/png' }] }),
    json({ buffers: [buffer('a'), buffer('b')], bufferViews: [{ buffer: 0, byteOffset: 1, byteLength: 1 }] }),
    json({ buffers: [buffer('a')], bufferViews: [{ buffer: 0, byteLength: 1, extensions: { EXT_meshopt_compression: null } }] }),
    json({ buffers: [buffer('a')], bufferViews: [{ buffer: 1, byteLength: 1 }] })]) {
    await assert.rejects(glbFromGltf(input, options), GlbError);
  }
  assert.equal(reads, 0);
});

test('missing files, short results and invalid data URIs identify the failing resource', async () => {
  const input = single('missing.bin', 2);
  await assert.rejects(glbFromGltf(input), /buffers\[0\].*resolver.*missing.bin/);
  for (const resolve of [() => { throw new Error('missing'); }, async () => { throw new Error('missing'); }]) {
    await assert.rejects(glbFromGltf(input, { resolve }), /buffers\[0\].*missing.bin/);
  }
  for (const result of [new Uint8Array(1), undefined, 'garbage']) {
    await assert.rejects(glbFromGltf(input, { resolve: () => result as Uint8Array }), /buffers\[0\].*2 bytes/);
  }
  for (const uri of ['data:', 'data:,%fo', 'data:,%1', 'data:;base64,xx##', 'data:;base64,%%%']) {
    await assert.rejects(glbFromGltf(single(uri)), /buffers\[0\]/);
  }
  await assert.rejects(glbFromGltf(json({ images: [{ uri: 'data:image/png,' }] })), /images\[0\]/);
});

test('maxBytes bounds all decoded resources, including trailing bytes from a resolver', async () => {
  for (const maxBytes of [NaN, Infinity, -1, 0, 3.5, 2 ** 31 + 1]) {
    await assert.rejects(glbFromGltf(json(), { maxBytes }), /maxBytes/);
  }
  let reads = 0;
  const options = { maxBytes: 3, resolve: () => { reads++; return new Uint8Array(2); } };
  await assert.rejects(glbFromGltf(json({ buffers: [buffer('a', 2), buffer('b', 2)] }), options), /maxBytes/);
  assert.equal(reads, 0);
  const mixed = (uri: string) => json({ buffers: [buffer('a')], images: [{ uri, mimeType: 'image/png' }] });
  for (const uri of ['b.png', 'data:,XY', 'data:,%ff%ff', 'data:;base64,AQI=', 'data:;base64,' + 'A'.repeat(100)]) {
    await assert.rejects(glbFromGltf(mixed(uri), options), /images\[0\].*maxBytes/);
  }
  await glbFromGltf(mixed('data:;base64,AA=='), options);
});

test('percent-encoded chunks retain exactly the bytes charged to the shared budget', async () => {
  const parts = ['%00%fe%ff', 'a%20b', '%25XY'];
  let left = 9, retained = 0;
  for (const text of parts) {
    const chunk = decodePercentBytes(text, left, 'fixture');
    left -= chunk.byteLength;
    retained += chunk.buffer.byteLength;
  }
  assert.equal(left, 0);
  assert.equal(retained, 9);
  const input = json({ images: parts.map(text => ({ uri: 'data:image/png,' + text })) });
  await assert.rejects(glbFromGltf(input, { maxBytes: 8 }), /images\[2\].*maxBytes/);
  const glb = parseGlb(await glbFromGltf(input, { maxBytes: 9 }), 'percent.glb');
  assert.deepEqual([...glb.buffers[0]], [0, 254, 255, 0, 97, 32, 98, 0, 37, 88, 89]);
});

test('cancellation interrupts a pending resolver and prevents later requests', async () => {
  const controller = new AbortController();
  const signal = controller.signal, reason = new Error('cancelled');
  const requests: string[] = [];
  let lateReject!: (error: Error) => void;
  const options: GltfOptions = {
    signal,
    resolve(uri, current) {
      assert.equal(current, signal);
      requests.push(uri);
      return new Promise((_, reject) => { lateReject = reject; });
    },
  };
  const pending = glbFromGltf(json({ buffers: [buffer('a'), buffer('b')] }), options);
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  lateReject(new Error('late'));
  await assert.rejects(glbFromGltf(single('c'), options), error => error === reason);
  assert.deepEqual(requests, ['a']);
});

test('repeated URIs cost bytes on every occurrence, even if the resolver returns one shared view', async () => {
  for (const uri of ['repeat.png', 'data:image/png,%00%01', 'data:image/png;base64,AAE=']) {
    const input = json({ buffers: [buffer(uri, 2)], images: [{ uri }, { uri }] });
    const shared = Uint8Array.of(0, 1);
    const resolve = () => shared;
    await assert.rejects(glbFromGltf(input, { resolve, maxBytes: 5 }), /images\[1\].*maxBytes/);
    const bytes = await glbFromGltf(input, { resolve, maxBytes: 6 });
    // Six source bytes, plus two alignment gaps in the assembled BIN.
    assert.deepEqual([...parseGlb(bytes, 'repeated.glb').buffers[0]], [0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  }
});

test('parallel conversions copy a synchronous resolver view before another call can overwrite it', async () => {
  for (const signal of [undefined, new AbortController().signal]) {
    const scratch = Buffer.alloc(4);
    const resolve = (uri: string) => scratch.fill(uri === 'a' ? 1 : 2).subarray(1);
    const [a, b] = await Promise.all(['a', 'b'].map(uri => glbFromGltf(single(uri, 3), { signal, resolve })));
    assert.deepEqual([...parseGlb(a, 'a.glb').buffers[0]], [1, 1, 1]);
    assert.deepEqual([...parseGlb(b, 'b.glb').buffers[0]], [2, 2, 2]);
  }
});

test('local offsets cannot escape into a neighbouring buffer, including the compressed source', async () => {
  let reads = 0;
  const resolve = () => { reads++; return new Uint8Array(4); };
  const buffers = [buffer('first', 4), buffer('middle', 4), buffer('last', 4)];
  for (const byteOffset of [-1, 4, 0.5, '0', null, 2 ** 53]) {
    const span = { buffer: 1, byteOffset, byteLength: 1 };
    await assert.rejects(glbFromGltf(json({ buffers, bufferViews: [span] }), { resolve }), /bufferViews\[0\].*original buffer/);
    for (const name of ['EXT_meshopt_compression', 'KHR_meshopt_compression']) {
      const view = { buffer: 0, byteLength: 4, extensions: { [name]: span } };
      const input = json({ buffers, bufferViews: [view] });
      await assert.rejects(glbFromGltf(input, { resolve }), /extensions\..*meshopt_compression.*original buffer/);
    }
  }
  assert.equal(reads, 0);
});

test('geometry cannot borrow a view appended for an external or embedded image', async () => {
  let reads = 0;
  const resolve = () => { reads++; return Uint8Array.of(1, 2, 3, 4); };
  const buffers = [buffer('mesh.bin', 4)], bufferViews = [{ buffer: 0, byteLength: 4 }];
  const sparse = (indices: number, values: number) => ({
    sparse: { indices: { bufferView: indices }, values: { bufferView: values } },
  });
  const draco = (bufferView: number) => ({ primitives: [{ extensions: { KHR_draco_mesh_compression: { bufferView } } }] });
  for (const uri of ['texture.png', 'data:image/png;base64,AQIDBA==']) {
    const images = [{ uri }];
    const part = { buffers, bufferViews, images };
    const convert = (fields: object) => glbFromGltf(json({ ...part, ...fields }), { resolve });
    await assert.rejects(glbFromGltf(json({ images, accessors: [{ bufferView: 0 }] }), { resolve }), /accessors\[0\]\.bufferView/);
    await assert.rejects(convert({ accessors: [{ bufferView: 1 }] }), /accessors\[0\]\.bufferView/);
    await assert.rejects(convert({ accessors: [sparse(1, 0)] }), /sparse\.indices\.bufferView/);
    await assert.rejects(convert({ accessors: [sparse(0, 1)] }), /sparse\.values\.bufferView/);
    await assert.rejects(convert({ meshes: [draco(1)] }), /KHR_draco_mesh_compression\.bufferView/);
  }
  assert.equal(reads, 0);
  const bytes = await glbFromGltf(json({
    buffers, bufferViews, images: [{ uri: 'texture.png' }], accessors: [{ bufferView: 0 }, sparse(0, 0), {}], meshes: [draco(0)],
  }), { resolve });
  const result = parseGlb(bytes, 'views.glb').json;
  assert.equal(result.images[0].bufferView, 1);
  assert.equal(result.accessors[0].bufferView, 0);
  assert.equal(result.accessors[1].sparse.indices.bufferView, 0);
  assert.equal(result.accessors[2].bufferView, undefined);
  assert.equal(result.meshes[0].primitives[0].extensions.KHR_draco_mesh_compression.bufferView, 0);
});
