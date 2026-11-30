// Proof that a measured window rendered: the driver reads this after every
// window and rejects the launch when the GPU device or the WebGL context was
// lost. Installed before any engine module loads, so it sees every device and
// every WebGL context the engine creates:
//   - each WebGPU device: `lost` (reason and message) and uncaptured GPU
//     errors (counted, with the last message);
//   - each canvas that gets a WebGL context: `webglcontextlost`.
// None of this runs per frame.

export interface Health {
  /** `reason: message` of the first lost WebGPU device, or null. */
  deviceLost: string | null;
  /** WebGL contexts lost so far. */
  contextLost: number;
  /** Uncaptured WebGPU errors (validation, out of memory, internal) so far. */
  gpuErrors: number;
  lastGpuError: string | null;
}

export function installHealthWatch(): Health {
  const health: Health = { deviceLost: null, contextLost: 0, gpuErrors: 0, lastGpuError: null };
  if (typeof GPUAdapter !== 'undefined') {
    const requestDevice = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, desc?: GPUDeviceDescriptor) {
      const device = await requestDevice.call(this, desc);
      void device.lost.then(info => { health.deviceLost ??= `${info.reason}: ${info.message}`.slice(0, 500); });
      device.addEventListener('uncapturederror', ev => {
        health.gpuErrors++;
        health.lastGpuError = String((ev as GPUUncapturedErrorEvent).error?.message ?? 'unknown').slice(0, 500);
      });
      return device;
    };
  }
  if (typeof HTMLCanvasElement !== 'undefined') {
    const watched = new WeakSet<HTMLCanvasElement>();
    const getContext = HTMLCanvasElement.prototype.getContext as (this: HTMLCanvasElement, type: string, ...rest: unknown[]) => RenderingContext | null;
    (HTMLCanvasElement.prototype as unknown as { getContext: typeof getContext }).getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      const ctx = getContext.call(this, type, ...rest);
      if (ctx && (type === 'webgl' || type === 'webgl2') && !watched.has(this)) {
        watched.add(this);
        this.addEventListener('webglcontextlost', () => { health.contextLost++; });
      }
      return ctx;
    };
  }
  return health;
}
