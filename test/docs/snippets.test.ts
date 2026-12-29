// The code blocks of README.md and the docs compile against the engine: no import, call, field or option that is not
// there. The pages for contributors (docs/development, docs/design) are left out. snippets.ts says how a page is read.
//
// A block that cannot compile by itself, such as a line out of an object, is in snippets-exempt.json: `page`, `block`
// (its first line, or its first lines where another block of the page starts alike) and `why`. An exemption goes when
// its block has changed or compiles.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blocksOf, checkBlocks, type Block, type Problem } from './snippets.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const exemptions = JSON.parse(readFileSync(join(ROOT, 'test/docs/snippets-exempt.json'), 'utf8')) as { page: string; block: string; why: string }[];

const WRONG = `# Page

\`\`\`ts
import { createEngine, createEngin } from 'zorzajs';
const engine = await createEngine(canvas, { quality: 'low' });
\`\`\`

  \`\`\`ts
  const scene = await engine.createScene(content);
  scene.lightz;
  \`\`\`

\`\`\`js
engine.start(scene, camera, (dt) => { scene.teleport(dt); });
\`\`\`

\`\`\`ts
hooks: [first, second],
\`\`\`

\`\`\`ts
createEngine(canvas: string): Promise<Engine>
\`\`\`

\`\`\`html
<canvas></canvas>
<script type="module">
  import { createEngine } from 'zorzajs';
  createEngine('canvas');
</script>
\`\`\`

\`\`\`ts
const floor = { name: 'floor', shared: { sun: 'vec3f' }, wgsl: '' };
await engine.createScene(content, { hooks: [floor, wall] });
\`\`\`
`;
const RIGHT = `# Page

\`\`\`ts
import { createEngine } from 'zorzajs';
import { readFileSync } from 'node:fs';
export const engine = await createEngine(canvas);
const scene = await engine.createScene({ ...content, lights: readFileSync('lights.json') });
declare const door: Instance;
\`\`\`

\`\`\`ts
// 0.7.2
scene.goneSince08(door);

// 0.8.0
door.position.y += dt;
playThud(door, (volume) => volume / 2);
\`\`\`

\`\`\`js
const scene = 'a name again';
const other = await createEngine(document.querySelector('canvas'));
updateCamera(other.createCamera(), 1);
\`\`\`

\`\`\`ts
createEngine(canvas: HTMLCanvasElement, options?: EngineOptions): Promise<Engine>
engine.createCamera(options?: CameraOptions): Camera
\`\`\`

\`\`\`ts
function move(camera: Camera, dt: number): void { camera.position[0] += dt; }
const { spawn } = await import('./level.ts');
const all = [door, barrel, spawn('gun')];
barrel.explode(all);
\`\`\`

\`\`\`ts
function middle(range: [number, number]): number { return (range[0] + range[1]) / 2; }
\`\`\`

\`\`\`html
<canvas></canvas>
<script type="module">
  import { createEngine } from 'zorzajs';
  createEngine(document.querySelector('canvas'));
</script>
\`\`\`

\`\`\`sh
not code of ours
\`\`\`
`;

const pages = [
  'README.md',
  ...readdirSync(join(ROOT, 'docs'), { recursive: true, encoding: 'utf8' }).map((f) => `docs/${f.replaceAll('\\', '/')}`)
    .filter((f) => f.endsWith('.md') && !/^docs\/(development|design)\//.test(f)).sort(),
];
const blocks = new Map(pages.map((page) => [page, blocksOf(page, readFileSync(join(ROOT, page), 'utf8'))]));
blocks.set('wrong.md', blocksOf('wrong.md', WRONG)).set('right.md', blocksOf('right.md', RIGHT));
// One program for the docs and the two pages above: making it takes most of the time.
const problems = checkBlocks(ROOT, [...blocks.values()]);

const lines = (list: readonly Problem[]): string[] => list.map((p) => `${p.block.page}:${p.line}: ${p.message}`);
const on = (page: string): Problem[] => problems.filter((p) => p.block.page === page);
const startsWith = (block: Block, start: string): boolean => `${block.text}\n`.startsWith(`${start}\n`);
const exempt = (block: Block): boolean => exemptions.some((e) => e.page === block.page && startsWith(block, e.block));

test('an import, option, member or call the engine does not have is reported at its line, and so is a fragment', () => {
  const found = lines(on('wrong.md'));
  assert.deepEqual(found.map((l) => l.match(/^wrong\.md:\d+|TS\d+/g)!.join(' ')), [
    'wrong.md:4 TS2724', 'wrong.md:5 TS2353', 'wrong.md:10 TS2551', 'wrong.md:14 TS2339', 'wrong.md:18 TS1109', 'wrong.md:22 TS2322', 'wrong.md:29 TS2345',
    'wrong.md:35 TS2322',
  ], found.join('\n'));
  assert.match(found[1]!, /'quality' does not exist in type 'EngineOptions'/);
});

test('blocks see what the page declared above them; an older version and the names of the game are not asked about', () => {
  assert.deepEqual(lines(on('right.md')), []);
});

test('every exemption fits one block that is there and does not compile', () => {
  const stale: string[] = [];
  for (const { page, block, why } of exemptions) {
    const fitting = (blocks.get(page) ?? []).filter((b) => startsWith(b, block)), name = `${page}, "${block}"`;
    if (!why) stale.push(`${name}: give the reason`);
    if (fitting.length !== 1) stale.push(`${name}: ${fitting.length} blocks of the page start so`);
    else if (!problems.some((p) => p.block === fitting[0])) stale.push(`${name}: the block compiles; remove the exemption`);
  }
  assert.ok(stale.length === 0, `\n${stale.join('\n')}`);
});

test('every code block of the docs compiles against the engine', () => {
  const failures = lines(problems.filter((p) => pages.includes(p.block.page) && !exempt(p.block)));
  assert.ok(failures.length === 0, `\n${failures.length} problem(s):\n${failures.join('\n')}\nSee test/docs/snippets.test.ts.`);
});
