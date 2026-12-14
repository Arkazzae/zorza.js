// Decompression bombs through KHR_texture_basisu: a 4 × 4 UASTC texture whose index gives 16 bytes for its level,
// the level a Zstandard frame of 8,193 RLE blocks of 128 KiB without a content size, more than 1 GiB in 32,778 bytes,
// packed in a GLB (33,932 bytes) or decoded from the KTX2 file alone. Every decompression is told the size its caller
// expects, so the packer's own Zstandard and Node's (maxOutputLength) stop at the first byte past it. Each bomb runs
// in a child process, so its peak memory is its own. Before the limit, the GLB took 1.4 to 1.5 s and 1,131 to 1,432
// MiB at peak (own and Node's codec), and a 2,048-block KTX2 file 0.3 to 0.4 s and 826 to 1,078 MiB; now each is
// refused in milliseconds at under 100 MiB, far under the ceilings below.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const module = (path: string): string => new URL(path, import.meta.url).href;

/** Runs one bomb in a child process: its refusal, the time the packer took and the child's peak RSS. */
function runBomb(which: 'glb' | 'ktx', codec: 'own' | 'node'): { message: string; ms: number; peakMiB: number } {
  const code = `
    import { buildPack } from ${JSON.stringify(module('../../src/pack/build.ts'))};
    import { decodeBasisImage } from ${JSON.stringify(module('../../src/pack/basis.ts'))};
    import { resolveCodecs } from ${JSON.stringify(module('../../src/pack/codecs.ts'))};
    import { nodeCodecs } from ${JSON.stringify(module('../../tools/pack/node-codecs.ts'))};
    import { encodeTestBasisKtx2 } from ${JSON.stringify(module('./basis-encode.ts'))};
    import { GltfBuilder } from ${JSON.stringify(module('./fixtures.ts'))};
    const blocks = 8193;
    // Magic, no content size, a 128 MiB window; then RLE blocks of 128 KiB of 'A', the last one marked last.
    const parts = [0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x88];
    for (let i = 0; i < blocks; i++) { const h = ((128 * 1024) << 3) | (1 << 1) | (i === blocks - 1 ? 1 : 0); parts.push(h & 255, (h >> 8) & 255, h >> 16, 0x41); }
    const frame = Uint8Array.from(parts);
    const base = encodeTestBasisKtx2({ model: 166, channels: [3], width: 4, height: 4, levels: [new Uint8Array(16)], scheme: 0 });
    const ktx2 = new Uint8Array(base.length + frame.length); ktx2.set(base); ktx2.set(frame, base.length);
    const dv = new DataView(ktx2.buffer);
    dv.setUint32(44, 2, true); dv.setUint32(80, base.length, true); dv.setUint32(88, frame.length, true); dv.setUint32(96, 16, true);
    const codecs = ${codec === 'node' ? 'nodeCodecs' : '{}'};
    let message = 'no refusal', input = ktx2.length;
    const t = performance.now();
    try {
      if (${JSON.stringify(which)} === 'glb') {
        const g = new GltfBuilder();
        g.json.extensionsUsed = ['KHR_texture_basisu']; g.json.extensionsRequired = ['KHR_texture_basisu'];
        g.json.textures = [{ extensions: { KHR_texture_basisu: { source: g.image(ktx2, 'image/ktx2', 'albedo') } } }];
        const material = g.material({ name: 'm', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } });
        const attributes = { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0], 'VEC3', { minMax: true }), TEXCOORD_0: g.accessor([0, 1, 1, 1, 1, 0], 'VEC2') };
        g.scene([g.node({ name: 'tri', mesh: g.mesh({ name: 'tri', primitives: [{ attributes, material }] }) })]);
        const bytes = g.glb();
        input = bytes.length;
        buildPack([{ file: 'bomb.glb', bytes }], { codecs });
      } else decodeBasisImage(ktx2, 'bomb.ktx2', resolveCodecs(codecs));
    } catch (e) { message = e.name + ': ' + e.message; }
    const ms = performance.now() - t;
    console.log(JSON.stringify({ message, ms, input, peakMiB: process.resourceUsage().maxRSS / 1024 }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop() as string);
}

/** Far above what the refusal takes (milliseconds, and the memory of Node and the packer's modules: 70 to 100 MiB). */
const CEILING_MS = 1000, CEILING_MIB = 256;

for (const which of ['glb', 'ktx'] as const) {
  for (const codec of ['own', 'node'] as const) {
    test(`a ${which === 'glb' ? 'GLB' : 'KTX2'} decompression bomb is refused at the level's 16 bytes with ${codec === 'own' ? 'the packer\'s own' : 'Node\'s'} Zstandard`, () => {
      const r = runBomb(which, codec);
      const prefix = which === 'glb' ? 'GlbError: bomb.glb: image \'albedo\'' : 'GlbError: bomb.ktx2';
      const inner = codec === 'own' ? 'zstd: the data decompresses to more than the 16 bytes its caller expects' : 'Cannot create a Buffer larger than 16 bytes';
      assert.equal(r.message, `${prefix}: level 0 (32778 bytes) does not decompress to the 16 bytes its index gives (Zstandard: ${inner})`);
      assert.ok(r.ms < CEILING_MS, `${r.ms.toFixed(1)} ms`);
      assert.ok(r.peakMiB < CEILING_MIB, `${r.peakMiB.toFixed(0)} MiB at peak`);
    });
  }
}
