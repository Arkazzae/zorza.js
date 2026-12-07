// A recording fake device for the post pass tests (taa-pass.test.ts, ssr-pass.test.ts): textures, bind groups,
// uniform writes and render passes as plain records.

import './fakes.ts';

interface Recorded { label: string; destroyed: boolean }

/** A device that records what the post passes create, write and draw (no GPU). */
export function recordingDevice() {
  const textures: (Recorded & { format: string; size: number[] })[] = [];
  const groups: { label: string; entries: { binding: number; resource: unknown }[] }[] = [];
  const writes: Float32Array[] = [];
  const passes: { label: string; scissor: number[] | null; target: unknown; draws: number }[] = [];
  let pipelines = 0, modules = 0;
  const device = {
    createShaderModule: (d: { code: string }) => { modules++; return { code: d.code, getCompilationInfo: async () => ({ messages: [] }) }; },
    createBindGroupLayout: (d: unknown) => ({ layout: d }),
    createPipelineLayout: (d: unknown) => ({ pipelineLayout: d }),
    createRenderPipelineAsync: async (d: unknown) => { pipelines++; return { pipeline: d }; },
    createRenderPipeline: (d: unknown) => { pipelines++; return { pipeline: d }; },
    createSampler: (d: unknown) => ({ sampler: d }),
    createBuffer: (d: { label: string; size: number }) => ({ label: d.label, size: d.size, destroyed: false, destroy() { this.destroyed = true; } }),
    createTexture: (d: { label: string; format: string; size: number[] }) => {
      const t = { label: d.label, format: d.format, size: d.size, destroyed: false, createView: () => ({ of: t }), destroy() { t.destroyed = true; } };
      textures.push(t);
      return t;
    },
    createBindGroup: (d: { label: string; entries: { binding: number; resource: unknown }[] }) => { groups.push(d); return { group: d }; },
    queue: { writeBuffer: (_b: unknown, _o: number, data: ArrayBuffer, offset: number, size: number) => { writes.push(new Float32Array(data.slice(offset, offset + size))); } },
  };
  const encoder = {
    beginRenderPass: (d: { label: string; colorAttachments: { view: unknown }[] }) => {
      const rec = { label: d.label, scissor: null as number[] | null, target: d.colorAttachments[0].view, draws: 0 };
      passes.push(rec);
      return {
        setPipeline() {}, setBindGroup() {},
        setScissorRect(x: number, y: number, w: number, h: number) { rec.scissor = [x, y, w, h]; },
        draw() { rec.draws++; }, end() {},
      };
    },
  };
  return { device: device as unknown as GPUDevice, encoder: encoder as unknown as GPUCommandEncoder, textures, groups, writes, passes, counts: () => ({ pipelines, modules }) };
}

