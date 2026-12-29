// The check a browser makes at each draw that the fake WebGPU device leaves out: the bind group set at each index has
// the layout the pipeline was made with. Wrap the device before the engine asks for its adapter's.

interface Entry { binding: number; visibility: number; buffer?: object; texture?: object; sampler?: object; storageTexture?: object }
type Call = (...args: unknown[]) => unknown;
type Recorder = Record<string, Call | undefined>;

const signature = (entries: readonly Entry[]): string => JSON.stringify([...entries].sort((a, b) => a.binding - b.binding)
  .map((e) => [e.binding, e.visibility, e.buffer, e.texture, e.sampler, e.storageTexture]));

function watch(device: Record<string, Call>, refused: Set<string>): void {
  const layouts = new WeakMap<object, string>(), groups = new WeakMap<object, object>();
  const pipelineLayouts = new WeakMap<object, readonly (object | null)[]>(), pipelines = new WeakMap<object, { label?: string; layout: object }>();
  const wrap = (name: string, keep: (made: object, desc: never) => void): void => {
    const real = device[name]!.bind(device);
    device[name] = (desc) => {
      const made = real(desc);
      keep(made as object, desc as never);
      return made;
    };
  };
  wrap('createBindGroupLayout', (made, d: { entries: Entry[] }) => layouts.set(made, signature(d.entries)));
  wrap('createPipelineLayout', (made, d: { bindGroupLayouts: (object | null)[] }) => pipelineLayouts.set(made, d.bindGroupLayouts));
  wrap('createBindGroup', (made, d: { layout: object }) => groups.set(made, d.layout));
  const make = device.createRenderPipelineAsync!.bind(device);
  device.createRenderPipelineAsync = async (d) => {
    const pipeline = await make(d) as object;
    pipelines.set(pipeline, d as { label?: string; layout: object });
    return pipeline;
  };
  const check = (encoder: Recorder, pass: string): Recorder => {
    const bound: (object | undefined)[] = [];
    let current: object | null = null;
    const out = Object.create(encoder) as Recorder;
    out.setPipeline = (p) => { current = p as object; encoder.setPipeline!(p); };
    out.setBindGroup = (i, g, ...rest) => { bound[i as number] = g as object; encoder.setBindGroup!(i, g, ...rest); };
    for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']) {
      const draw = encoder[name];
      if (draw === undefined) continue;
      out[name] = (...args) => {
        const pipeline = current === null ? undefined : pipelines.get(current);
        for (const [i, layout] of (pipeline === undefined ? [] : pipelineLayouts.get(pipeline.layout) ?? []).entries()) {
          if (layout === null) continue;
          const group = bound[i], has = group === undefined ? undefined : groups.get(group);
          if (has === undefined || layouts.get(has) !== layouts.get(layout)) refused.add(`${pass}: ${pipeline!.label} group ${i}`);
        }
        draw.call(encoder, ...args);
      };
    }
    out.executeBundles = (list) => { bound.length = 0; current = null; encoder.executeBundles!(list); };
    return out;
  };
  const bundle = device.createRenderBundleEncoder!.bind(device);
  device.createRenderBundleEncoder = (d) => check(bundle(d) as Recorder, `bundle ${(d as { label?: string }).label}`);
  const commands = device.createCommandEncoder!.bind(device);
  device.createCommandEncoder = (d) => {
    const encoder = commands(d) as Recorder, begin = encoder.beginRenderPass!.bind(encoder);
    encoder.beginRenderPass = (p) => check(begin(p) as Recorder, `pass ${(p as { label?: string }).label}`);
    return encoder;
  };
}

/** Watches every device the installed fake's adapter gives from now on; returns what a browser would have refused. */
export function watchDrawLayouts(): Set<string> {
  const refused = new Set<string>(), gpu = navigator.gpu as unknown as { requestAdapter: Call };
  const request = gpu.requestAdapter;
  gpu.requestAdapter = async (...args) => {
    const adapter = await request(...args) as { requestDevice: Call }, give = adapter.requestDevice.bind(adapter);
    adapter.requestDevice = async (d) => {
      const device = await give(d) as Record<string, Call>;
      watch(device, refused);
      return device;
    };
    return adapter;
  };
  return refused;
}
