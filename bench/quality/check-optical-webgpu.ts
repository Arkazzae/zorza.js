import { applyReferenceOptics } from '../shared/optical-reference.ts';
import { createOpticalWebGpu } from '../shared/optical-webgpu.ts';

function halfToNumber(bits: number): number {
  const sign = bits >= 0x8000 ? -1 : 1;
  const exponent = (bits >>> 10) & 31, fraction = bits & 1023;
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * (exponent ? (1 + fraction / 1024) * 2 ** (exponent - 15) : fraction * 2 ** -24);
}

/** Compares the same synthetic linear HDR and eye depth on CPU and GPU. */
export async function checkOpticalWebGpu(): Promise<{ cases: number; maxLinearError: number }> {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('S6 optical check needs a WebGPU adapter');
  const device = await adapter.requestDevice();
  const width = 64, height = 108, pixels = width * height;
  const rgba = new Float32Array(pixels * 4), rgb = new Float32Array(pixels * 3);
  const eye = new Float32Array(pixels);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x;
    eye[p] = y < 36 ? 6 : y < 72 ? 12 : 24;
    const point = Math.abs(x - 16) < 1 && Math.abs(y - 54) < 1;
    const brightness = x < 32 ? 0.02 : 0.45;
    for (let c = 0; c < 3; c++) rgba[p * 4 + c] = rgb[p * 3 + c] = point ? 6 - c : brightness;
    rgba[p * 4 + 3] = 1;
  }
  const usage = GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING;
  const color = device.createTexture({ size: [width, height], format: 'rgba32float', usage });
  const depth = device.createTexture({ size: [width, height], format: 'r32float', usage });
  const colorView = color.createView(), depthView = depth.createView();
  const bytesPerRow = width * 8;
  const read = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  let maxLinearError = 0;
  const variants = [{ bloom: true, dof: false }, { bloom: false, dof: true }, { bloom: true, dof: true }];
  try {
    device.queue.writeTexture({ texture: color }, rgba, { bytesPerRow: width * 16 }, [width, height]);
    device.queue.writeTexture({ texture: depth }, eye, { bytesPerRow: width * 4 }, [width, height]);
    for (const effects of variants) {
      const expected = applyReferenceOptics(rgb, eye, width, height, effects);
      const pass = await createOpticalWebGpu(device, width, height, effects.bloom,
        effects.dof ? { mode: 'linear-metres', near: 0.1, far: 100 } : undefined);
      try {
        const encoder = device.createCommandEncoder();
        pass.encode(encoder, colorView, effects.dof ? depthView : undefined);
        encoder.copyTextureToBuffer({ texture: pass.output }, { buffer: read, bytesPerRow }, [width, height]);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const samples = new Uint16Array(read.getMappedRange());
        for (let p = 0; p < pixels; p++) for (let c = 0; c < 3; c++) {
          maxLinearError = Math.max(maxLinearError, Math.abs(halfToNumber(samples[p * 4 + c]) - expected[p * 3 + c]));
        }
        read.unmap();
      } finally {
        pass.destroy();
      }
    }
    // At the fixture's peak radiance of six, one rgba16float step is 2^-8.
    // The CPU reference keeps its intermediate values in float32.
    if (!(maxLinearError <= 2 ** -8)) throw new Error(`S6 GPU optical response differs from the CPU reference by ${maxLinearError}`);
    return { cases: variants.length, maxLinearError };
  } finally {
    read.destroy();
    color.destroy();
    depth.destroy();
    device.destroy();
  }
}
