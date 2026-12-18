export const width = 512;
export const height = 288;
export const spriteWidth = 22;
export const spriteHeight = 18;
export const labelSize = 8;
export const labelCount = 100;
export const labelLength = 8;
export const fontWidth = 64;
export const fontHeight = 8;
export const fontName = 'ZorzaCompareDigits';

/** Both renderers clear to opaque black. Equal RGB on two transparent canvases would be a false match. */
export function opaquePixelsMatch(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== width * height * 4 || a.length !== b.length) return false;
  for (let i = 3; i < a.length; i += 4) if (a[i] !== 255 || b[i] !== 255) return false;
  return true;
}

const digits = [
  [14, 17, 19, 21, 25, 17, 14], [4, 12, 4, 4, 4, 4, 14], [14, 17, 1, 2, 4, 8, 31],
  [30, 1, 1, 14, 1, 1, 30], [2, 6, 10, 18, 31, 2, 2], [31, 16, 16, 30, 1, 1, 30],
  [14, 16, 16, 30, 17, 17, 14], [31, 1, 2, 4, 8, 8, 8], [14, 17, 17, 14, 17, 17, 14],
  [14, 17, 17, 15, 1, 1, 14],
];

export const glyphs = digits.map((_, digit) => ({ id: 48 + digit, x: digit * 6, y: 0, width: 5, height: 7,
  xoffset: 0, yoffset: 0, xadvance: 6, page: 0 }));

export function fontPixels(): Uint8Array {
  const pixels = new Uint8Array(fontWidth * fontHeight * 4);
  for (const [digit, rows] of digits.entries()) {
    for (const [y, mask] of rows.entries()) for (let x = 0; x < 5; x++) {
      if ((mask & (16 >> x)) !== 0) {
        const offset = (y * fontWidth + glyphs[digit].x + x) * 4;
        pixels.fill(255, offset, offset + 4);
      }
    }
  }
  return pixels;
}

export function texturePixels(slot: number): Uint8Array {
  const pixels = new Uint8Array(16);
  for (let texel = 0; texel < 4; texel++) {
    pixels.set([40 + 11 * slot, 230 - 10 * slot, 64 + 36 * texel, 255], texel * 4);
  }
  return pixels;
}

export function sprites(textures: number) {
  return Array.from({ length: 270 }, (_, i) => ({
    x: 8 + (i % 24) * 20, y: 8 + Math.floor(i / 24) * 22, texture: i % textures,
  }));
}

export function labels() {
  return Array.from({ length: labelCount }, (_, i) => ({
    x: 6 + (i % 10) * 50, y: 8 + Math.floor(i / 10) * 25, text: String(i).padStart(labelLength, '0'),
  }));
}

export function pointerSamples() {
  let state = 0x531ae1b2;
  const next = (): number => {
    state = Math.imul(1664525, state) + 1013904223 >>> 0;
    return state >>> 12;
  };
  return Array.from({ length: 1024 }, () => ({ x: next() % width + 0.5, y: next() % height + 0.5 }));
}

export function expectedHit(items: ReturnType<typeof sprites>, x: number, y: number, phase: number): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i], left = item.x + phase;
    if (left <= x && x < left + spriteWidth && item.y <= y && y < item.y + spriteHeight) return i + 1;
  }
  return 0;
}
