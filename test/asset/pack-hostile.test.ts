// Packs whose table of contents lies while every checksum is right: each loads correctly or is refused by name,
// without reserving memory the file cannot fill.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { crc32, decodePackHeader, encodePackHeader, PackError } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { EngineError } from '../../src/core/assert.ts';
import { analyzeAsset } from '../../src/pack/analyze.ts';
import { buildPack } from '../../src/pack/build.ts';
import { writePack } from '../../src/pack/writer.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder, mulberry32 } from '../pack/fixtures.ts';

const PAD = 1 << 16;

/** A fixture pack taken apart: its header, TOC and section bytes. */
function open(name: string) {
  const bytes = new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  const header = decodePackHeader(bytes);
  const toc = JSON.parse(new TextDecoder().decode(bytes.subarray(32, 32 + header.tocLength)));
  return { header, toc, sections: toc.sections.map((s: any) => bytes.slice(s.offset, s.offset + s.length)) as Uint8Array[] };
}

/** The pack written again with `toc`, its sections `PAD` bytes further on to leave the TOC room, checksums right. */
function write(base: ReturnType<typeof open>, edit: (toc: any) => void): Uint8Array {
  const toc = structuredClone(base.toc);
  for (const s of toc.sections) s.offset += PAD;
  const placed: number[] = toc.sections.map((s: any) => s.offset);
  const tocLength = base.toc.sections[0].offset + PAD - 32;
  edit(toc);
  const text = new TextEncoder().encode(JSON.stringify(toc));
  assert.ok(text.length <= tocLength);
  const out = new Uint8Array(placed.at(-1)! + base.sections.at(-1)!.length);
  out.fill(32, 32, 32 + tocLength);
  out.set(text, 32);
  base.sections.forEach((s, i) => out.set(s, placed[i]));
  const tocCrc32 = crc32(out.subarray(32, 32 + tocLength));
  out.set(encodePackHeader({ ...base.header, tocLength, tocCrc32 }), 0);
  return out;
}

test('a section that claims more than DEFLATE can give is refused without reserving it', async () => {
  const base = open('legacy-0.5.0.bin');
  const index = base.toc.sections.findIndex((s: any) => s.kind === 'image');
  const bytes = write(base, (toc) => Object.assign(toc.sections[index], { codec: 'deflate-raw', rawLength: 2 ** 30 }));
  const pack = await openPack(bytes);
  const before = process.memoryUsage().arrayBuffers;
  await assert.rejects(pack.section(index), PackError);
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 * 2 ** 20);
});

test('seeded damage to the TOC loads or is refused with the engine\'s or the pack\'s error', async () => {
  const bases = ['legacy-0.5.0.bin', 'materials-0.7.2.bin'].map(open);
  const values: unknown[] = [-1, 0, 1, 3, 4, 65536, 2 ** 26, 2 ** 32, 2 ** 53 - 1, 1e308, 0.5, '', '__proto__', 'constructor', null, true, [], {}, [0], 'deflate-raw', 'skinned', 'uint32'];
  let loads = 0;
  for (let seed = 1; seed <= 600; seed++) {
    const random = mulberry32(seed), pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
    const bytes = write(pick(bases), (toc) => {
      const places: [any, string][] = [];
      const walk = (v: any): void => {
        if (v && typeof v === 'object') for (const k of Object.keys(v)) { places.push([v, k]); walk(v[k]); }
      };
      walk(toc);
      for (let n = 1 + Math.floor(random() * random() * 4); n > 0; n--) {
        const [o, k] = pick(places), v = o[k], kind = Math.floor(random() * 4);
        if (kind === 0) delete o[k];
        else if (kind === 1 && typeof v === 'number') o[k] = v + pick([-8, -1, 1, 8]);
        else if (kind === 2 && Array.isArray(v) && v.length) v.push(structuredClone(pick(v)));
        else o[k] = structuredClone(pick(values));
      }
    });
    for (const read of [async () => (await openPack(bytes)).content(), () => analyzeAsset(bytes)]) {
      try {
        await read();
        loads++;
      } catch (error) {
        assert.ok(error instanceof PackError || error instanceof EngineError, `seed ${seed}: ${(error as Error).stack}`);
      }
    }
  }
  assert.ok(loads > 50, `some damage is harmless (${loads})`);
});

