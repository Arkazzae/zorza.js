// The dynamic imports of each first-frame kind (tools/check-package.ts FIRST_FRAME_KINDS), as its page really makes
// them: the page runs in a fresh Node process on a fake WebGPU device and on a fake WebGL 2 context
// (test/tools/first-frame-run.ts, no GPU, canvas or browser, as on the CI runner), which records each engine module the
// page imports dynamically and the round it is requested in. The kind's list must name the same modules in the same
// rounds: an import the page makes that the list leaves out fails it, and so does one the list names that the page
// does not make, or one in another round.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIRST_FRAME_KINDS } from '../../tools/check-package.ts';
import { encodePng } from '../../tools/png.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { buildPack } from '../../src/pack/build.ts';
import { foliageGlb } from '../../bench/gen/compressed-pack.ts';

type Rounds = readonly (readonly string[])[];

/**
 * How what a page imported differs from its list: each import the list does not name or puts in another round, and
 * each module the list names that the page did not import. Empty when they agree.
 */
function differences(listed: Rounds, imported: Rounds): string[] {
  const roundOf = (rounds: Rounds): Map<string, number> => new Map(rounds.flatMap((r, i) => r.map((m) => [m, i + 1] as const)));
  const want = roundOf(listed), got = roundOf(imported);
  const out: string[] = [];
  for (const [module, round] of got) {
    const named = want.get(module);
    if (named === undefined) out.push(`imports ${module} in round ${round}, which the list does not name`);
    else if (named !== round) out.push(`imports ${module} in round ${round}, which the list puts in round ${named}`);
  }
  for (const [module, round] of want) if (!got.has(module)) out.push(`the list names ${module} in round ${round}, which the page does not import`);
  return out;
}

// The files the pages fetch.
const data = mkdtempSync(join(tmpdir(), 'zorza-first-frame-'));
after(() => rmSync(data, { recursive: true, force: true }));
const png = encodePng({ width: 4, height: 4, rgba: new Uint8Array(64).fill(200) });
const foliage = [{ file: 'foliage.glb', bytes: foliageGlb() }];
const files: Record<string, Uint8Array> = {
  'albedo.png': png,
  'sprite.png': png,
  // One BC7 block: a 4 × 4 level.
  'bark-bc.bin': new Uint8Array(16),
  // The foliage pack with its images only, and with BC variants beside them (as bench/gen/compressed-pack.ts packs it).
  'level.bin': buildPack(foliage, { codecs: nodeCodecs }).bytes,
  'level-bc.bin': buildPack(foliage, { compress: ['bc'], codecs: nodeCodecs }).bytes,
  // A 2 × 2 × 2 grid: six RGB lobes per probe.
  'irradiance.bin': new Uint8Array(new Float32Array(2 * 2 * 2 * 6 * 3).fill(0.36).buffer),
};
for (const [name, bytes] of Object.entries(files)) writeFileSync(join(data, name), bytes);

const RUN = fileURLToPath(new URL('./first-frame-run.ts', import.meta.url));

/** Runs a page on a backend in a fresh process: the rounds of its dynamic imports, or why it failed. */
function runPage(page: string, backend: string): Promise<Rounds> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUN, page, backend, data], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => { stdout += s; });
    child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
    child.on('error', reject);
    child.on('close', (status) => {
      const last = stdout.trim().split('\n').at(-1) ?? '';
      if (status !== 0 || !last.startsWith('{')) reject(new Error(`${page} on ${backend} exited ${status}:\n${stderr || stdout}`));
      else resolve((JSON.parse(last) as { rounds: Rounds }).rounds);
    });
  });
}

// Every kind on every backend, a few processes at a time, started before the tests that read them.
const jobs: { kind: string; backend: string; page: string }[] = [];
for (const [kind, { main, backends }] of Object.entries(FIRST_FRAME_KINDS)) {
  // The page as it is, but for its last line, which exports the promise of its main() for the runner to wait for.
  const page = join(data, `${kind}.mjs`);
  assert.ok(main.endsWith('\nmain();\n'), `${kind}'s page calls main() last`);
  writeFileSync(page, `${main.slice(0, -'main();\n'.length)}export const done = main();\n`);
  for (const backend of Object.keys(backends)) jobs.push({ kind, backend, page });
}
const results = new Map<string, Promise<Rounds>>();
{
  let running = 0;
  const waiting: (() => void)[] = [];
  const slot = async (): Promise<void> => {
    if (running >= Math.max(2, Math.min(availableParallelism(), 8))) await new Promise<void>((go) => waiting.push(go));
    running++;
  };
  for (const { kind, backend, page } of jobs) {
    const result = slot().then(() => runPage(page, backend)).finally(() => { running--; waiting.shift()?.(); });
    result.catch(() => {}); // read by the kind's test
    results.set(`${kind} ${backend}`, result);
  }
}

test('the comparison names an import left out, one too many and one in another round', () => {
  const listed = [['src/a.ts'], ['src/b.ts', 'src/c.ts']];
  assert.deepEqual(differences(listed, [['src/a.ts'], ['src/c.ts', 'src/b.ts']]), []);
  assert.deepEqual(differences(listed, [['src/a.ts'], ['src/b.ts', 'src/c.ts', 'src/d.ts']]), ['imports src/d.ts in round 2, which the list does not name']);
  assert.deepEqual(differences(listed, [['src/a.ts'], ['src/b.ts']]), ['the list names src/c.ts in round 2, which the page does not import']);
  assert.deepEqual(differences(listed, [['src/a.ts'], ['src/b.ts'], ['src/c.ts']]), ['imports src/c.ts in round 3, which the list puts in round 2']);
});

for (const [kind, { imports, backends }] of Object.entries(FIRST_FRAME_KINDS)) {
  test(`${kind}: its list names what its page imports dynamically, round by round, on each backend`, async () => {
    for (const backend of Object.keys(backends)) {
      const imported = await results.get(`${kind} ${backend}`)!;
      assert.deepEqual(differences(imports[backend] ?? [], imported), [], `${kind} on ${backend}: imported ${JSON.stringify(imported)}`);
    }
  });
}

test('a list one import short or one import long fails against what the page really imports', async () => {
  const imported = await results.get('png webgpu')!;
  const listed = FIRST_FRAME_KINDS.png!.imports.webgpu!;
  const short = listed.map((r) => r.filter((m) => m !== 'src/render/texture-upload.ts')).filter((r) => r.length > 0);
  assert.deepEqual(differences(short, imported), ['imports src/render/texture-upload.ts in round 3, which the list does not name']);
  const long = [...listed.slice(0, -1), [...listed.at(-1)!, 'src/render/texture-blocks.ts']];
  assert.deepEqual(differences(long, imported), ['the list names src/render/texture-blocks.ts in round 3, which the page does not import']);
  // The scene kind's page, which gives no texture, does not import the upload the PNG kind lists.
  assert.deepEqual(differences(listed, await results.get('scene webgpu')!), ['the list names src/render/texture-upload.ts in round 3, which the page does not import']);
});
