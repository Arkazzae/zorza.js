import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from '../../tools/build.ts';

const site = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Provide an empty fixture directory with zorzajs installed');
const manifest = JSON.parse(await readFile(join(site, 'node_modules/zorzajs/package.json'), 'utf8'));
const scratch = join(site, '.fixture-build');
await mkdir(scratch);
await build({ root: process.cwd(), outDir: scratch, dirs: ['bench/gi', 'examples/lifecycle'] });
for (const subdir of ['bench', 'examples']) await rename(join(scratch, subdir), join(site, subdir));
const entry = join(site, 'bench/gi/page.js');
const page = await readFile(entry, 'utf8');
await writeFile(entry, page
  .replace("../../src/index.js", "../../node_modules/zorzajs/dist/src/index.js")
  .replace("../../src/asset/geometry.js", "../../node_modules/zorzajs/dist/src/asset/geometry.js")
  .replace("../../src/gi/index.js", "../../node_modules/zorzajs/dist/src/gi/index.js"));
console.log(`Installed GI fixture for ${manifest.name}@${manifest.version}`);
