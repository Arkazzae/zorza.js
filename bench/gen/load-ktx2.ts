import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { GENERATOR_VERSION, writeKtx2LoadScene } from './load-glb.ts';

const exec = promisify(execFile);
const KTX_VERSION = 'v4.4.2';
const KTX_RECIPE = 'uastc-rdo-1';
const KTX2_GLB = 'load-ktx2.glb';

export async function prepareKtx2LoadAsset(dir: string): Promise<string> {
  const version = `${GENERATOR_VERSION} ${KTX_RECIPE} ${KTX_VERSION}`;
  const file = join(dir, KTX2_GLB);
  const stamp = join(dir, 'ktx2-version.txt');
  if ((await readFile(stamp, 'utf8').catch(() => '')) === version && (await stat(file).catch(() => null))?.size) return KTX2_GLB;

  const encoder = process.env.KTX ?? 'ktx';
  const installed = await exec(encoder, ['--version']).catch(() => null);
  if (installed?.stdout.trim() !== `ktx version: ${KTX_VERSION}`) {
    throw new Error(`load:ktx2 requires KTX-Software ${KTX_VERSION}. Put ktx on PATH or set KTX to its path.`);
  }
  await mkdir(dir, { recursive: true });
  const temp = await mkdtemp(join(dir, '.encode-'));
  try {
    const png = join(temp, 'texture.png'), ktx = join(temp, 'texture.ktx2');
    const glb = join(temp, KTX2_GLB);
    await writeKtx2LoadScene(glb, async (bytes, texture) => {
      const srgb = texture === 'base';
      await writeFile(png, bytes);
      await exec(encoder, [
        'create', '--format', srgb ? 'R8G8B8_SRGB' : 'R8G8B8_UNORM',
        '--assign-tf', srgb ? 'srgb' : 'linear', '--assign-primaries', srgb ? 'bt709' : 'none',
        '--generate-mipmap', '--encode', 'uastc', '--uastc-quality', '2',
        '--uastc-rdo', '--uastc-rdo-l', '0.5', '--zstd', '9', '--threads', '1',
        png, ktx,
      ]);
      await exec(encoder, ['validate', '--gltf-basisu', ktx]);
      return readFile(ktx);
    });
    await rename(glb, file);
    await writeFile(stamp, version);
  } finally { await rm(temp, { recursive: true, force: true }); }
  return KTX2_GLB;
}

export async function prepareKtx2Decoders(vendor: string, output: string, engines: readonly string[]): Promise<void> {
  const root = join(output, 'bench', 'decoders');
  const sources = join(vendor, 'node_modules');
  if (engines.some(engine => engine.startsWith('three-') || engine.startsWith('playcanvas-'))) {
    await cp(join(sources, 'three', 'examples', 'jsm', 'libs', 'basis'), join(root, 'basis'), { recursive: true });
  }
  if (engines.some(engine => engine.startsWith('babylon-'))) {
    const destination = join(root, 'babylon');
    await mkdir(destination, { recursive: true });
    try {
      await cp(join(sources, '@babylonjs', 'ktx2decoder', 'wasm'), destination, { recursive: true });
      await copyFile(join(sources, 'babylonjs-ktx2decoder', 'babylon.ktx2Decoder.js'), join(destination, 'babylon.ktx2Decoder.js'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      throw new Error('local Babylon.js KTX2 decoder missing. Run sh bench/fetch-vendors.sh.');
    }
  }
}
