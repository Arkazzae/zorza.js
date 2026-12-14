// Decision C4 gate: the WGSL rule, run in compute passes, selects exactly the clusters the TypeScript selector
// (dag/select.ts over accepts() of selector.ts) selects, for 1,000 random cameras per fixture, except clusters
// whose produced-by or belongs-to group projects to within 0.01% of τ. The results are read back here only,
// in this test page; the draw path never reads back.
//
// Parameters: fixtures=ridge,sphere,torus  cases=1000  seed=  break=radial|scale|near|parent (a deliberate fault).
import { createClusterLodDagSelector } from '../dag/select.ts';
import { prepareView, type ClusterLodInstance, type ClusterLodView } from '../selector.ts';
import { randomCase, seeded } from './cameras.ts';
import { fail, failure, fetchWords, finish, gpuDevice, harness, readBuffer } from './harness.ts';
import { NONE, poolSelectionDag, readClusterLodPool, type PoolView } from './pool.ts';
import { POOL_WGSL, ruleSource } from './rule.wgsl.ts';

const params = new URLSearchParams(location.search);
const fault = params.get('break');
const BAND = 1e-4;
/** Bytes of one case: LodView (48) and LodInstance (64). */
const CASE_BYTES = 112;

const shader = (rule: string) => /* wgsl */ `
@group(0) @binding(0) var<storage, read> pool: array<u32>;
${POOL_WGSL}
${rule}
struct Case { view: LodView, inst: LodInstance }
@group(0) @binding(1) var<storage, read> cases: array<Case>;
@group(0) @binding(2) var<storage, read_write> accepted: array<u32>;
@group(0) @binding(3) var<storage, read_write> drawn: array<u32>;

@compute @workgroup_size(64)
fn groups(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if g >= poolGroupCount() { return; }
  let k = cases[id.y];
  accepted[id.y * poolGroupCount() + g] = select(0u, 1u, lodGroupAccepts(g, k.inst, k.view));
}

@compute @workgroup_size(64)
fn clusters(@builtin(global_invocation_id) id: vec3u) {
  let c = id.x;
  let n = poolClusterCount();
  if c >= n { return; }
  let at = poolClusterAt(c);
  let produced = pool[at + 4u];
  let belongs = pool[at + 5u];
  let base = id.y * poolGroupCount();
  let producedAccepts = produced == NONE || accepted[base + produced] != 0u;
  let belongsAccepts = belongs != NONE && accepted[base + belongs] != 0u;
  drawn[id.y * n + c] = select(0u, 1u, lodDrawn(producedAccepts, belongsAccepts));
}`;

interface Case {
  readonly view: ClusterLodView;
  readonly instance?: ClusterLodInstance;
  readonly tau: number;
  readonly nearSwitch: boolean;
  readonly atSwitch: boolean;
}

/**
 * Seeded cases. Every second one puts τ near the switch of a random group, found by bisection: half of those
 * within ±28% of it, the other half on it, so that float32 and float64 disagree inside the 0.01% band.
 */
function makeCases(pool: PoolView, count: number, seed: number): Case[] {
  const dag = poolSelectionDag(pool), selector = createClusterLodDagSelector(dag), random = seeded(seed), list: Case[] = [];
  for (let n = 0; list.length < count; n++) {
    const made = randomCase(random, pool.sphere.center, pool.sphere.radius);
    // Both sides see the same float32 eye, near plane, matrix and τ, so input rounding causes no difference.
    const view: ClusterLodView = { ...made.view, position: Array.from(made.view.position, Math.fround), near: Math.fround(made.view.near) };
    const instance = made.instance && { matrix: Array.from(made.instance.matrix, Math.fround) };
    let tau = made.tau;
    const nearSwitch = n % 4 === 1, atSwitch = n % 4 === 3;
    if (nearSwitch || atSwitch) {
      const g = Math.floor(random() * pool.groupCount);
      let low = Math.log(1e-6), high = Math.log(1e9);
      if (selector.select(view, instance, Math.exp(high)).original || !selector.accepted[g]) continue;
      for (let step = 0; step < 40; step++) {
        const mid = (low + high) / 2;
        selector.select(view, instance, Math.exp(mid));
        if (selector.accepted[g]) high = mid; else low = mid;
      }
      tau = Math.exp(high) * (nearSwitch ? Math.exp((random() - 0.5) * 0.5) : 1);
    }
    tau = Math.fround(tau);
    if (selector.select(view, instance, tau).original) continue;
    list.push({ view, instance, tau, nearSwitch, atSwitch });
  }
  return list;
}

function packCases(cases: readonly Case[]): ArrayBuffer {
  const buffer = new ArrayBuffer(cases.length * CASE_BYTES), f = new Float32Array(buffer), u = new Uint32Array(buffer);
  const data = new Float64Array(9);
  cases.forEach((k, i) => {
    if (!prepareView(data, k.view, k.instance)) throw new Error(`case ${i}: invalid view`);
    const at = (i * CASE_BYTES) / 4;
    f.set([data[0], data[1], data[2], data[8], data[3], data[4], data[5], data[7], k.tau], at);
    u[at + 9] = k.view.projection === 'perspective' ? 1 : 0;
    const m = k.instance?.matrix ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    f.set([m[0], m[1], m[2], data[6], m[4], m[5], m[6], 0, m[8], m[9], m[10], 0, m[12], m[13], m[14], 0], at + 12);
  });
  return buffer;
}

