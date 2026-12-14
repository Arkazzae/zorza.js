// tools/bench/png.ts: what the encoder writes, the decoder reads back, and the file
// is a PNG another program accepts (signature, chunk order, checksums).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { decodePng, encodePng } from '../../tools/bench/png.ts';

function picture(width: number, height: number): { width: number; height: number; rgb: Uint8Array } {
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < rgb.length; i++) rgb[i] = (i * 37 + (i >> 3) * 11) & 255;
  return { width, height, rgb };
}

function chunks(png: Buffer): { name: string; data: Buffer; crc: number }[] {
  const out = [];
  for (let o = 8; o < png.length;) {
    const length = png.readUInt32BE(o);
    out.push({ name: png.toString('latin1', o + 4, o + 8), data: png.subarray(o + 8, o + 8 + length), crc: png.readUInt32BE(o + 8 + length) });
    o += 12 + length;
  }
  return out;
}

test('encodePng → decodePng returns the same pixels', () => {
  for (const [w, h] of [[1, 1], [7, 3], [64, 36], [33, 50]]) {
    const p = picture(w, h);
    const back = decodePng(encodePng(p));
    assert.equal(back.width, w);
    assert.equal(back.height, h);
    assert.deepEqual(back.rgb, p.rgb);
  }
});

test('encodePng writes a well-formed file: signature, IHDR IDAT IEND, a valid checksum on each', () => {
  const png = encodePng(picture(5, 4));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const list = chunks(png);
  assert.deepEqual(list.map((c) => c.name), ['IHDR', 'IDAT', 'IEND']);
  for (const c of list) assert.equal(crc32(Buffer.concat([Buffer.from(c.name, 'latin1'), c.data])), c.crc, `${c.name} checksum`);
  const header = list[0].data;
  assert.equal(header.readUInt32BE(0), 5);
  assert.equal(header.readUInt32BE(4), 4);
  assert.deepEqual([...header.subarray(8)], [8, 2, 0, 0, 0]);
});

test('load textures use the Up filter on every row', () => {
  const img = { width: 1, height: 2, rgb: Uint8Array.of(10, 30, 250, 13, 20, 2) };
  const encoded = encodePng(img, 'up');
  const data = chunks(encoded).find(chunk => chunk.name === 'IDAT')!.data;
  assert.deepEqual([...inflateSync(data)], [2, 10, 30, 250, 2, 3, 246, 8]);
  assert.deepEqual(decodePng(encoded), img);
});

test('encodePng refuses a pixel array of the wrong length', () => {
  assert.throws(() => encodePng({ width: 4, height: 4, rgb: new Uint8Array(10) }), /png: 10 bytes for 4x4/);
});

test('decodePng undoes every row filter and drops the alpha of RGBA', () => {
  // A 4×5 RGBA image whose rows use filters 0–4 (none, sub, up, average, Paeth), as Chrome's screenshots do.
  const w = 4, h = 5, bpp = 4;
  const pixels = new Uint8Array(w * h * bpp);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 53 + 17) & 255;
  const raw = new Uint8Array((w * bpp + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (w * bpp + 1);
    raw[o] = y;
    for (let i = 0; i < w * bpp; i++) {
      const a = i >= bpp ? pixels[y * w * bpp + i - bpp] : 0, b = y > 0 ? pixels[(y - 1) * w * bpp + i] : 0, c = i >= bpp && y > 0 ? pixels[(y - 1) * w * bpp + i - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predicted = y === 0 ? 0 : y === 1 ? a : y === 2 ? b : y === 3 ? (a + b) >> 1 : pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      raw[o + 1 + i] = (pixels[y * w * bpp + i] - predicted) & 255;
    }
  }
  const chunk = (name: string, data: Uint8Array): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0); out.write(name, 4, 'latin1'); out.set(data, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 6;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))]);
  const back = decodePng(png);
  for (let i = 0; i < w * h; i++) for (let k = 0; k < 3; k++) assert.equal(back.rgb[i * 3 + k], pixels[i * 4 + k], `pixel ${i} channel ${k}`);
});

test('decodePng refuses what it cannot read', () => {
  const png = encodePng(picture(2, 2));
  png[24] = 16; // bit depth
  assert.throws(() => decodePng(png), /unsupported depth 16/);
});

test('decodePng inflates the image data into its rows and no further', () => {
  // A 2 × 2 RGB file whose image data inflates to 1 MiB: refused at its 14 bytes of rows, not inflated whole.
  const png = encodePng(picture(2, 2)), parts = chunks(png);
  const idat = deflateSync(new Uint8Array(1 << 20));
  const chunk = (name: string, data: Uint8Array): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0); out.write(name, 4, 'latin1'); out.set(data, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const flood = Buffer.concat([png.subarray(0, 8), chunk('IHDR', parts[0].data), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
  assert.throws(() => decodePng(flood), (e: unknown) => e instanceof RangeError && /larger than 14 bytes/.test(e.message));
});
