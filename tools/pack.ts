// Pack builder CLI (ARCHITECTURE.md §8, §9).
//
//   node tools/pack.ts <a.glb> [--node <name>|#<index> …] [--attribute <name> …] [--impostor <grid>x<tile>[:hemisphere]] [--texture-variant <image>=<file.ktx2> …] [b.glb …] --out <file.bin>
//                      [--stats] [--order priority|input] [--no-node-animation] [--compress bc|astc|etc2 …] [--astc-block <w>x<h>]
//                      [--no-image-fallback] [--threads <n>] [--budget-bytes <n>] [--budget-steps <n>] [--library <pack.bin>]
//   node tools/pack.ts --out-dir <dir> --group <name> <a.glb …> [--group <name> <b.glb …> …] [--stats] [--compress bc|astc|etc2 …]
//   node tools/pack.ts --inspect <file.bin>
//
// --no-node-animation packs models whose clips move plain nodes (wheels, an arm) at
// their rest pose as static geometry, for use as scenery; by default they become
// one skinned mesh that the clips animate.
//
// --node selects a node of the input before it (a door's hinge, an empty camera
// mount) by its unique name, or by its glTF node index written #<index>, so the
// game can pose and query it per placement (PackInput.nodes, TocModel.nodes).
//
// --attribute keeps an application vertex attribute of the input before it: --attribute bend keeps every
// primitive's glTF attribute _bend beside its vertices (float32, or the format after a colon: bend:unorm8x4), which shader hooks and materials read by
// name (PackInput.attributes, TocMesh.attributes). Other application attributes are ignored with a warning.
// --impostor bakes the input before it as an impostor for its distant level (PackInput.impostor,
// TocModel.impostor): --impostor 8x64 draws it from 8 × 8 directions over the sphere into tiles of 64
// texels, --impostor 8x64:hemisphere from directions above its horizon only.
//
// --compress bc stores BC7 and BC5 copies of each PNG texture beside its image, mip chains included
// (TocTexture.variants); a device that samples them loads them in place of the image and keeps them
// compressed in GPU memory. --compress astc stores ASTC copies in the footprint --astc-block gives (4x4 by
// default; an image not whole blocks of it takes 4x4, and the packer says so), --compress etc2 ETC2 RGB8 for
// an opaque image, RGBA8 otherwise, and EAC RG11 for a normal map: the formats phones sample. Each family is
// asked for by its own --compress. The encoding runs on --threads worker threads (the machine's threads by
// default; tools/pack/encode-threads.ts), with the same bytes for any number. --texture-variant gives such a copy pre-encoded, for an image of the input
// before it (by glTF image name, or #<index>): a KTX2 file of BC7 or BC5, ETC2 RGB8 or RGBA8, EAC RG11 or
// ASTC LDR levels, stored as given in place of the one --compress would make (an ASTC normal map is taken
// when its level 0 holds the PNG image's X and Y in R and G, since the file does not say which channels hold
// them). --no-image-fallback then leaves
// out the image of a texture that got every copy its materials need, in every family the pack holds: a
// smaller pack, which a device without those formats cannot load. A device downloads a pack whole, every
// family in it included: deliver one family per pack and pick its URL from engine.caps.
//
// --budget-bytes and --budget-steps replace the defaults of BuildOptions.budget for every input: the bytes of arrays
// and the steps of loops packing one file may cost beyond its own bytes (src/pack/glb.ts defaultBudget, the same
// defaults the library uses). A file past either is refused, naming what it asked for.
//
// --library names a pack whose textures the output shares: an image it holds in the same way (same uses, same block
// variants) is left out and read from it at run time (BuildOptions.library). Build both with the same --compress.
//
// --group splits the output into one pack per asset group (<dir>/<name>.bin),
// so a game can fetch them in priority order. Each pack is standalone, so an
// image shared by two groups is stored in both (reported as a warning).

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPack } from '../src/asset/pack-reader.ts';
import { buildPack } from '../src/pack/build.ts';
import type { PackResult, SectionOrder } from '../src/pack/build.ts';
import { positionStepProblem } from '../src/asset/position-grid.ts';
import { nodeCodecs } from './pack/node-codecs.ts';
import { formatBytes, formatStats, inspectPack } from '../src/pack/report.ts';
import { isAstcBlock, TEXTURE_COMPRESSION_NAMES, type TextureCompressionName } from '../src/pack/texture-variants.ts';
import { defaultThreads, encodeThreads } from './pack/encode-threads.ts';
import type { VolumeSidecarInput } from '../src/pack/volume-sidecar.ts';

