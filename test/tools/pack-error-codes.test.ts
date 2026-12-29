// The packer's messages in production (tools/error-codes.ts): every message of src/pack/ is coded, the production form
// of each of its modules holds no diagnostic text, and the production packer refuses and warns with codes, values and
// a link that the errors page resolves, while it packs the same bytes as the source. The source, the development copy
// and the tests keep the sentences.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ERRORS_VERSION, errorTable, errorsDoc, productionText, uncodedSites, type PackerFinding } from '../../tools/error-codes.ts';
import { commentIndex, productionModule } from '../../tools/production.ts';
import { rewriteSpecifiers, stripFile } from '../../tools/build.ts';
import { reachedFiles } from '../../tools/build-package.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import * as source from '../../src/pack/index.ts';
import type * as worker from '../../src/pack/worker.ts';
import type * as workers from '../../src/pack/workers.ts';
import { MessageChannel } from 'node:worker_threads';
import { fakePng, grid, simpleGlb } from '../pack/fixtures.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** What zorzajs/pack and zorzajs/pack/worker load: their modules under src/ (the engine's among them), and those of the packer alone. */
const REACHED = reachedFiles(ROOT, ['src/pack/index.ts', 'src/pack/workers.ts', 'src/pack/worker.ts']).filter((f) => !f.endsWith('.d.ts'));
const PACKER_FILES = REACHED.filter((f) => f.startsWith('src/pack/'));
const index = commentIndex(ROOT);
const production = (code: string, file: string): string => stripFile(productionModule(code, file, index, ERRORS_VERSION), file);
/** What the gate finds in one module: messages it cannot code, and text its production form still holds. */
const findings = (code: string, file: string): PackerFinding[] => [...uncodedSites(code, file), ...productionText(production(code, file), file)];
const show = (found: PackerFinding[]): string => found.map((f) => `${f.file}:${f.line} ${JSON.stringify(f.text)}`).join('\n');

test('every module of the packer codes its messages: its production form holds no diagnostic text', () => {
  assert.ok(PACKER_FILES.length > 25, `${PACKER_FILES.length} modules`);
  for (const file of PACKER_FILES) {
    const found = findings(readFileSync(join(ROOT, file), 'utf8'), file);
    assert.equal(show(found), '', `${file}: messages that production files would carry as text`);
  }
});

test('the gate finds a planted message that cannot be coded, a phrase left as text and words in a value', () => {
  const file = 'src/pack/volume-sidecar.ts';
  const code = readFileSync(join(ROOT, file), 'utf8');
  assert.deepEqual(findings(code, file), []);
  const planted = `${code}
export function planted(names: string[], file: string): never {
  if (names.length === 0) throw new GlbError(describe(names));
  const note = 'the density sheet is too large';
  if (names.length > 9) throw new GlbError(\`\${file}: \${note}\`);
  throw new GlbError(\`\${file}: \${names.join(' and ')} are missing\`);
}
`;
  const lines = code.split('\n').length;
  assert.deepEqual(findings(planted, file).map((f) => [f.line - lines, f.text]), [
    [2, 'error: describe(names)'],
    [3, 'the density sheet is too large'],
    [5, ' and '],
  ]);
});

let dir = '';
let built: typeof source;
let builtWorker: typeof worker;
let builtWorkers: typeof workers;
const table = errorTable();
const doc = errorsDoc(table);
const LINK = /^https:\/\/github\.com\/Arkazzae\/zorza\.js\/blob\/(?:main|v[\w.-]+)\/docs\/reference\/errors\.md#(ze[0-9a-z]{5})$/;

