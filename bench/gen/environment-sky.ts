// Deterministic Radiance RGBE fixture. The asymmetric longitude and latitude distinguish face flips from yaw errors.
const WIDTH = 1024, HEIGHT = 512;

export function makeEnvironmentSky(): Uint8Array {
  const header = new TextEncoder().encode(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${HEIGHT} +X ${WIDTH}\n`);
  const rowBytes = 4 + 4 * (WIDTH + WIDTH / 128);
  const bytes = new Uint8Array(header.length + HEIGHT * rowBytes);
  const channels = new Uint8Array(WIDTH * 4);
  bytes.set(header);
  let cursor = header.length;
  for (let y = 0; y < HEIGHT; y++) {
    const theta = Math.PI * (y + 0.5) / HEIGHT;
    const up = Math.cos(theta), radius = Math.sin(theta);
    for (let x = 0; x < WIDTH; x++) {
      const phi = 2 * Math.PI * ((x + 0.5) / WIDTH - 0.5);
      const dx = radius * Math.cos(phi), dz = radius * Math.sin(phi);
      const sky = 0.5 + 0.5 * up;
      const panel = Math.max(0, 0.63 * dx + 0.48 * up + 0.61 * dz) ** 16;
      const r = 0.13 + 0.38 * sky + 2.8 * panel + 0.07 * (1 + dx);
      const g = 0.10 + 0.48 * sky + 1.4 * panel + 0.09 * (1 - dz);
      const b = 0.12 + 0.77 * sky + 0.45 * panel + 0.04 * (1 - dx);
      const exponent = Math.floor(Math.log2(Math.max(r, g, b))) + 1;
      const scale = 2 ** (8 - exponent);
      channels[x] = Math.floor(r * scale);
      channels[WIDTH + x] = Math.floor(g * scale);
      channels[2 * WIDTH + x] = Math.floor(b * scale);
      channels[3 * WIDTH + x] = exponent + 128;
    }
    bytes.set([2, 2, WIDTH >> 8, WIDTH & 255], cursor);
    cursor += 4;
    for (let k = 0; k < channels.length; k += 128) {
      bytes[cursor++] = 128; // A literal block of 128 bytes in Radiance scanline encoding.
      bytes.set(channels.subarray(k, k + 128), cursor);
      cursor += 128;
    }
  }
  return bytes;
}
