import { parseRgbe, type EnvironmentCube, type EnvironmentImage, type RgbeImage } from '../../src/index.ts';

export const EYE_Z = 7;
export const FOV_Y = Math.PI / 3.8;
export const RADIUS = 0.79;
export const PROBES = [
  { name: 'rough dielectric', x: -1.9, base: 0.67, roughness: 0.8, metallic: 0 },
  { name: 'glossy metal', x: 0, base: 0.67, roughness: 0.16, metallic: 1 },
  { name: 'rough metal', x: 1.9, base: 0.67, roughness: 0.62, metallic: 1 },
] as const;

/** A different sRGB colour on each face, for checking cube orientation and upload. */
export function cubeFixture(): EnvironmentCube {
  const face = (r: number, g: number, b: number): EnvironmentImage => ({ width: 1, height: 1, data: new Uint8Array([r, g, b, 255]) });
  return { faces: [face(255, 0, 0), face(0, 255, 0), face(128, 128, 128), face(32, 32, 32), face(0, 0, 255), face(0, 255, 255)] };
}

/** A deterministic Radiance panorama with a broad cool sky and a concentrated warm panel. */
export function environmentFixture(constant = false): RgbeImage {
  const width = 1024, height = 512;
  const header = new TextEncoder().encode(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`);
  const hdr = new Uint8Array(header.length + width * height * 4);
  hdr.set(header);
  for (let y = 0, i = header.length; y < height; y++) {
    const theta = Math.PI * (y + 0.5) / height;
    const up = Math.cos(theta), radius = Math.sin(theta);
    for (let x = 0; x < width; x++, i += 4) {
      const phi = 2 * Math.PI * ((x + 0.5) / width - 0.5);
      const dx = radius * Math.cos(phi), dz = radius * Math.sin(phi);
      const sky = 0.5 + 0.5 * up;
      const panel = Math.max(0, 0.22 * dx + 0.41 * up + 0.885 * dz) ** 128;
      const r = constant ? 2 : 0.07 + 0.33 * sky + 8 * panel;
      const g = constant ? 1 : 0.06 + 0.49 * sky + 4 * panel;
      const b = constant ? 0.5 : 0.07 + 0.89 * sky + 1.5 * panel;
      const exponent = Math.floor(Math.log2(Math.max(r, g, b))) + 1;
      const scale = 2 ** (8 - exponent);
      hdr[i] = Math.floor(r * scale); hdr[i + 1] = Math.floor(g * scale); hdr[i + 2] = Math.floor(b * scale);
      hdr[i + 3] = exponent + 128;
    }
  }
  return parseRgbe(hdr);
}