const PACK_BUDGET_BYTES = 16 * 1024 * 1024;

export function packUsage(pack: string, inspect: string): string {
  return `usage:
  ${pack} <a.glb> [--node <name>|#<index> …] [--attribute <name> …] [--impostor <grid>x<tile>[:hemisphere]] [--texture-variant <image>=<file.ktx2> …] [b.glb …] --out <file.bin>
      [--stats] [--order priority|input] [--no-node-animation] [--compress bc|astc|etc2 …] [--astc-block <w>x<h>] [--no-image-fallback] [--no-toc-compression]
      [--threads <n>] [--budget-bytes <n>] [--budget-steps <n>] [--library <pack.bin>]
  ${pack} --out-dir <dir> --group <name> <a.glb …> [--group <name> <b.glb …> …] [--stats] [--order priority|input] [--no-node-animation]
      [--compress bc|astc|etc2 …] [--astc-block <w>x<h>] [--no-image-fallback] [--no-toc-compression] [--threads <n>] [--budget-bytes <n>] [--budget-steps <n>]
  ${inspect} <file.bin>
  --scene <index> selects a scene of the preceding input (zero-based)
  --authored keeps its node hierarchy, cameras, lights and visibility
  --shared-geometry keeps a mesh that several copies show once, with a placement for each
  --position-step <metres> (or 1/2048) rounds the positions of the input before it to a grid that meshes share
  --extra <key> keeps a scalar scene or node tag with --authored (repeatable)
  --node selects a node of the input before it, by unique name or #<glTF node index>
  --attribute keeps the glTF vertex attribute _<name> of the input before it, as the mesh attribute <name>
  --impostor bakes the input before it as an impostor: <grid>x<tile> directions and texels, :hemisphere for above only
  --volume <name>:<width>x<height>x<depth>[:raw|deflate-raw]=<file> attaches an R8 grid to the input before it
  --compress bc stores BC7 and BC5 copies of PNG textures, astc ASTC copies (--astc-block 4x4 to 12x12, default 4x4),
      etc2 ETC2 and EAC copies; --texture-variant gives one pre-encoded (KTX2: BC7, BC5, ETC2, EAC RG11 or ASTC) for an
      image of the input before it, by name or #<glTF image index>; --no-image-fallback leaves out images they fully replace
  --library leaves out the images this pack already holds in the same way; load with content({ library })
  --threads encodes on n threads (default: the machine's), with the same bytes for any n
  --budget-bytes and --budget-steps set what packing each input may cost (bytes of arrays, steps of loops) in place of
      the defaults, which grow with the input's size`;
}

/**
 * An input file, the nodes selected in it (--node after it), the vertex attributes it keeps (--attribute) and the
 * variants given for its images (--texture-variant).
 */
interface InputFile {
  path: string;
  scene?: number;
  authored?: boolean;
  sharedGeometry?: boolean;
  positionStep?: number;
  extras?: string[];
  nodes: (string | number)[];
  attributes: string[];
  impostor?: { grid: number; tile: number; kind: 'sphere' | 'hemisphere' };
  variants: { image: string | number; path: string }[];
  volumes: (Omit<VolumeSidecarInput, 'bytes' | 'file'> & { path: string })[];
}

interface Group {
  name: string;
  files: InputFile[];
}

/** A --node or --texture-variant image value: #<digits> is a glTF index, anything else a name. */
function nodeSelector(v: string): string | number {
  return /^#\d+$/.test(v) ? Number(v.slice(1)) : v;
}

