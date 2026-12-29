// Every pack of a thread decodes its sections in one line: a pack given up by its request's signal leaves the line, so
// that the next pack does not wait while sections nobody wants are inflated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, encodePackHeader } from '../../src/asset/pack-format.ts';
import { fetchPackStream } from '../../src/asset/pack-reader.ts';

/** A pack of `count` raw image sections of 8 bytes. */
function pack(count: number): Uint8Array {
  const stored = new Uint8Array(8).fill(1), start = 8192;
  const sections = Array.from({ length: count }, (_, i) => ({ name: `s${i}`, kind: 'image', offset: start + i * 8, length: 8, rawLength: 8, codec: 'raw', crc32: crc32(stored) }));
  const toc = JSON.stringify({ format: 'zorza-pack', version: 1, generator: 'x', sections, models: [], meshes: [], materials: [], textures: [], skeletons: [], clips: [], nodes: [], lights: [], probes: [] });
  const out = new Uint8Array(start + count * 8);
  out.set(new TextEncoder().encode(toc), 32);
  for (const s of sections) out.set(stored, s.offset);
  out.set(encodePackHeader({ version: 1, flags: 0, tocOffset: 32, tocLength: toc.length, tocCrc32: crc32(out.subarray(32, 32 + toc.length)) }), 0);
  return out;
}

test('the sections of a pack given up are not decoded ahead of the next pack', async (t) => {
  const body = pack(40);
  t.mock.method(globalThis, 'fetch', async () => new Response(body.slice()));
  const controller = new AbortController();
  let decoded = 0;
  const given = await fetchPackStream('/given.zpk', {
    init: { signal: controller.signal },
    // Given up while its first section is handed out: the other 39 have arrived and wait in the line.
    onSection: () => { decoded++; controller.abort(); },
  });
  await assert.rejects(given.done, { name: 'AbortError' });
  await assert.rejects(given.section(39), { name: 'AbortError' });
  const next = await fetchPackStream('/next.zpk');
  await next.done;
  assert.equal(decoded, 1);
});
