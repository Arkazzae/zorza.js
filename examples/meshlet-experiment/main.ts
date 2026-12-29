// GPU meshlet selection and a visibility buffer against the engine's Cluster LOD, WebGPU only. The page checks that the
// compute cut is the engine's cut, that the three paths draw the same picture and motion, masks, the hybrid box and the
// overflow rules; ?bench=1 times the passes at 1920 × 1080 over a heavy field.
//   node tools/build.ts && node tools/shot.ts --page examples/meshlet-experiment/index.html --url-params "check=1"

import { createCamera, lookAt, updateCamera, type Camera } from '../../src/scene-contract/camera.ts';
import { check, checks as results, fail, finishChecks, harness } from '../lifecycle/harness.ts';
import { cut, errorFactor, meshletMesh, type MeshletInstance } from './meshlets.ts';
import { createMeshletRenderer, type DrawOptions, type Mode } from './renderer.ts';
import { clusterTorus, field } from './shapes.ts';

const params = new URLSearchParams(location.search);
const BENCH = params.has('bench');
const [WIDTH, HEIGHT] = BENCH ? [1920, 1080] : [640, 400];
const PIXEL_ERROR = 1, CAPACITY = 1 << 18;

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  canvas.width = WIDTH; canvas.height = HEIGHT;
  if (params.get('backend') === 'webgl2') {
    // No compute passes and no storage buffers: there is nothing to run.
    check('unsupported on WebGL 2', true, {});
    finishChecks();
    const idle = (): void => { harness.frame++; requestAnimationFrame(idle); };
    requestAnimationFrame(idle);
    return;
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (adapter === null) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [],
  });
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (e) => { errors.push((e as GPUUncapturedErrorEvent).error.message); console.error((e as GPUUncapturedErrorEvent).error.message); });
  const context = canvas.getContext('webgpu') as GPUCanvasContext;
  context.configure({ device, format: 'rgba8unorm', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });

  const started = performance.now();
  const sources = BENCH ? [clusterTorus('solid', 384, 224, 1), clusterTorus('cut', 256, 160, 2)] : [clusterTorus('solid', 160, 96, 1), clusterTorus('cut', 128, 80, 2)];
  const buildMs = performance.now() - started;
  const meshes = sources.map((m, i) => meshletMesh(m, i === 1));
  const byMesh = (list: MeshletInstance[]): MeshletInstance[] => [...list].sort((a, b) => a.mesh - b.mesh);
  const instances = byMesh(BENCH ? field(24, 16) : field(8, 5));
  const content = { sources, meshes, instances, width: WIDTH, height: HEIGHT, capacity: CAPACITY, pixelError: PIXEL_ERROR };
  const renderer = await createMeshletRenderer(device, content);
  renderer.setInstances(instances, instances);

  const camera = createCamera({ position: [0, 4, 7], target: [0, 0, -8], near: 0.05 });
  const views: Record<string, [number, number, number, number, number, number]> = {
    field: [0, 4, 7, 0, 0, -8],
    close: [instances[0].position[0] + 0.3, 1.6, instances[0].position[2] + 2.2, instances[0].position[0], 0.8, instances[0].position[2]],
    far: [6, 14, 30, 0, 0, -10],
  };
  const look = (name: string): Camera => {
    lookAt(camera, ...views[name]);
    updateCamera(camera, WIDTH, HEIGHT);
    return camera;
  };
  const show = (options: DrawOptions, previous?: Float32Array, of = renderer): void => of.draw(camera, options, previous, context.getCurrentTexture());

  if (BENCH) return bench();
  if (params.has('check')) return checks();
  interactive();

  function interactive(): void {
    let mode: Mode = 'visibility', debug = false, last = new Float32Array(16);
    addEventListener('keydown', (e) => {
      if (e.key === '1') mode = 'lod';
      else if (e.key === '2') mode = 'forward';
      else if (e.key === '3') mode = 'visibility';
      else if (e.key === 'c') debug = !debug;
    });
    const status = document.getElementById('status')!;
    const tick = (now: number): void => {
      harness.frame++;
      lookAt(camera, Math.sin(now / 4000) * 8, 4, 7, 0, 0, -8);
      updateCamera(camera, WIDTH, HEIGHT);
      show({ mode, cull: 3, guard: true, debug }, last);
      last = new Float32Array(camera.viewProj);
      status.textContent = `${mode} (keys 1, 2, 3; c colours clusters)`;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    harness.ready = true;
  }

  /** A triangle of an instance as text, from its lowest corner on, so that a copy of it in another range is equal. */
  function triangles(out: Set<string>, instance: number, first: number, count: number): void {
    const indices = meshes[instances[instance].mesh].indices;
    for (let i = first; i < first + count; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      out.add(a < b && a < c ? `${instance}:${a},${b},${c}` : b < c ? `${instance}:${b},${c},${a}` : `${instance}:${c},${a},${b}`);
    }
  }
  function differences(a: Set<string>, b: Set<string>): number {
    let n = 0;
    for (const x of a) if (!b.has(x)) n++;
    for (const x of b) if (!a.has(x)) n++;
    return n;
  }

  async function checks(): Promise<void> {
    const rgba = async (of = renderer): Promise<Uint8Array> => new Uint8Array(await of.read('colour'));
    const differ = (a: Uint8Array, b: Uint8Array, tolerance: number): number => {
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > tolerance) n++;
      return n;
    };
    const covered = (p: Uint8Array): number => {
      let n = 0;
      for (let i = 0; i < p.length; i += 4) if (!(p[i] < 8 && p[i + 1] < 10 && p[i + 2] < 12)) n++;
      return n;
    };

    // The compute cut against the engine's own, triangle for triangle.
    for (const name of Object.keys(views)) {
      look(name);
      show({ mode: 'lod', cull: 1 });
      const engine = new Set<string>();
      for (const d of renderer.cpuDraws) triangles(engine, d.instance, d.first - renderer.indexBase[instances[d.instance].mesh], d.count);
      show({ mode: 'visibility', cull: 1 });
      const counters = await renderer.counts(), list = new Uint32Array(await renderer.read('visible'));
      const gpu = new Set<string>();
      const slots = [...Array(counters.opaque).keys(), ...Array.from({ length: counters.masked }, (_, k) => CAPACITY - 1 - k)];
      for (const slot of slots) {
        const instance = list[slot * 2], mesh = instances[instance].mesh, cluster = list[slot * 2 + 1] - renderer.clusterBase[mesh];
        const record = new Uint32Array(meshes[mesh].clusters);
        triangles(gpu, instance, record[cluster * 16 + 14], record[cluster * 16 + 15]);
      }
      const missed = differences(engine, gpu);
      check(`cut ${name}`, engine.size > 1000 && missed <= engine.size / 1000, { engine: engine.size, gpu: gpu.size, differ: missed, clusters: slots.length });
    }

    // The three paths, one picture.
    for (const name of ['field', 'close']) {
      look(name);
      show({ mode: 'lod', cull: 1 });
      const lod = await rgba();
      show({ mode: 'forward', cull: 3 });
      const forward = await rgba();
      show({ mode: 'visibility', cull: 3 });
      const visibility = await rgba();
      const n = covered(lod), a = differ(lod, forward, 8), b = differ(forward, visibility, 8);
      check(`pictures ${name}`, n > 5000 && a <= n * 0.002 && b <= n * 0.01, { covered: n, lodToForward: a, forwardToVisibility: b });
    }

    // Masks: close to a cut-out instance, its holes are holes on every path.
    const masked = instances.find((i) => i.mesh === 1)!;
    lookAt(camera, masked.position[0], 3.2, masked.position[2] + 1.8, masked.position[0], 0.8, masked.position[2]);
    updateCamera(camera, WIDTH, HEIGHT);
    show({ mode: 'lod', cull: 1 });
    const cutLod = await rgba();
    show({ mode: 'visibility', cull: 3 });
    const cutVisibility = await rgba();
    const maskedCounts = await renderer.counts();
    check('masks', maskedCounts.masked > 0 && differ(cutLod, cutVisibility, 8) <= covered(cutLod) * 0.01,
      { maskedClusters: maskedCounts.masked, differ: differ(cutLod, cutVisibility, 8), covered: covered(cutLod) });

    // Motion vectors: every instance turns and moves, and so does the camera.
    const moved = instances.map((i): MeshletInstance => {
      const [x, y, z, w] = i.quaternion, s = Math.sin(0.04), c = Math.cos(0.04);
      // A further turn about y.
      return { ...i, position: [i.position[0] + 0.05, i.position[1], i.position[2]], quaternion: [c * x + s * z, c * y + s * w, c * z - s * x, c * w - s * y] };
    });
    look('field');
    const previous = new Float32Array(camera.viewProj);
    lookAt(camera, 0.15, 4, 7, 0, 0, -8);
    updateCamera(camera, WIDTH, HEIGHT);
    renderer.setInstances(moved, instances);
    const half = (h: number): number => {
      const e = (h >> 10) & 31, m = h & 1023, sign = h & 0x8000 ? -1 : 1;
      return sign * (e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15));
    };
    const vectors = async (mode: Mode): Promise<{ picture: Uint8Array; motion: Uint16Array }> => {
      // The CPU path keeps the instances' first places for its own selection; its draws use the moved ones.
      show({ mode, cull: mode === 'lod' ? 0 : 3 }, previous);
      return { picture: await rgba(), motion: new Uint16Array(await renderer.read('motion')) };
    };
    const reference = await vectors('lod'), resolved = await vectors('visibility');
    let worst = 0, longest = 0, off = 0, compared = 0;
    for (let p = 0; p < WIDTH * HEIGHT; p++) {
      // Where both show the same surface: the same colour.
      let same = true;
      for (let c = 0; c < 3; c++) same &&= Math.abs(reference.picture[p * 4 + c] - resolved.picture[p * 4 + c]) <= 2;
      if (!same) continue;
      const a = [half(reference.motion[p * 2]) * WIDTH / 2, half(reference.motion[p * 2 + 1]) * HEIGHT / 2];
      const b = [half(resolved.motion[p * 2]) * WIDTH / 2, half(resolved.motion[p * 2 + 1]) * HEIGHT / 2];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      compared++;
      longest = Math.max(longest, Math.hypot(a[0], a[1]));
      if (d > 0.25) off++;
      worst = Math.max(worst, d);
    }
    check('motion', compared > WIDTH * HEIGHT / 2 && longest > 2 && off <= compared * 0.001,
      { compared, longestPx: longest.toFixed(2), worstPx: worst.toFixed(3), over025: off });
    renderer.setInstances(instances, instances);

    // The hybrid: a box outside the cluster path hides clusters and is hidden by them.
    look('field');
    const box: DrawOptions['box'] = [0, 0.8, -4.5, 3, 0.5, 0.5];
    show({ mode: 'visibility', cull: 3 });
    const without = await rgba();
    show({ mode: 'lod', cull: 1, box });
    const boxLod = await rgba();
    show({ mode: 'visibility', cull: 3, box });
    const boxVisibility = await rgba();
    check('hybrid', differ(without, boxVisibility, 8) > 500 && differ(boxLod, boxVisibility, 8) <= covered(boxLod) * 0.01,
      { boxPixels: differ(without, boxVisibility, 8), differ: differ(boxLod, boxVisibility, 8) });

    // Overflow: a list of a third of what the view needs.
    look('field');
    show({ mode: 'visibility', cull: 3 });
    const full = await rgba(), needed = await renderer.counts();
    const small = await createMeshletRenderer(device, { ...content, capacity: Math.floor((needed.opaque + needed.masked) / 3) });
    small.setInstances(instances, instances);
    const holes = (p: Uint8Array): number => {
      let n = 0;
      for (let i = 0; i < p.length; i += 4) if (p[i] < 8 && p[i + 1] < 10 && p[i + 2] < 12 && !(full[i] < 8 && full[i + 1] < 10 && full[i + 2] < 12)) n++;
      return n;
    };
    show({ mode: 'visibility', cull: 3 }, undefined, small);
    const dropped = await small.counts(), torn = holes(await rgba(small));
    check('overflow without guard', dropped.dropped > 0 && torn > 500, { needed: needed.opaque + needed.masked, dropped: dropped.dropped, holePixels: torn });
    show({ mode: 'visibility', cull: 3, guard: true }, undefined, small);
    const guarded = await small.counts(), left = holes(await rgba(small));
    check('overflow with guard', guarded.dropped === 0 && guarded.level > 0 && left < torn / 10,
      { level: guarded.level, clusters: guarded.opaque + guarded.masked, counts: guarded.counts.join(), dropped: guarded.dropped, holePixels: left });
    small.destroy();

    await device.queue.onSubmittedWorkDone();
    check('clean', errors.length === 0, { errors: errors.length, first: errors[0] ?? '' });
    harness.stats.buildMs = Math.round(buildMs);
    harness.stats.clusters = meshes.map((m) => m.clusterCount);
    harness.stats.measured = Object.fromEntries(results.map((c) => [c.name, c.measured]));
    finishChecks();
    const tick = (): void => { harness.frame++; look('field'); show({ mode: 'visibility', cull: 3 }); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }

  async function bench(): Promise<void> {
    const median = (values: number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1];
    const out: Record<string, unknown> = {};
    // A card at rest runs at low clocks: draw for a while first, then measure every row twice.
    look('field');
    for (let i = 0; i < 600; i++) {
      show({ mode: i % 2 === 0 ? 'lod' : 'visibility', cull: 1 });
      await device.queue.onSubmittedWorkDone();
    }
    for (const [round, name] of [1, 2].flatMap((r) => ['field', 'close', 'far'].map((n) => [r, n] as const))) {
      look(name);
      const rows: Record<string, unknown> = {};
      for (const [label, options] of [
        ['lod', { mode: 'lod', cull: 1 }], ['forward', { mode: 'forward', cull: 3 }], ['visibility', { mode: 'visibility', cull: 3 }],
        ['visibilityInstanceCull', { mode: 'visibility', cull: 1 }], ['visibilityGuarded', { mode: 'visibility', cull: 3, guard: true }],
      ] as const) {
        const select: number[] = [], raster: number[] = [], shade: number[] = [], cpu: number[] = [];
        for (let i = 0; i < 40; i++) {
          show(options);
          const t = await renderer.timings(options.mode);
          if (i < 8) continue;
          select.push(t.select); raster.push(t.raster); shade.push(t.shade); cpu.push(renderer.cpuMs);
        }
        const gpu = median(select.map((s, i) => s + raster[i] + shade[i]));
        rows[label] = { gpuMs: +gpu.toFixed(3), selectMs: +median(select).toFixed(3), rasterMs: +median(raster).toFixed(3), shadeMs: +median(shade).toFixed(3), ...(options.mode === 'lod' ? { cpuSelectMs: +median(cpu).toFixed(2), draws: renderer.cpuDraws.length } : { clusters: await renderer.counts().then((c) => c.opaque + c.masked) }) };
      }
      let drawn = 0;
      show({ mode: 'lod', cull: 1 });
      for (const d of renderer.cpuDraws) drawn += d.count / 3;
      rows.triangles = drawn;
      out[`${name}${round}`] = rows;
    }
    harness.stats.bench = out;
    harness.stats.buildMs = Math.round(buildMs);
    harness.stats.instances = instances.length;
    harness.stats.sourceTriangles = instances.reduce((n, i) => n + sources[i.mesh].submeshes[0].indexCount / 3, 0);
    harness.stats.bytes = renderer.bytes;
    harness.stats.errors = errors.length;
    // CPU reference of the per-cluster rule, for the record: what testing every pair costs on one thread.
    const c = look('field'), view = { eye: c.position, view: c.view, near: c.near, factor: errorFactor(WIDTH, HEIGHT, c.fovY) };
    const t = performance.now();
    for (const i of instances) cut(meshes[i.mesh], i, view, PIXEL_ERROR);
    harness.stats.linearCpuMs = +(performance.now() - t).toFixed(1);
    finishChecks();
    const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack}` : String(e)));