async function main(argv: string[], help: string): Promise<number> {
  const loose: InputFile[] = [];
  let lastInput: InputFile | null = null;
  const groups: Group[] = [];
  let out: string | null = null;
  let outDir: string | null = null;
  let inspect: string | null = null;
  let stats = false;
  let nodeAnimation = true;
  let order: SectionOrder = 'priority';
  const compress: TextureCompressionName[] = [];
  let astcBlock: [number, number] | null = null;
  let threads = defaultThreads();
  let imageFallback = true;
  let libraryPath: string | null = null;
  let compressToc = true;
  const budget: { bytes?: number; steps?: number } = {};
  const usage = (msg: string): number => {
    console.error(`pack: ${msg}\n${help}`);
    return 2;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') out = argv[++i] ?? null;
    else if (a === '--out-dir') outDir = argv[++i] ?? null;
    else if (a === '--inspect') inspect = argv[++i] ?? null;
    else if (a === '--stats') stats = true;
    else if (a === '--library') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) return usage(`--library needs a pack file, got ${v}`);
      libraryPath = v;
    }
    else if (a === '--no-node-animation') nodeAnimation = false;
    else if (a === '--no-image-fallback') imageFallback = false;
    else if (a === '--no-toc-compression') compressToc = false;
    else if (a === '--budget-bytes' || a === '--budget-steps') {
      const v = argv[++i];
      if (v === undefined || !/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) return usage(`${a} needs a whole number, got ${v}`);
      budget[a === '--budget-bytes' ? 'bytes' : 'steps'] = Number(v);
    }
    else if (a === '--compress') {
      const v = argv[++i];
      if (!TEXTURE_COMPRESSION_NAMES.includes(v as TextureCompressionName)) return usage(`--compress must be bc, astc or etc2, got ${v}`);
      if (!compress.includes(v as TextureCompressionName)) compress.push(v as TextureCompressionName);
    } else if (a === '--astc-block') {
      const v = argv[++i], m = v === undefined ? null : /^(\d+)x(\d+)$/.exec(v);
      if (m === null || !isAstcBlock([Number(m[1]), Number(m[2])])) {
        return usage(`--astc-block must be an ASTC footprint (4x4, 5x4, 5x5, 6x5, 6x6, 8x5, 8x6, 8x8, 10x5, 10x6, 10x8, 10x10, 12x10 or 12x12), got ${v}`);
      }
      astcBlock = [Number(m[1]), Number(m[2])];
    } else if (a === '--threads') {
      const v = argv[++i];
      if (v === undefined || !/^[1-9]\d*$/.test(v)) return usage(`--threads must be a whole number from 1, got ${v}`);
      threads = Number(v);
    }
    else if (a === '--scene' || a === '--authored' || a === '--extra' || a === '--shared-geometry' || a === '--position-step') {
      if (lastInput === null) return usage(`${a} comes before any input`);
      if (a === '--authored') lastInput.authored = true;
      else if (a === '--shared-geometry') lastInput.sharedGeometry = true;
      else if (a === '--position-step') {
        // Metres, or a fraction such as 1/2048.
        const v = argv[++i], m = v === undefined ? null : /^(\d*\.?\d+)(?:\/(\d+))?$/.exec(v);
        const step = m === null ? NaN : Number(m[1]) / Number(m[2] ?? 1);
        const problem = positionStepProblem(step);
        if (problem !== null) return usage(`--position-step needs metres or a fraction such as 1/2048, got ${v}: ${problem}`);
        if (lastInput.positionStep !== undefined) return usage('only one --position-step per input');
        lastInput.positionStep = step;
      }
      else if (a === '--scene') {
        const v = argv[++i];
        if (v === undefined || !/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) return usage('--scene needs a non-negative integer');
        if (lastInput.scene !== undefined) return usage('only one --scene per input');
        lastInput.scene = Number(v);
      } else {
        const key = argv[++i];
        if (!key || key.startsWith('--')) return usage('--extra needs a key');
        (lastInput.extras ??= []).push(key);
      }
    } else if (a === '--node') {
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('--')) return usage(`--node needs a node name or #<index>, got ${v}`);
      if (lastInput === null) return usage(`--node ${v} comes before any input; put it after the .glb it selects in`);
      lastInput.nodes.push(nodeSelector(v));
    } else if (a === '--attribute') {
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('--')) return usage(`--attribute needs an attribute name (bend for the glTF attribute _bend), got ${v}`);
      if (lastInput === null) return usage(`--attribute ${v} comes before any input; put it after the .glb whose attribute it keeps`);
      lastInput.attributes.push(v.startsWith('_') ? v.slice(1) : v);
    } else if (a === '--impostor') {
      const v = argv[++i];
      const m = v === undefined ? null : /^(\d+)x(\d+)(?::(sphere|hemisphere))?$/.exec(v);
      if (m === null) return usage(`--impostor needs <grid>x<tile>[:hemisphere], such as 8x64, got ${v}`);
      if (lastInput === null) return usage(`--impostor ${v} comes before any input; put it after the .glb it bakes`);
      lastInput.impostor = { grid: Number(m[1]), tile: Number(m[2]), kind: m[3] === 'hemisphere' ? 'hemisphere' : 'sphere' };
    } else if (a === '--texture-variant') {
      const v = argv[++i], eq = v === undefined ? -1 : v.indexOf('=');
      if (v === undefined || eq <= 0 || eq === v.length - 1) return usage(`--texture-variant needs <image>=<file.ktx2>, got ${v}`);
      if (lastInput === null) return usage(`--texture-variant ${v} comes before any input; put it after the .glb whose image it is`);
      lastInput.variants.push({ image: nodeSelector(v.slice(0, eq)), path: v.slice(eq + 1) });
    } else if (a === '--volume') {
      const v = argv[++i];
      const m = v === undefined ? null : /^([\w.-]+):(\d+)x(\d+)x(\d+)(?::(raw|deflate-raw))?=(.+)$/.exec(v);
      if (m === null) return usage(`--volume needs <name>:<width>x<height>x<depth>[:raw|deflate-raw]=<file>, got ${v}`);
      if (lastInput === null) return usage('--volume goes after the .glb to which it is attached');
      lastInput.volumes.push({ name: m[1], width: Number(m[2]), height: Number(m[3]), depth: Number(m[4]),
        codec: m[5] as VolumeSidecarInput['codec'], path: m[6] });
    } else if (a === '--order') {
      const v = argv[++i];
      if (v !== 'priority' && v !== 'input') return usage(`--order must be priority or input, got ${v}`);
      order = v;
    } else if (a === '--group') {
      const name = argv[++i];
      if (!name || name.startsWith('--') || !/^[\w.-]+$/.test(name)) return usage(`--group needs a file-safe name, got ${name}`);
      if (groups.some((g) => g.name === name)) return usage(`group '${name}' given twice`);
      groups.push({ name, files: [] });
      // A --node right after --group would select in the previous group's last input.
      lastInput = null;
    } else if (a === '--help' || a === '-h') {
      console.log(help);
      return 0;
    } else if (a.startsWith('--')) return usage(`unknown option ${a}`);
    else {
      lastInput = { path: a, nodes: [], attributes: [], variants: [], volumes: [] };
      if (groups.length > 0) groups[groups.length - 1].files.push(lastInput);
      else loose.push(lastInput);
    }
  }

  const given = [...loose, ...groups.flatMap((g) => g.files)].some((f) => f.variants.length > 0);
  if (!imageFallback && compress.length === 0 && !given) {
    return usage('--no-image-fallback needs --compress or --texture-variant: without variants every texture keeps its image');
  }
  if (inspect !== null) {
    if (loose.length > 0 || groups.length > 0 || out !== null || outDir !== null) return usage('--inspect takes one pack file and nothing else');
    console.log(await inspectPack(new Uint8Array(readFileSync(inspect)), inspect));
    return 0;
  }

  const jobs: { path: string; files: InputFile[] }[] = [];
  if (groups.length > 0) {
    if (loose.length > 0) return usage(`inputs before the first --group: ${loose.map((f) => f.path).join(' ')}`);
    if (outDir === null || out !== null) return usage('--group needs --out-dir (and no --out)');
    for (const g of groups) {
      if (g.files.length === 0) return usage(`group '${g.name}' has no inputs`);
      jobs.push({ path: join(outDir, `${g.name}.bin`), files: g.files });
    }
  } else {
    if (loose.length === 0 || out === null || outDir !== null) return usage('give inputs and --out <file.bin>');
    jobs.push({ path: out, files: loose });
  }

  const library = libraryPath === null ? undefined
    : { name: basename(libraryPath), toc: (await openPack(new Uint8Array(readFileSync(libraryPath)))).toc };
  const results: { path: string; result: PackResult }[] = [];
  // Workers start only when a pack has enough texels to encode, and stop once the packs are written.
  const encoder = encodeThreads(threads);
  try {
    for (const job of jobs) {
      // Basenames only: the pack must not depend on where the inputs live.
      const result = buildPack(
        job.files.map((f) => ({
          file: basename(f.path), bytes: new Uint8Array(readFileSync(f.path)), ...(f.nodes.length > 0 ? { nodes: f.nodes } : {}),
          ...(f.scene !== undefined ? { scene: f.scene } : {}),
          ...(f.authored ? { authored: true } : {}),
          ...(f.sharedGeometry ? { sharedGeometry: true } : {}),
          ...(f.positionStep === undefined ? {} : { positionStep: f.positionStep }),
          ...(f.extras ? { extras: f.extras } : {}),
          ...(f.attributes.length > 0 ? { attributes: f.attributes } : {}),
          ...(f.impostor ? { impostor: f.impostor } : {}),
          ...(f.variants.length > 0
            ? { textureVariants: f.variants.map((v) => ({ image: v.image, file: basename(v.path), bytes: new Uint8Array(readFileSync(v.path)) })) }
            : {}),
          ...(f.volumes.length > 0 ? { volumes: f.volumes.map(({ path, ...v }) => ({ ...v, file: basename(path), bytes: new Uint8Array(readFileSync(path)) })) } : {}),
        })),
        {
          order, nodeAnimation, ...(compressToc ? {} : { compressToc }), ...(compress.length > 0 ? { compress } : {}), ...(astcBlock === null ? {} : { astcBlock }),
          ...(imageFallback ? {} : { imageFallback }), codecs: nodeCodecs, encode: encoder.run,
          ...(Object.keys(budget).length > 0 ? { budget } : {}), ...(library === undefined ? {} : { library }),
        },
      );
      mkdirSync(dirname(job.path), { recursive: true });
      writeFileSync(job.path, result.bytes);
      results.push({ path: job.path, result });
    }
  } finally {
    await encoder.close();
  }

  const warnings: string[] = [];
  for (const { path, result } of results) {
    for (const w of result.warnings) warnings.push(w);
    if (result.bytes.length > PACK_BUDGET_BYTES) {
      warnings.push(`${path} is ${formatBytes(result.bytes.length)}, above the 16 MiB per-pack budget; split it with --group`);
    }
  }
  const seen = new Map<string, string>();
  for (const { path, result } of results) {
    for (const t of result.toc.textures) {
      if (t.library) continue;
      const first = seen.get(t.hash);
      if (first && first !== path) warnings.push(`image '${t.name}' is stored in both ${first} and ${path}`);
      else seen.set(t.hash, path);
    }
  }
  for (const w of warnings) console.warn(`warning: ${w}`);
  for (const { path, result } of results) {
    if (stats) {
      console.log(`== ${path}`);
      console.log(formatStats(result.stats));
    }
    console.log(`wrote ${path}: ${result.bytes.length} bytes (${formatBytes(result.bytes.length)}), ${result.toc.models.length} model(s)`);
  }
  return 0;
}

export async function runPackCli(argv: string[], help: string): Promise<number> {
  try {
    return await main(argv, help);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runPackCli(process.argv.slice(2), packUsage('node tools/pack.ts', 'node tools/pack.ts --inspect'));
}
