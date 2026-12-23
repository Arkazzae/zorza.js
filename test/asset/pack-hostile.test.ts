// Packs whose table of contents lies while every checksum is right: each loads correctly or is refused by name,
// without reserving memory the file cannot fill.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { crc32, decodePackHeader, encodePackHeader, PackError } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { EngineError } from '../../src/core/assert.ts';
import { analyzeAsset } from '../../src/pack/analyze.ts';
import { mulberry32 } from '../pack/fixtures.ts';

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
