// Benchmark-only selector. One invocation owns one (instance, node) bit. Ancestor checks
// trade repeated arithmetic for a single dispatch with deterministic output and no atomics.
import { prepareView, type ClusterLodHierarchy, type ClusterLodInstance, type ClusterLodSelection, type ClusterLodView } from './selector.ts';

const source = `
struct Node {
  sphere: vec4f,
  error: f32,
  parent: u32,
  leaf: u32,
  pad: u32,
}
struct View {
  world: mat4x4f,
  eyeNear: vec4f,
  dirScale: vec4f,
  pixelsLimitPerspective: vec4f,
}
@group(0) @binding(0) var<storage, read> nodes: array<Node>;
@group(0) @binding(1) var<storage, read> views: array<View>;
@group(0) @binding(2) var<storage, read_write> bits: array<u32>;

fn accepts(id: u32, v: View) -> bool {
  let n = nodes[id];
  if n.leaf != 0u { return true; }
  let scale = v.dirScale.w;
  let radius = n.sphere.w * scale;
  let d = (v.world * vec4f(n.sphere.xyz, 1)).xyz - v.eyeNear.xyz;
  let depth = dot(d, v.dirScale.xyz);
  let nearest = depth - radius;
  if !(nearest > v.eyeNear.w) { return false; }
  let p = v.pixelsLimitPerspective;
  let e = n.error * scale;
  if p.z == 0 { return e * p.x <= p.y; }
  let radial = (length(d - depth * v.dirScale.xyz) + radius) / nearest;
  return (e / nearest) * p.x * sqrt(1 + radial * radial) <= p.y;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) i: vec3u) {
  let count = arrayLength(&nodes);
  if i.x >= count { return; }
  let v = views[i.y];
  var take = accepts(i.x, v);
  var parent = nodes[i.x].parent;
  while take && parent != 0xffffffffu {
    take = !accepts(parent, v);
    parent = nodes[parent].parent;
  }
  bits[i.y * count + i.x] = select(0u, 1u, take);
}`;

export function traversal(tree: ClusterLodHierarchy) {
  const size = tree.nodes.length;
  const parent = new Uint32Array(size).fill(0xffffffff);
  const order: number[] = [];
  const stack = [tree.root];
  while (stack.length) {
    const id = stack.pop()!;
    if (!Number.isInteger(id) || id < 0 || id >= size) throw Error('Invalid cluster LOD child');
    order.push(id);
    const children = tree.nodes[id].children;
    for (let k = children.length - 1; k >= 0; k--) {
      const child = children[k];
      if (parent[child] !== 0xffffffff || child === tree.root) throw Error('Invalid cluster LOD refinement');
      parent[child] = id;
      stack.push(child);
    }
  }
  if (order.length !== size) throw Error('Unreachable cluster LOD node');
  return { order, parent };
}

export async function gpuSelector(device: GPUDevice, tree: ClusterLodHierarchy, placements: readonly ClusterLodInstance[]) {
  const { order, parent } = traversal(tree);
  const n = tree.nodes.length;
  const table = new Float32Array(n * 8);
  const u = new Uint32Array(table.buffer);
  for (const [id, node] of tree.nodes.entries()) {
    table.set(node.bounds.center, id * 8);
    table[id * 8 + 3] = node.bounds.radius;
    table[id * 8 + 4] = node.error;
    u[id * 8 + 5] = parent[id];
    u[id * 8 + 6] = Number(!node.children.length);
  }
  const constants = new Float32Array(placements.length * 28);
  const data = new Float64Array(9);
  const bytes = 4 * n * placements.length;
  const cuts = placements.map(() => ({ nodes: new Uint32Array(n), triangles: 0, count: 0, original: false }));
  const pipeline = await device.createComputePipelineAsync({
    label: 'Cluster LOD projected cuts', layout: 'auto', compute: { module: device.createShaderModule({ code: source }), entryPoint: 'main' },
  });
  const input = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const nodes = device.createBuffer({ size: table.byteLength, usage: input });
  const views = device.createBuffer({ size: constants.byteLength, usage: input });
  const bits = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
    entries: [nodes, views, bits].map((buffer, binding) => ({ binding, resource: { buffer } })) });
  device.queue.writeBuffer(nodes, 0, table);

  async function select(view: ClusterLodView, limit: number): Promise<ClusterLodSelection[]> {
    if (!Number.isFinite(limit) || limit < 0) throw Error('Invalid cluster LOD error limit');
    for (const [i, placement] of placements.entries()) {
      if (!prepareView(data, view, placement)) throw Error('Invalid cluster LOD projection');
      const base = i * 28;
      constants.set(placement.matrix, base);
      constants.set([data[0], data[1], data[2], data[8], data[3], data[4], data[5], data[6],
        data[7], limit, Number(view.projection === 'perspective'), 0], base + 16);
    }
    device.queue.writeBuffer(views, 0, constants);
    const cmd = device.createCommandEncoder();
    const pass = cmd.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(n / 64), placements.length);
    pass.end();
    cmd.copyBufferToBuffer(bits, 0, read, 0, bytes);
    device.queue.submit([cmd.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    try {
      const flags = new Uint32Array(read.getMappedRange());
      for (const [i, cut] of cuts.entries()) {
        cut.count = cut.triangles = 0;
        for (const id of order) {
          if (!flags[i * n + id]) continue;
          cut.nodes[cut.count++] = id;
          cut.triangles += tree.nodes[id].indexCount / 3;
        }
        if (!cut.count) throw Error('Empty GPU cut');
      }
    } finally { read.unmap(); }
    return cuts;
  }

  return { select, bytes: table.byteLength + constants.byteLength + 2 * bytes, readBytes: bytes,
    destroy() { for (const buffer of [nodes, views, bits, read]) buffer.destroy(); } };
}