before(async () => {
  // The production form of every module zorzajs/pack loads, as the package ships it (tools/build-package.ts).
  dir = mkdtempSync(join(tmpdir(), 'zorza-pack-codes-'));
  for (const file of REACHED) {
    const target = join(dir, `${file.slice(0, -3)}.js`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, rewriteSpecifiers(production(readFileSync(join(ROOT, file), 'utf8'), file)));
  }
  built = await import(pathToFileURL(join(dir, 'src/pack/index.js')).href) as typeof source;
  builtWorker = await import(pathToFileURL(join(dir, 'src/pack/worker.js')).href) as typeof worker;
  builtWorkers = await import(pathToFileURL(join(dir, 'src/pack/workers.js')).href) as typeof workers;
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** What `f` throws. */
function thrown(f: () => unknown): Error {
  try { f(); } catch (e) { return e as Error; }
  assert.fail('no refusal');
}

/** The codes of a production message, as the templates they stand for, and the anchor of its last link. */
function decode(message: string): { templates: string[]; anchor: string } {
  const links = [...message.matchAll(/ (https:\/\/\S+)/g)].map((m) => LINK.exec(m[1])?.[1] ?? `${m[1]} is no link to the errors page`);
  for (const anchor of links) assert.ok(doc.includes(`<a id="${anchor}"></a>`), `the anchor ${anchor} is on the errors page`);
  const text = message.replace(/ https:\/\/\S+/g, '');
  return { templates: [...text.matchAll(/ZE[0-9A-Z]{5}/g)].map((m) => table.get(m[0])?.[0].template ?? `${m[0]} is not in the table`), anchor: links.at(-1) ?? '' };
}

test('a refusal: a code for the file and one for what is wrong in it, their values, and a link to the first', () => {
  const input = [{ file: 'x.glb', bytes: new Uint8Array(4) }];
  assert.equal(thrown(() => source.buildPack(input)).message, 'x.glb: not a GLB (only 4 bytes)');
  const e = thrown(() => built.buildPack(input));
  assert.ok(e instanceof built.GlbError && e instanceof built.PackError);
  assert.match(e.message, /^ZE[0-9A-Z]{5} x\.glb\|ZE[0-9A-Z]{5} 4 https:\/\/\S+$/);
  const { templates, anchor } = decode(e.message);
  assert.deepEqual(templates, ['{0}: {1}', 'not a GLB (only {0} bytes)']);
  assert.equal(anchor, e.message.slice(0, 7).toLowerCase());
});

test('a refusal that holds another: each level has its code, and the inner one its link from where it was thrown', () => {
  const input = [{
    file: 'x.glb', bytes: simpleGlb({ ...grid(1), image: fakePng(4, 4) }),
    textureVariants: [{ image: 0, file: 'v.ktx2', bytes: new Uint8Array(100) }],
  }];
  assert.equal(thrown(() => source.buildPack(input, { codecs: nodeCodecs })).message, 'x.glb: texture variant v.ktx2: not a KTX2 file (bad identifier)');
  const { message } = thrown(() => built.buildPack(input, { codecs: nodeCodecs }));
  assert.match(message, /^ZE[0-9A-Z]{5} x\.glb\|ZE[0-9A-Z]{5} v\.ktx2\|ZE[0-9A-Z]{5} https:\/\/\S+ https:\/\/\S+$/);
  assert.deepEqual(decode(message).templates, ['{0}: texture variant {1}', '{0}: {1}', 'not a KTX2 file (bad identifier)']);
});

test('a warning: its code, values and link, as an error has them; the source gives the sentence', () => {
  const input = [{ file: 'x.glb', bytes: withJson(simpleGlb(grid(1)), (json) => { json.extensionsUsed = ['EXT_unknown']; }) }];
  assert.deepEqual(source.buildPack(input).warnings, ['x.glb: ignores extension EXT_unknown']);
  const [warning] = built.buildPack(input).warnings;
  assert.match(warning, /^ZE[0-9A-Z]{5} x\.glb\|EXT_unknown https:\/\/\S+$/);
  const { templates, anchor } = decode(warning);
  assert.deepEqual(templates, ['{0}: ignores extension {1}']);
  assert.ok(doc.split('\n## Warnings\n')[1].split('\n## ')[0].includes(`<a id="${anchor}"></a>`), 'listed under Warnings');
});

/** `glb` with its JSON chunk changed by `edit`. */
function withJson(glb: Uint8Array, edit: (json: Record<string, unknown>) => void): Uint8Array {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLength = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength))) as Record<string, unknown>;
  edit(json);
  const text = new TextEncoder().encode(JSON.stringify(json));
  const padded = (text.length + 3) & ~3;
  const rest = glb.subarray(20 + jsonLength);
  const out = new Uint8Array(20 + padded + rest.length);
  const o = new DataView(out.buffer);
  o.setUint32(0, 0x46546c67, true); o.setUint32(4, 2, true); o.setUint32(8, out.length, true);
  o.setUint32(12, padded, true); o.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + padded); out.set(text, 20); out.set(rest, 20 + padded);
  return out;
}

test('the production packer packs the same bytes as the source: coding its messages changes no data it writes', () => {
  const textured = simpleGlb({ ...grid(2), image: fakePng(8, 8) });
  const cases: [string, source.PackInput[], source.PackBuildOptions][] = [
    ['a quad', [{ file: 'a.glb', bytes: simpleGlb(grid(1)) }], {}],
    ['a texture with block-compressed copies', [{ file: 't.glb', bytes: textured }], { compress: ['bc', 'etc2', 'astc'], codecs: nodeCodecs }],
    ['an impostor', [{ file: 'i.glb', bytes: textured, impostor: { grid: 2, tile: 8 } }], { codecs: nodeCodecs }],
  ];
  for (const [name, input, options] of cases) {
    const a = source.buildPack(input, options), b = built.buildPack(input, options);
    assert.ok(Buffer.from(a.bytes).equals(Buffer.from(b.bytes)), `${name}: the packs differ`);
    assert.equal(b.warnings.length, a.warnings.length, name);
  }
});

test('a refusal crosses a pack worker\'s port in production as it is thrown there: its class, codes and one link', async () => {
  const { port1, port2 } = new MessageChannel();
  builtWorker.servePack(port2 as unknown as worker.PackWorkerScope);
  const packer = builtWorkers.createPackWorkers([port1 as unknown as workers.PackWorkerPort]);
  try {
    for (const [input, options] of [
      [[{ file: 'x.glb', bytes: new Uint8Array(4) }], {}],
      [[{ file: 'q.glb', bytes: simpleGlb(grid(1)) }], { budget: { bytes: -1 } }],
    ] as [source.PackInput[], source.PackBuildOptions][]) {
      const expected = thrown(() => built.buildPack(input, options));
      let e: Error | undefined;
      try { await packer.build(input, options); } catch (caught) { e = caught as Error; }
      assert.ok(e !== undefined, 'refused');
      assert.equal(e.constructor, expected.constructor);
      assert.equal(e.message, expected.message);
      assert.equal(e.message.match(/https:\/\//g)?.length, expected.message.match(/https:\/\//g)?.length);
      assert.match(e.message, /^ZE[0-9A-Z]{5} /);
    }
  } finally {
    packer.dispose();
    port1.close();
  }
});
