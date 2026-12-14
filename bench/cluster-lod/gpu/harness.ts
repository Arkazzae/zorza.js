// The __zorza record tools/shot.ts reads, a WebGPU device whose uncaptured errors are counted, and a frame
// ticker that keeps __zorza.frame moving after the page's own work, as shot.ts expects.

export interface Harness {
  ready: boolean;
  error: string | null;
  frame: number;
  stats: Record<string, unknown>;
  gpuErrors: string[];
}

export const harness: Harness = { ready: false, error: null, frame: 0, stats: {}, gpuErrors: [] };
(globalThis as unknown as { __zorza: Harness }).__zorza = harness;

export function fail(message: string): void {
  if (harness.error === null) harness.error = message;
  else harness.error += '\n' + message;
  const el = document.getElementById('error');
  if (el) { el.textContent = harness.error; el.style.display = 'block'; }
  console.error(message);
}

export function failure(e: unknown): void {
  fail(e instanceof Error ? e.stack ?? e.message : String(e));
}

/** Marks the page ready and keeps the frame counter moving for shot.ts's measured frames. */
export function finish(): void {
  harness.ready = true;
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

export async function gpuDevice(features: readonly GPUFeatureName[] = []): Promise<GPUDevice> {
  if (!navigator.gpu) throw new Error('WebGPU is not available');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('No WebGPU adapter');
  const wanted = features.filter(f => adapter.features.has(f));
  const device = await adapter.requestDevice({ requiredFeatures: wanted });
  harness.stats.adapter = { description: adapter.info.description, vendor: adapter.info.vendor, architecture: adapter.info.architecture, features: wanted };
  device.addEventListener('uncapturederror', event => {
    const message = (event as GPUUncapturedErrorEvent).error.message;
    harness.gpuErrors.push(message);
    harness.stats.gpuErrors = harness.gpuErrors.length;
  });
  harness.stats.gpuErrors = 0;
  return device;
}

/** Reads a GPU buffer back. Tests only: the frame path never calls this. */
export async function readBuffer(device: GPUDevice, source: GPUBuffer, bytes: number, offset = 0): Promise<ArrayBuffer> {
  const staging = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(source, offset, staging, 0, bytes);
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const copy = staging.getMappedRange().slice(0);
  staging.destroy();
  return copy;
}

export async function fetchWords(name: string): Promise<Uint32Array> {
  const response = await fetch(name);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  return new Uint32Array(await response.arrayBuffer());
}

export const delay = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
