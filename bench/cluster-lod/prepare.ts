import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMesh, openPack, type MeshDesc } from '../../src/index.ts';
import { albedo, elevation, ridge, side, textureSize } from '../../examples/terrain-check/ridge.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { rewriteSpecifiers, stripFile } from '../../tools/build.ts';
import { makePages } from './pages.ts';
import { buildClusterLod } from './builder.ts';
import { encodeClusterLodArchive } from './offline.ts';
import { digest, fingerprint, type FileInfo } from './inputs.ts';

export function packRidge(src: ReturnType<typeof ridge>) {
  // A single GLB with the same input streams, avoiding an alternate pack writer.
  const streams = [src.positions, src.normals, src.tangents, src.uvs, src.indices];
  let byteLength = 0;
  const bufferViews = streams.map(s => {
    const byteOffset = byteLength;
    byteLength += s.byteLength;
    return { buffer: 0, byteLength: s.byteLength, byteOffset };
  });
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  src.positions.forEach((value, i) => {
    min[i % 3] = Math.min(min[i % 3], value);
    max[i % 3] = Math.max(max[i % 3], value);
  });
  const accessors = streams.map((s, i) => ({
    ...(i === 0 ? { min, max } : {}),
    bufferView: i, componentType: i === 4 ? 5125 : 5126, count: s.length / [3, 3, 4, 2, 1][i],
    type: ['VEC3', 'VEC3', 'VEC4', 'VEC2', 'SCALAR'][i],
  }));
  const attributes = { POSITION: 0, NORMAL: 1, TANGENT: 2, TEXCOORD_0: 3 };
  const doc = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: src.name }],
    meshes: [{ primitives: [{ attributes, indices: 4, material: 0 }] }], materials: [{ name: 'shale' }],
    buffers: [{ byteLength }], bufferViews, accessors };
  const text = new TextEncoder().encode(JSON.stringify(doc)), size = (text.length + 3) & ~3;
  const bytes = new Uint8Array(28 + size + byteLength), data = new DataView(bytes.buffer);
  [0x46546c67, 2, bytes.length, size, 0x4e4f534a].forEach((value, i) => data.setUint32(i * 4, value, true));
  bytes.fill(32, 20, 20 + size);
  bytes.set(text, 20);
  data.setUint32(20 + size, byteLength, true);
  data.setUint32(24 + size, 0x004e4942, true);
  streams.forEach((s, i) => bytes.set(new Uint8Array(s.buffer, s.byteOffset, s.byteLength), 28 + size + bufferViews[i].byteOffset));
  return buildPack([{ file: 'ridge.glb', bytes }], { codecs: nodeCodecs }).bytes;
}

// The stock packer changes vertex order and optimises triangle order. Match every packed record and
// oriented triangle before transferring the authoring data into the pack's index domain for the audit.
export function packedRidge(src: ReturnType<typeof ridge>, packed: MeshDesc) {
  const raw = buildMesh(src);
  const count = src.positions.length / 3;
  if (packed.vertexCount !== count || raw.vertexCount !== count || packed.indexFormat !== 'uint16'
    || packed.indices.length !== src.indices.length * 2) throw Error('Unsupported split, weld, index format or topology');
  const key = (mesh: MeshDesc, i: number) => mesh.vertices.subarray(i * 24, i * 24 + 24).join();
  const records = new Map<string, number>();
  for (let i = 0; i < count; i++) records.set(key(raw, i), i);
  const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), uvs = new Float32Array(count * 2);
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const k = key(packed, i), j = records.get(k);
    if (j === undefined) throw Error('Unknown or repeated packed vertex');
    records.delete(k);
    order[i] = j;
    positions.set(src.positions.subarray(j * 3, j * 3 + 3), i * 3);
    normals.set(src.normals.subarray(j * 3, j * 3 + 3), i * 3);
    uvs.set(src.uvs.subarray(j * 2, j * 2 + 2), i * 2);
  }
  const indices = Uint32Array.from(new Uint16Array(packed.indices.buffer, packed.indices.byteOffset, src.indices.length));
  const triangles = new Set<number>();
  const id = (a: number, b: number, c: number) => (a * count + b) * count + c;
  const s = src.indices;
  for (let i = 0; i < s.length; i += 3) triangles.add(id(s[i], s[i + 1], s[i + 2]));
  for (let i = 0; i < indices.length; i += 3) {
    if (!triangles.delete(id(order[indices[i]], order[indices[i + 1]], order[indices[i + 2]]))) throw Error('Triangle changed');
  }
  return { positions, normals, uvs, indices, material: 0 };
}

export const options = { leafTriangles: 768, maxError: 0.31 };

async function prepare(root: string) {
  const out = join(root, 'bench/cluster-lod');
  await mkdir(out, { recursive: true });
  const files: Record<string, FileInfo> = {};
  async function save(name: string, bytes: Uint8Array) {
    files[name] = { bytes: bytes.length, sha256: await digest(bytes) };
    await writeFile(join(out, name), bytes);
  }
  const samples = elevation(), src = ridge(samples), rawSource = await fingerprint(buildMesh(src));
  const pack = packRidge(src);
  const content = await (await openPack(pack)).content();
  if (content.meshes.length !== 1) throw Error('Cannot reuse a single primitive after a mesh split');
  const packed = packedRidge(src, content.meshes[0]), source = await fingerprint(content.meshes[0]);
  const tree = buildClusterLod(packed, options);
  if (tree.fallbackReason) throw Error(tree.fallbackReason);
  await save('ridge.i16', samples);
  await save('ridge.bin', pack);
  await save('ridge.rgba', albedo());
  await save('ridge.clusterlod', encodeClusterLodArchive(packed, tree));
  const directory = await makePages(tree, source, async (id, bytes) => { await writeFile(join(out, 'detail-' + id + '.bin'), bytes); });
  await save('pages.json', new TextEncoder().encode(JSON.stringify(directory)));
  const heights = new Int16Array(samples.buffer);
  const manifest = {
    revision: 'examples/terrain-check/ridge.ts@1', licence: 'MIT · Zorza.js contributors', pilot: 'd1476870',
    units: 'metres, +Y up, camera toward -Z', grid: [side + 1, side + 1], elevation: 'i16le millimetres',
    heightMetres: [Math.min(...heights) / 1000, Math.max(...heights) / 1000],
    baseColor: [textureSize, textureSize, 'sRGB RGBA8, +U along +X, +V along +Z, repeat, row 0 at V=0'],
    source, rawSource, files, options, triangles: src.indices.length / 3, nodes: tree.nodes.length,
  };
  await writeFile(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
  for (const name of ['page', 'pages', 'project', 'paged', 'selector', 'full-cut', 'geometry', 'archive', 'inputs', 'ranges', 'track']) {
    const path = new URL('./' + name + '.ts', import.meta.url);
    const js = rewriteSpecifiers(stripFile(await readFile(path, 'utf8'), path.pathname));
    await writeFile(join(out, name + '.js'), js);
  }
  await writeFile(join(out, 'index.html'), await readFile(new URL('./index.html', import.meta.url)));
  console.log(manifest);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await prepare(process.argv[2] ?? 'dist');
