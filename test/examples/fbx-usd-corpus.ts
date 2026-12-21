// Runs the converters of examples/fbx-usd-experiment over a list of files, for the record's counts and times. Not a
// test. Usage: node test/examples/fbx-usd-corpus.ts <list of paths, one a line> <output folder>
// .fbx, .usd, .usda, .usdc and .usdz become .glb; .glb becomes .usdz. Textures are looked for beside each file and
// below its folder only.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { importFbx } from '../../examples/fbx-usd-experiment/fbx.ts';
import { toGlb } from '../../examples/fbx-usd-experiment/scene.ts';
import { importUsd } from '../../examples/fbx-usd-experiment/usd.ts';
import { glbToUsdz } from '../../examples/fbx-usd-experiment/usdz-export.ts';

const [list, folder] = process.argv.slice(2);
if (!folder) throw new Error('usage: node test/examples/fbx-usd-corpus.ts <list> <output folder>');
mkdirSync(folder, { recursive: true });

const results: Record<string, unknown>[] = [];
for (const [n, file] of readFileSync(list, 'utf8').split('\n').filter(Boolean).entries()) {
  const root = resolve(dirname(file));
  const beside = (path: string): Uint8Array | null => {
    const found = [resolve(root, path), join(root, basename(path))].find((p) => p.startsWith(root + sep) && existsSync(p) && statSync(p).isFile());
    return found ? new Uint8Array(readFileSync(found)) : null;
  };
  try {
    const bytes = new Uint8Array(readFileSync(file));
    const extension = extname(file).toLowerCase();
    const start = performance.now();
    let data: Uint8Array, losses, out: string;
    if (extension === '.glb') {
      ({ usdz: data, losses } = glbToUsdz(bytes));
      out = join(folder, `${n}.usdz`);
    } else {
      const converted = extension === '.fbx' ? await importFbx(bytes, { resolve: beside }) : await importUsd(bytes, { resolve: beside });
      ({ glb: data, losses } = toGlb(converted));
      out = join(folder, `${n}.glb`);
    }
    const ms = performance.now() - start;
    writeFileSync(out, data);
    results.push({ file, out, ms, bytes: bytes.length, losses });
  } catch (error) {
    results.push({ file, error: error instanceof Error ? error.message : String(error) });
  }
}
writeFileSync(join(folder, 'results.json'), JSON.stringify(results, null, 1));

const converted = results.filter((r) => r.ms !== undefined);
const times = converted.map((r) => r.ms as number).sort((a, b) => a - b);
const at = (q: number): string => (times[Math.min(times.length - 1, Math.floor(times.length * q))] ?? 0).toFixed(1);
console.log(`${results.length} files, ${converted.length} converted, ${results.length - converted.length} refused`);
console.log(`ms: median ${at(0.5)}, 95th percentile ${at(0.95)}, slowest ${at(1)}`);
