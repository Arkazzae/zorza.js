import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMesh, openPack } from '../../src/index.ts';
import { albedo, elevation, ridge, side, textureSize } from '../../examples/terrain-check/ridge.ts';
import { encodePng } from '../../tools/bench/png.ts';
import { writePack } from '../../tools/pack/writer.ts';
import { rewriteSpecifiers, stripFile } from '../../tools/build.ts';
import { bakeGrid } from '../gi/bake.ts';
import { buildClusterLod } from '../cluster-lod/builder.ts';
import { digest, fingerprint } from '../cluster-lod/inputs.ts';
import { encodeClusterLodArchive } from '../cluster-lod/offline.ts';
import { options, packedRidge, packRidge } from '../cluster-lod/prepare.ts';
import { encodeRaw, type Asset, type Manifest } from './assets.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

export function probeSource(src: ReturnType<typeof ridge>) {
  return {
    size: [4, 3, 4], bounds: { min: [-12, 0, -12], max: [12, 8, 12] }, maxRayDistance: 28, raysPerProbe: 32,
    lights: [{ kind: 'directional', direction: [0.75, -0.65, -0.4], intensity: 3.2 }],
    meshes: [{ positions: src.positions, indices: src.indices, albedo: [0.25, 0.3, 0.16] }],
  } as const;
}

export function mip(pixels: Uint8Array, size: number) {
  const rgba = new Uint8Array(size * size * 4), step = textureSize / size;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let j = 0; j < step; j++) for (let i = 0; i < step; i++) {
        sum += pixels[4 * ((y * step + j) * textureSize + x * step + i) + c];
      }
      rgba[(y * size + x) * 4 + c] = Math.round(sum / (step * step));
    }
  }
  return new Uint8Array(encodePng({ width: size, height: size, rgba }));
}

// Reuse the stock packer's geometry. Only the image and material change between the two quality levels.
export async function withAlbedo(base: Awaited<ReturnType<typeof openPack>>, image: Uint8Array, size: number) {
  const sections = await Promise.all(base.toc.sections.map(async ({ name, kind }, i) =>
    ({ name, kind, bytes: await base.section(i), compressible: true })));
  const section = sections.length;
  sections.push({ name: 'image/ridge/moss', kind: 'image', bytes: image, compressible: false });
  const sampler = { addressModeU: 'repeat', addressModeV: 'repeat', minFilter: 'linear',
    magFilter: 'linear', mipmapFilter: 'linear', mipmaps: true } as const;
  return writePack(sections, { ...base.toc,
    materials: [{ ...base.toc.materials[0], metallicFactor: 0, roughnessFactor: 0.75,
      baseColorTexture: { texture: 0, texCoord: 0, sampler, transform: null } }],
    textures: [{ name: 'moss', width: size, height: size, section, hash: (await digest(image)).slice(0, 16),
      usages: ['baseColor'], colorSpace: 'srgb', mimeType: 'image/png' }],
  }, nodeCodecs);
}

async function prepare(root: string) {
  const out = join(root, 'bench/terrain');
  await mkdir(out, { recursive: true });
  const samples = elevation(), src = ridge(samples), source = await fingerprint(buildMesh(src));
  async function save(name: string, format: string, bytes: Uint8Array): Promise<Asset> {
    await writeFile(join(out, name), bytes);
    return { name, format, bytes: bytes.length, sha256: await digest(bytes), source };
  }
  const png = albedo(), base = await openPack(packRidge(src)), mesh = (await base.content()).meshes[0];
  const packed = packedRidge(src, mesh);
  const tiers = [];
  for (const size of [textureSize, textureSize / 4]) {
    const image = mip(png, size), pack = await withAlbedo(base, image, size);
    tiers.push({ size,
      image: await save('moss-' + size + '.png', 'sRGB RGBA8 PNG', image),
      pack: await save('ridge-' + size + '.bin', 'Zorza pack v1, static + sRGB PNG', pack.bytes),
      sections: pack.sections.map(s => ({ kind: s.kind, bytes: s.length, decoded: s.rawLength, codec: s.codec })),
    });
  }
  const grid = await bakeGrid(probeSource(src));
  const geometry = await save('ridge.raw', 'float32le position/normal/uv/tangent, u32le indices', encodeRaw(src));
  const gi = await save('ridge.zgib', 'ZGIB v1, linear E/pi and visibility', grid.bytes);
  const hierarchy = await save('ridge.clusterlod', 'd1476870 audit archive', encodeClusterLodArchive(packed, buildClusterLod(packed, options)));
  const heights = new Int16Array(samples.buffer);
  const manifest: Manifest = { source, packed: await fingerprint(mesh), giFingerprint: grid.sourceHash,
    samples: await save('ridge.i16', 'i16le millimetres', samples), geometry, gi, hierarchy, tiers };
  const info = {
    licence: 'MIT, Zorza.js contributors', generator: 'examples/terrain-check/ridge.ts@1',
    generatorSha256: await digest(await readFile(new URL('../../examples/terrain-check/ridge.ts', import.meta.url))),
    units: 'metres, +Y up, camera toward -Z', size: [side + 1, side + 1],
    heightMetres: [Math.min(...heights) / 1000, Math.max(...heights) / 1000],
    uv: '+U along +X, +V along +Z, repeat, row 0 at V=0', ...manifest,
  };
  await writeFile(join(out, 'manifest.json'), JSON.stringify(info, null, 2));
  for (const name of ['page', 'assets', 'load', '../gi/bake', '../cluster-lod/inputs', '../cluster-lod/full-cut', '../cluster-lod/archive', '../cluster-lod/geometry']) {
    const path = new URL('./' + name + '.ts', import.meta.url);
    const target = join(out, name + '.js');
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, rewriteSpecifiers(stripFile(await readFile(path, 'utf8'), path.pathname)));
  }
  await writeFile(join(out, 'index.html'), await readFile(new URL('./index.html', import.meta.url)));
  console.log(info);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await prepare(process.argv[2] ?? '.shots/terrain-dist');
