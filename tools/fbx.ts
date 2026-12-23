// `zorzajs fbx <in.fbx>`: converts a static FBX model to a binary glTF (.glb) and prints what was converted and every
// loss. Experimental. Exit codes: 0 converted, 1 unreadable or refused, 2 wrong usage.
//
//   node tools/fbx.ts <in.fbx> [--out <out.glb>] [--force] [--strict] [--textures <dir>] [--json] [--max-bytes <n>]
//
// The file is untrusted: it names texture files, and those are read from one folder and below it only.

import { closeSync, openSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toGlb } from './fbx/scene.ts';
import { FBX_DEFAULT_LIMITS, importFbx, type FbxConverted, type FbxMissing } from './fbx/convert.ts';

const usage = `usage:
  zorzajs fbx <in.fbx> [--out <out.glb>] [--force] [--strict] [--textures <dir>] [--json] [--max-bytes <n>]
  Converts a static model (experimental): no skeletons, skins, animation, blend shapes, cameras or lights.
  --out       the .glb to write (default: beside the input, with the .glb extension)
  --force     overwrite an existing output file
  --strict    write nothing when the file holds skeletons, skins, animation, blend shapes, cameras or lights
  --textures  the folder to read external textures from, with its subfolders (default: the folder of the FBX file)
  --json      print the report as JSON (schema zorza-fbx-report, version 1)
  --max-bytes the largest input, and the largest size of its unpacked arrays and of its textures
              (default ${FBX_DEFAULT_LIMITS.bytes})`;

const inside = (path: string, root: string): boolean => path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * Finds a texture the file names, in `root` and below only. The written path is tried as it stands, when it stays
 * inside, then the bare file name in `root`; a link that leads outside is not followed.
 */
function textureResolver(root: string, maxBytes: number, outside: Set<string>): (path: string) => Uint8Array | null {
  const read = new Map<string, Uint8Array>();
  return (path) => {
    for (const candidate of [resolve(root, path), join(root, basename(path))]) {
      try {
        if (!inside(candidate, root)) continue;
        const real = realpathSync(candidate);
        if (!inside(real, root)) { outside.add(path); continue; }
        let bytes = read.get(real);
        if (!bytes) {
          const stat = statSync(real);
          // A device or a pipe would never end.
          if (!stat.isFile() || stat.size > maxBytes) continue;
          read.set(real, bytes = new Uint8Array(readFileSync(real)));
        }
        return bytes;
      } catch {
        // Not there, or a name the file system refuses: the next candidate.
      }
    }
    return null;
  };
}

const MISSING: readonly (readonly [keyof FbxMissing, string])[] = [
  ['skins', 'skins'], ['bones', 'skeleton bones'], ['animations', 'animation takes'], ['blendShapes', 'blend shapes'],
  ['cameras', 'cameras'], ['lights', 'lights'],
];

/** The one line that says what a user will miss most, or null. */
function missingLine(missing: FbxMissing): string | null {
  const found = MISSING.filter(([key]) => missing[key] > 0).map(([key, name]) => `${name} (${missing[key]})`);
  return found.length === 0 ? null : `STATIC MODEL ONLY: the file has ${found.join(', ')}, and none of them is converted.`;
}

/** Text from the file, without the control characters that could rewrite a terminal. */
const printable = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?');

function count(converted: FbxConverted): { nodes: number; meshes: number; triangles: number; materials: number; textures: number } {
  const { nodes, meshes = [], materials = [], textures = [] } = converted.input;
  let triangles = 0;
  for (const mesh of meshes) for (const s of mesh.submeshes) triangles += s.indexCount / 3;
  return { nodes: nodes.length, meshes: meshes.length, triangles, materials: materials.length, textures: textures.length };
}

/** @experimental */
export async function runFbxCli(argv: string[]): Promise<number> {
  let input: string | null = null, out: string | null = null, textures: string | null = null;
  let force = false, strict = false, json = false, maxBytes = FBX_DEFAULT_LIMITS.bytes;
  const wrong = (message: string): number => {
    console.error(`fbx: ${message}\n${usage}`);
    return 2;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      console.log(usage);
      return 0;
    }
    if (a === '--force') force = true;
    else if (a === '--strict') strict = true;
    else if (a === '--json') json = true;
    else if (a === '--out' || a === '--textures') {
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('--')) return wrong(`${a} needs a path`);
      if (a === '--out') out = v;
      else textures = v;
    } else if (a === '--max-bytes') {
      const v = argv[++i];
      if (v === undefined || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v))) return wrong(`--max-bytes needs a whole number from 1, got ${v}`);
      maxBytes = Number(v);
    } else if (a.startsWith('-')) return wrong(`unknown option ${a}`);
    else if (input !== null) return wrong('takes one file');
    else input = a;
  }
  if (input === null) return wrong('needs a file');
  const extension = extname(input);
  out ??= `${extension ? input.slice(0, -extension.length) : input}.glb`;
  try {
    const stat = statSync(input);
    if (!stat.isFile()) throw new Error(`${input} is not a file`);
    if (stat.size > maxBytes) throw new Error(`${input} is ${stat.size} bytes, more than the limit of ${maxBytes} (--max-bytes)`);
    const existing = statSync(out, { throwIfNoEntry: false });
    if (existing && existing.dev === stat.dev && existing.ino === stat.ino) throw new Error('the output is the input file');
    if (existing && !force) throw new Error(`${out} exists; --force overwrites it`);
    const root = realpathSync(textures ?? dirname(realpathSync(input)));
    if (!statSync(root).isDirectory()) throw new Error(`${textures} is not a folder`);
    const outside = new Set<string>();
    const converted = importFbx(new Uint8Array(readFileSync(input)), {
      limits: { bytes: maxBytes }, resolve: textureResolver(root, maxBytes, outside),
    });
    const missing = missingLine(converted.missing);
    if (strict && missing !== null) {
      console.error(`${missing}\nerror: --strict refuses such a file; nothing was written`);
      return 1;
    }
    const { glb, losses } = toGlb(converted);
    for (const path of outside) losses.push({ element: `texture file ${path.slice(-128)}`, detail: 'a link that leads outside the texture folder was not followed' });
    // 'wx' fails on a file or a link that appeared since the check.
    const handle = openSync(out, force ? 'w' : 'wx');
    try {
      for (let at = 0; at < glb.length;) at += writeSync(handle, glb, at);
    } finally {
      closeSync(handle);
    }
    const counts = count(converted);
    if (json) {
      if (missing !== null) console.error(missing);
      console.log(JSON.stringify({
        schema: 'zorza-fbx-report', version: 1, input: basename(input), output: out,
        fbx: { version: converted.version, encoding: converted.ascii ? 'ascii' : 'binary' },
        missing: converted.missing, counts, bytes: glb.length, losses,
      }, null, 2));
    } else {
      if (missing !== null) console.log(missing);
      console.log(printable(`converted ${input} (FBX ${converted.version} ${converted.ascii ? 'ASCII' : 'binary'}) to ${out}, ${glb.length} bytes`));
      console.log(`  ${counts.nodes} nodes, ${counts.meshes} meshes, ${counts.triangles} triangles, ${counts.materials} materials, ${counts.textures} textures`);
      console.log(losses.length === 0 ? 'nothing was left out' : `not converted, or changed (${losses.length}):`);
      for (const l of losses) console.log(printable(`  ${l.element}: ${l.detail}`));
    }
    return 0;
  } catch (error) {
    console.error(printable(`error: ${error instanceof Error ? error.message : String(error)}`));
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runFbxCli(process.argv.slice(2));
}
