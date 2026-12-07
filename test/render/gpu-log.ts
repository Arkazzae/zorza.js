// A log of every call the engine makes on the fake WebGPU of fakes.ts: the device's, the queue's, and those of its
// command encoders, passes and bundle encoders, in order. Each line names the call and its arguments: a fake
// resource by its kind and label, bytes by their length and a hash of their contents, a descriptor by its fields.
// Two builds that make the same calls with the same contents give the same log. RFC 22's off-proof uses it: a scene
// without SceneOptions.editable makes exactly the calls it did before an edit slice, and an editable scene never
// edited makes them too, but for what its room for edits adds.
import { installFakeWebGpu, type FakeWebGpu } from './fakes.ts';

/** FNV-1a over the bytes. */
function hash(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

function bytesOf(v: ArrayBuffer | ArrayBufferView): Uint8Array {
  return v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function summary(v: unknown, depth = 0): string {
  if (v === null || v === undefined || typeof v !== 'object') return typeof v === 'function' ? 'fn' : String(v);
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
    const b = bytesOf(v as ArrayBuffer | ArrayBufferView);
    return `bytes(${b.length},${hash(b)})`;
  }
  const o = v as Record<string, unknown>;
  if (typeof o.kind === 'string' && 'label' in o) return `${o.kind}'${String(o.label ?? '')}'`;
  if (Array.isArray(v)) return depth > 5 ? '[…]' : `[${v.map((x) => summary(x, depth + 1)).join(',')}]`;
  if (depth > 5) return '{…}';
  const keys = Object.keys(o).filter((k) => typeof o[k] !== 'function').sort();
  return `{${keys.map((k) => `${k}:${summary(o[k], depth + 1)}`).join(',')}}`;
}

/** What a call returns that the log follows into: its calls are logged under this name. */
const FOLLOW: Readonly<Record<string, string>> = {
  createCommandEncoder: 'encoder', beginRenderPass: 'pass', beginComputePass: 'cpass', createRenderBundleEncoder: 'bundle',
};

function follow<T extends object>(target: T, name: string, log: string[]): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver) as unknown;
      if (prop === 'queue' && value !== null && typeof value === 'object') return follow(value as object, 'queue', log);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        log.push(`${name}.${prop}(${args.map((a) => summary(a)).join(', ')})`);
        const result = (value as (...a: unknown[]) => unknown).apply(t, args);
        const into = FOLLOW[prop];
        return into !== undefined && result !== null && typeof result === 'object' ? follow(result as object, into, log) : result;
      };
    },
  });
}

/** installFakeWebGpu, with every device the engine requests logged into `log`. */
export function installRecordingWebGpu(options: Parameters<typeof installFakeWebGpu>[0] = {}): { fake: FakeWebGpu; log: string[] } {
  const fake = installFakeWebGpu(options);
  const log: string[] = [];
  const gpu = (navigator as unknown as { gpu: { requestAdapter: () => Promise<Record<string, unknown>> } }).gpu;
  const requestAdapter = gpu.requestAdapter.bind(gpu);
  gpu.requestAdapter = async () => {
    const adapter = await requestAdapter();
    const requestDevice = (adapter.requestDevice as (d?: unknown) => Promise<object>).bind(adapter);
    return { ...adapter, requestDevice: async (d?: unknown) => follow(await requestDevice(d), 'device', log) };
  };
  return { fake, log };
}
