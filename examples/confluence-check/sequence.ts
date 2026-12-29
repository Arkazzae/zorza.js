// Read back consecutive submissions, before the next submission can overwrite the canvas.
// A separate page per control starts the simulation clock and both jitter sequences at the same point.
export const variants = ['full', 'bed', 'gi', 'water', 'fronts', 'flash', 'portal'] as const;
export type Variant = typeof variants[number];
export const radius = 8;
export const width = 320, height = 180;

// The portal centre (0, 0.86, -0.94) projects to row 31. Its mirror across the flat water
// at y = 0 projects to row 91. Stay inside the reflection, far below the direct image.
export function reflectionColour(rgb: Uint8Array | Uint8ClampedArray, frame: number): number {
  const stride = rgb.length / (width * height);
  if (stride !== 3 && stride !== 4) throw new Error('Wrong reflection image size');
  const centre = width / 2 - 2 * frame;
  let sum = 0;
  for (let y = 80; y < 102; y++) {
    for (let x = centre - 20; x < centre + 20; x++) {
      const p = (y * width + x) * stride;
      sum += rgb[p] - rgb[p + 2];
    }
  }
  return sum / (40 * 22);
}

export function pose(frame: number) {
  return { frame, seconds: (120 + frame) / 60, cameraX: frame / 20, portalX: frame < 0 ? 0 : 8 };
}

export interface Sample {
  frame: number;
  seconds: number;
  cameraX: number;
  portalX: number;
  canvasAge: number;
  portalAge: number;
  png: string;
}

export function record(variant: string, draw: (step: ReturnType<typeof pose>) => {
  pixels: Uint8ClampedArray; canvasAge: number; portalAge: number;
}, show: (label: string, pixels: Uint8ClampedArray) => void): Sample[] {
  if (!variants.some(id => id === variant)) throw new Error(`Unknown confluence sequence ${variant}`);
  const image = document.createElement('canvas');
  image.width = width;
  image.height = height;
  // On the CPU: an accelerated canvas reads as zeros under Chrome's Vulkan flags (docs/development/gpu-testing.md).
  const context = image.getContext('2d', { willReadFrequently: true })!;
  const samples: Sample[] = [];
  for (let frame = -radius; frame <= radius; frame++) {
    const step = pose(frame);
    const { pixels, canvasAge, portalAge } = draw(step);
    context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
    samples.push({ ...step, canvasAge, portalAge, png: image.toDataURL('image/png') });
    if ([-radius, -4, -1, 0, 1, radius].includes(frame)) {
      show(`${variant === 'full' ? 'Full scene' : 'Without ' + variant} · ${frame === 0 ? 'cut' : 'frame ' + frame}`, pixels);
    }
  }
  validate(samples);
  return samples;
}

export function validate(samples: readonly Sample[]): void {
  if (samples.length !== 2 * radius + 1) throw new Error('Incomplete confluence sequence');
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i], expected = pose(i - radius);
    if (s.frame !== expected.frame || s.seconds !== expected.seconds ||
        s.cameraX !== expected.cameraX || s.portalX !== expected.portalX) {
      throw new Error(`Mismatched camera or clock at frame ${expected.frame}`);
    }
    if (s.canvasAge !== i || s.portalAge !== (i < radius ? i : i - radius)) {
      throw new Error(`Wrong histories at frame ${s.frame} (canvas ${s.canvasAge}, portal ${s.portalAge})`);
    }
    if (!s.png.startsWith('data:image/png;base64,') || s.png === samples[i - 1]?.png) {
      throw new Error(`Missing or repeated image at frame ${s.frame}`);
    }
  }
}
