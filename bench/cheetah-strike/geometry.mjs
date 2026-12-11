import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const checkout = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: node bench/cheetah-strike/geometry.mjs <Cheetah Strike checkout>');
const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
const root = join(checkout, 'public/cs2/defaults/maps');
const newTotals = () => ({ primitives: 0, triangles: 0, positionEntries: 0 });
const triangleCount = (mode, count) => {
  if (mode === 4) return Math.floor(count / 3);
  if (mode === 5 || mode === 6) return Math.max(0, count - 2);
  return 0;
};

async function readGlb(file) {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const { size } = await handle.stat();
    const jsonLength = header.readUInt32LE(12);
    if (bytesRead !== 20 || header.toString('ascii', 0, 4) !== 'glTF' || header.readUInt32LE(4) !== 2
      || header.readUInt32LE(8) !== size || header.toString('ascii', 16, 20) !== 'JSON'
      || jsonLength > size - 20) throw new Error(`Invalid glTF 2.0 binary header in ${file}`);
    const json = Buffer.alloc(jsonLength);
    if ((await handle.read(json, 0, jsonLength, 20)).bytesRead !== jsonLength) throw new Error(`Truncated JSON in ${file}`);
    return { bytes: size, gltf: JSON.parse(json.toString('utf8')) };
  } finally {
    await handle.close();
  }
}

async function inspect(file) {
  const { bytes, gltf } = await readGlb(file);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const { nodes = [], meshes = [], materials = [], accessors = [] } = gltf;
  const referencedMeshes = new Set();
  const referencedMaterials = new Set();
  const drawUnits = { opaque: newTotals(), mask: newTotals(), blend: newTotals() };
  const opaqueTriangleCounts = [];
  let meshNodes = 0;
  let instancingNodes = 0;
  let explicitLodEntries = 0;
  const visit = index => {
    const node = nodes[index];
    explicitLodEntries += node.extensions?.MSFT_lod?.ids?.length ?? 0;
    if (node.mesh !== undefined) {
      meshNodes++;
      referencedMeshes.add(node.mesh);
      const instances = node.extensions?.EXT_mesh_gpu_instancing;
      if (instances) instancingNodes++;
      const repeats = instances ? accessors[Object.values(instances.attributes)[0]].count : 1;
      for (const primitive of meshes[node.mesh].primitives) {
        const material = materials[primitive.material];
        if (primitive.material !== undefined) referencedMaterials.add(primitive.material);
        const mode = (material?.alphaMode ?? 'OPAQUE').toLowerCase();
        if (!Object.hasOwn(drawUnits, mode)) throw new Error(`Unknown alpha mode ${mode}`);
        const positions = accessors[primitive.attributes.POSITION].count;
        const triangles = triangleCount(primitive.mode ?? 4, accessors[primitive.indices]?.count ?? positions);
        drawUnits[mode].primitives++;
        drawUnits[mode].triangles += triangles * repeats;
        drawUnits[mode].positionEntries += positions * repeats;
        if (mode === 'opaque') {
          opaqueTriangleCounts.push(triangles * repeats);
        }
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  for (const node of gltf.scenes[gltf.scene ?? 0].nodes ?? []) visit(node);
  opaqueTriangleCounts.sort((a, b) => b - a);
  return {
    bytes, sha256: hash.digest('hex'), meshNodes, uniqueMeshes: referencedMeshes.size,
    materials: referencedMaterials.size, drawUnits, largestOpaquePrimitive: opaqueTriangleCounts[0] ?? 0,
    topTenOpaquePrimitiveTriangles: opaqueTriangleCounts.slice(0, 10).reduce((sum, triangles) => sum + triangles, 0),
    instancingNodes, explicitLodEntries, extensionsUsed: gltf.extensionsUsed ?? [],
    meshoptBufferViews: (gltf.bufferViews ?? []).filter(view => view.extensions?.EXT_meshopt_compression).length,
  };
}

const maps = [];
for (const dir of (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  const mapRoot = join(root, dir.name);
  const files = await readdir(mapRoot);
  const components = {};
  for (const [component, file] of Object.entries({
    world: `${dir.name}.glb`, props: 'interactive.glb', sky: `${dir.name}_skybox.glb`,
  })) {
    components[component] = files.includes(file) ? await inspect(join(mapRoot, file)) : null;
  }
  maps.push({ map: dir.name, ...components });
}
if (!maps.some(map => map.world)) throw new Error('No exported world GLBs found');
process.stdout.write(JSON.stringify({
  source: { revision: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'), trackedFilesClean: !git('status', '--porcelain', '-uno') },
  scope: 'Default glTF scene, before visibility culling or custom material rewrites. Null means missing on disk.',
  maps,
}, null, 2) + '\n');