/** A pack of a header and a TOC alone: `json` as it is, or deflated. */
function tocOnly(json: Uint8Array, compressed: boolean): Uint8Array {
  let stored = json;
  if (compressed) {
    const packed = deflateRawSync(json, { level: 9 });
    stored = new Uint8Array(4 + packed.length);
    new DataView(stored.buffer).setUint32(0, json.length, true);
    stored.set(packed, 4);
  }
  const out = new Uint8Array(32 + Math.ceil(stored.length / 8) * 8);
  out.set(encodePackHeader({ version: 1, flags: compressed ? 1 : 0, tocOffset: 32, tocLength: stored.length, tocCrc32: crc32(stored) }), 0);
  out.set(stored, 32);
  return out;
}

test('a TOC of brackets is refused before it is parsed, compressed or plain', async (t) => {
  const parse = t.mock.method(JSON, 'parse');
  const nested = Buffer.concat([Buffer.alloc(1 << 20, '['), Buffer.alloc(1 << 20, ']')]);
  const empty = Buffer.from(`[${'{},'.repeat(700_000)}{}]`);
  for (const json of [nested, empty]) {
    for (const compressed of [true, false]) {
      const file = tocOnly(json, compressed);
      assert.ok(!compressed || file.length < 8192, `${file.length} bytes of file`);
      await assert.rejects(openPack(file), (e) => e instanceof PackError && /more lists and objects|TOC inflates to more than \d+ bytes/.test(e.message));
    }
  }
  assert.equal(parse.mock.calls.filter((c) => String(c.arguments[0]).length > 1 << 20).length, 0);
});

test('a TOC of over 1 MiB made of the densest records the writer emits opens, and brackets in names do not count', async () => {
  const g = new GltfBuilder();
  const material = g.material({ name: 'm' });
  const attributes = { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', { minMax: true }) };
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes, material }] }) })]);
  const built = buildPack([{ file: 'a.glb', bytes: g.glb() }], { codecs: nodeCodecs, compressToc: false });
  const pack = await openPack(built.bytes);
  const inputs = await Promise.all(built.toc.sections.map(async (section, i) => ({ name: section.name, kind: section.kind, bytes: await pack.section(i), compressible: false })));
  // One mapping for each of 40,000 variants: two lists or objects in some 37 bytes, nearly the whole TOC.
  const variants = 40_000;
  const toc = structuredClone(built.toc);
  toc.models[0].materialVariants = {
    names: Array.from({ length: variants }, () => '['),
    bindings: [{ mesh: 0, part: 0, mappings: Array.from({ length: variants }, (_, k) => ({ material: 0, variants: [k] })) }],
  };
  toc.models[0].name = `a"\\${'['.repeat(200_000)}`;
  for (const compressToc of [true, false]) {
    const written = writePack(inputs, toc, nodeCodecs, { compressToc });
    const text = JSON.stringify(written.toc);
    assert.ok(text.length > 1 << 20);
    const opened = await openPack(written.bytes);
    assert.equal(opened.toc.models[0].materialVariants!.bindings[0].mappings.length, variants);
  }
});

test('a material field that is null is refused by name, not by a TypeError', async () => {
  const base = open('legacy-0.5.0.bin');
  for (const material of [{ sheen: null }, { diffuseRoughness: null }, { iridescence: null }, { anisotropy: null }, { bump: null }, { bump: { factor: 1, heightSpace: 'object', texture: null } }]) {
    const bytes = write(base, (toc) => Object.assign(toc.materials[0], material));
    await assert.rejects(openPack(bytes), (e) => e instanceof PackError || e instanceof EngineError, JSON.stringify(material));
  }
});
