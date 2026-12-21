// `zorzajs analyze <file>`: reads a GLB, glTF JSON with its side files, or a pack and prints what
// src/pack/analyze.ts finds. Exit codes: 0 analysed, 1 unreadable, 2 wrong usage.
//
//   node tools/analyze.ts <file> [--json] [--max-bytes <n>]

import { realpathSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeAsset, formatAnalysis, ANALYSIS_MAX_BYTES } from '../src/pack/analyze.ts';

const usage = `usage:
  zorzajs analyze <file.glb|file.gltf|file.bin> [--json] [--max-bytes <n>]
  --json prints the report as JSON (schema zorza-asset-analysis, version 1)
  --max-bytes is the largest input, side files included (default ${ANALYSIS_MAX_BYTES})`;

/** A regular file of at most `maxBytes`: a device or pipe would never end. */
function read(path: string, maxBytes: number): Uint8Array {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`${path} is not a file`);
  if (stat.size > maxBytes) throw new Error(`${path} is ${stat.size} bytes, more than the limit of ${maxBytes} (--max-bytes)`);
  return new Uint8Array(readFileSync(path));
}

export async function runAnalyzeCli(argv: string[]): Promise<number> {
  let input: string | null = null, json = false, maxBytes = ANALYSIS_MAX_BYTES;
  const wrong = (message: string): number => {
    console.error(`analyze: ${message}\n${usage}`);
    return 2;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      console.log(usage);
      return 0;
    }
    if (a === '--json') json = true;
    else if (a === '--max-bytes') {
      const v = argv[++i];
      if (v === undefined || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v))) return wrong(`--max-bytes needs a whole number from 1, got ${v}`);
      maxBytes = Number(v);
    } else if (a.startsWith('-')) return wrong(`unknown option ${a}`);
    else if (input !== null) return wrong('takes one file');
    else input = a;
  }
  if (input === null) return wrong('needs a file');
  try {
    const bytes = read(input, maxBytes);
    const directory = dirname(realpathSync(input));
    const report = await analyzeAsset(bytes, {
      file: basename(input),
      maxBytes,
      // The document is untrusted: it may name files beside it and below, nothing else.
      resolve: (uri) => {
        const path = realpathSync(resolve(directory, decodeURIComponent(uri.split(/[?#]/, 1)[0])));
        if (!path.startsWith(directory.endsWith(sep) ? directory : directory + sep)) throw new Error(`${uri} is outside the folder of the document`);
        return read(path, maxBytes);
      },
    });
    console.log(json ? JSON.stringify(report, null, 2) : formatAnalysis(report));
    return 0;
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runAnalyzeCli(process.argv.slice(2));
}