async function runFixture(device: GPUDevice, name: string, count: number, seed: number) {
  const pool = readClusterLodPool(await fetchWords(`${name}.zclp`));
  const G = pool.groupCount, C = pool.clusterCount;
  const cases = makeCases(pool, count, seed);
  const module = device.createShaderModule({ code: shader(ruleSource(fault)) });
  const groupPipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'groups' } });
  const clusterPipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'clusters' } });
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const poolBuffer = device.createBuffer({ size: pool.words.byteLength, usage: storage });
  device.queue.writeBuffer(poolBuffer, 0, pool.words);
  const caseData = packCases(cases);
  const caseBuffer = device.createBuffer({ size: caseData.byteLength, usage: storage });
  device.queue.writeBuffer(caseBuffer, 0, caseData);
  const accepted = device.createBuffer({ size: 4 * G * cases.length, usage: storage });
  const drawn = device.createBuffer({ size: 4 * C * cases.length, usage: storage });
  const bind = (pipeline: GPUComputePipeline, buffers: GPUBuffer[], bindings: number[]) => device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0), entries: buffers.map((buffer, i) => ({ binding: bindings[i], resource: { buffer } })),
  });
  const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
  pass.setPipeline(groupPipeline);
  pass.setBindGroup(0, bind(groupPipeline, [poolBuffer, caseBuffer, accepted], [0, 1, 2]));
  pass.dispatchWorkgroups(Math.ceil(G / 64), cases.length);
  pass.setPipeline(clusterPipeline);
  pass.setBindGroup(0, bind(clusterPipeline, [poolBuffer, accepted, drawn], [0, 2, 3]));
  pass.dispatchWorkgroups(Math.ceil(C / 64), cases.length);
  pass.end();
  device.queue.submit([encoder.finish()]);
  const gpuAccepted = new Uint32Array(await readBuffer(device, accepted, accepted.size));
  const gpuDrawn = new Uint32Array(await readBuffer(device, drawn, drawn.size));
  for (const b of [poolBuffer, caseBuffer, accepted, drawn]) b.destroy();

  const selector = createClusterLodDagSelector(poolSelectionDag(pool));
  const producedBy = new Int32Array(C), belongsTo = new Int32Array(C);
  for (let c = 0; c < C; c++) {
    const r = pool.cluster(c);
    producedBy[c] = r.producedBy === NONE ? -1 : r.producedBy;
    belongsTo[c] = r.belongsTo === NONE ? -1 : r.belongsTo;
  }
  const leaves = producedBy.filter(g => g < 0).length, roots = pool.roots.length;
  const tally = { cases: cases.length, perspective: 0, orthographic: 0, instanced: 0, nearSwitch: 0, atSwitch: 0, fullDetail: 0, coarsest: 0, mixed: 0,
    groupDecisions: 0, groupsInBand: 0, groupMismatchesInBand: 0, groupMismatchesOutside: 0,
    clusterDecisions: 0, clusterMismatchesExcused: 0, clusterMismatchesOutside: 0 };
  const examples: unknown[] = [];
  const set = new Uint8Array(C);
  cases.forEach((k, i) => {
    tally[k.view.projection === 'perspective' ? 'perspective' : 'orthographic']++;
    if (k.instance) tally.instanced++;
    if (k.nearSwitch) tally.nearSwitch++;
    if (k.atSwitch) tally.atSwitch++;
    selector.select(k.view, k.instance, k.tau * (1 - BAND));
    const low = selector.accepted.slice();
    selector.select(k.view, k.instance, k.tau * (1 + BAND));
    const high = selector.accepted.slice();
    const cut = selector.select(k.view, k.instance, k.tau);
    set.fill(0);
    for (let n = 0; n < cut.count; n++) set[cut.clusters[n]] = 1;
    if (cut.count === leaves && cut.triangles === pool.sourceTriangles) tally.fullDetail++;
    else if (cut.count === roots && Array.from(pool.roots).every(c => set[c])) tally.coarsest++;
    else tally.mixed++;
    const inBand = (g: number) => g >= 0 && low[g] !== high[g];
    for (let g = 0; g < G; g++) {
      tally.groupDecisions++;
      if (inBand(g)) tally.groupsInBand++;
      if (gpuAccepted[i * G + g] === selector.accepted[g]) continue;
      if (inBand(g)) tally.groupMismatchesInBand++;
      else {
        tally.groupMismatchesOutside++;
        if (examples.length < 8) examples.push({ case: i, group: g, typescript: selector.accepted[g], wgsl: gpuAccepted[i * G + g], tau: k.tau, view: k.view, instance: k.instance });
      }
    }
    for (let c = 0; c < C; c++) {
      tally.clusterDecisions++;
      if (gpuDrawn[i * C + c] === set[c]) continue;
      if (inBand(producedBy[c]) || inBand(belongsTo[c])) tally.clusterMismatchesExcused++;
      else tally.clusterMismatchesOutside++;
    }
  });
  return { name, groups: G, clusters: C, ...tally, examples };
}

async function main() {
  const device = await gpuDevice();
  const names = (params.get('fixtures') ?? 'ridge,sphere,torus').split(',');
  const count = Number(params.get('cases') ?? 1000), seed = Number(params.get('seed') ?? 0xc4c4);
  const results = [];
  for (const [i, name] of names.entries()) results.push(await runFixture(device, name, count, seed + i));
  harness.stats.fault = fault;
  harness.stats.results = results;
  for (const r of results) {
    if (r.groupMismatchesOutside || r.clusterMismatchesOutside) {
      fail(`${r.name}: the WGSL rule differs from the TypeScript selector outside the ${BAND * 100}% band: `
        + `${r.groupMismatchesOutside} group and ${r.clusterMismatchesOutside} cluster decisions`);
    }
  }
  finish();
}

main().catch(failure);
