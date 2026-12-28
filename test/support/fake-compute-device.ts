// A WebGPU device for the zorzajs/gi/gpu hosts under Node: buffers keep the bytes written and copied to them, and
// every submitted pass is recorded with its pipeline and workgroup count. No shader runs.

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
g.GPUMapMode ??= { READ: 1, WRITE: 2 };

export interface FakeBuffer {
  readonly label: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  destroyed: boolean;
}

export function fakeComputeDevice(limit = 2 ** 27, maxBufferSize = 2 ** 30) {
  const buffers: FakeBuffer[] = [];
  const passes: { entry: string; groups: number; rows: number }[] = [];
  const clears: string[] = [];
  const device = {
    limits: { maxStorageBufferBindingSize: limit, maxBufferSize, maxComputeWorkgroupsPerDimension: 65535 },
    createBuffer(d: { label: string; size: number }) {
      const bytes = new Uint8Array(d.size);
      const buffer = {
        label: d.label, bytes, destroyed: false, destroy() { buffer.destroyed = true; },
        mapAsync: () => Promise.resolve(), getMappedRange: (at = 0, size = d.size - at) => bytes.buffer.slice(at, at + size), unmap() {},
      };
      buffers.push(buffer);
      return buffer;
    },
    createBindGroupLayout: (d: unknown) => d,
    createPipelineLayout: (d: unknown) => d,
    createBindGroup(d: { entries: { resource: { buffer: FakeBuffer } }[] }) {
      for (const entry of d.entries) if (entry.resource.buffer.destroyed) throw new Error('bind group of a destroyed buffer');
      return d;
    },
    createShaderModule: () => ({ getCompilationInfo: () => Promise.resolve({ messages: [] }) }),
    createComputePipelineAsync: (d: { compute: { entryPoint: string } }) => Promise.resolve({ entry: d.compute.entryPoint }),
    createRenderPipelineAsync: () => Promise.resolve({ entry: 'present', getBindGroupLayout: () => ({}) }),
    createCommandEncoder() {
      const work: (() => void)[] = [];
      let entry = '';
      const pass = {
        setPipeline(p: { entry: string }) { entry = p.entry; }, setBindGroup() {}, end() {}, draw() { passes.push({ entry, groups: 1, rows: 1 }); },
        dispatchWorkgroups(groups: number, rows = 1) {
          const name = entry;
          // As a real device, which drops the whole submission.
          if (Math.max(groups, rows) > 65535) throw new Error(`${name}: ${groups} × ${rows} workgroups, above 65535 in a dimension`);
          work.push(() => passes.push({ entry: name, groups, rows }));
        },
      };
      return {
        beginComputePass: () => pass,
        beginRenderPass: () => pass,
        clearBuffer(buffer: FakeBuffer) { work.push(() => { buffer.bytes.fill(0); clears.push(buffer.label); }); },
        copyBufferToBuffer(from: FakeBuffer, a: number, to: FakeBuffer, b: number, size: number) {
          work.push(() => to.bytes.set(from.bytes.subarray(a, a + size), b));
        },
        finish: () => work,
      };
    },
    queue: {
      submit(list: (() => void)[][]) { for (const commands of list) for (const command of commands) command(); },
      onSubmittedWorkDone: () => Promise.resolve(),
      writeBuffer(target: FakeBuffer, offset: number, data: ArrayBuffer | ArrayBufferView, dataOffset = 0, size?: number) {
        if (target.destroyed) throw new Error(`write to destroyed ${target.label}`);
        const unit = ArrayBuffer.isView(data) ? (data as Uint32Array).BYTES_PER_ELEMENT : 1;
        const source = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset + dataOffset * unit, size === undefined ? data.byteLength - dataOffset * unit : size * unit)
          : new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset);
        target.bytes.set(source, offset);
      },
    },
  };
  const all = (label: string): FakeBuffer[] => buffers.filter(b => b.label === label);
  return { device: device as unknown as GPUDevice, buffers, passes, clears, all };
}
