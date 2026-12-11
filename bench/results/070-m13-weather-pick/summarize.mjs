import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const directory = process.argv[2];
if (!directory) throw new Error('Provide the directory of raw weather pick reports');
const rows = [];
for (const name of (await readdir(directory)).filter(file => file.endsWith('.json')).sort()) {
  const report = JSON.parse(await readFile(join(directory, name), 'utf8'));
  const { allocations, stats } = report, work = stats?.pickWork;
  if (!report.ok || !work || stats.gpuErrors !== 0 || stats.lateCompiles !== 0 ||
      !['control','sparse','preheated'].includes(work.mode) ||
      !['webgpu','webgl2'].includes(stats.backend) ||
      (stats.backend === 'webgpu' ? report.adapter?.fallback !== false
        : !stats.glRenderer || /llvmpipe|swiftshader|software/i.test(stats.glRenderer)) ||
      !(stats.safeAreaErrorCss <= 0.25) || !allocations ||
      allocations.requestedFrames !== 600 || allocations.warmupFrames !== 300 ||
      allocations.samplingInterval !== 512 || allocations.controlBytes < 128 * 1024 ||
      work.rays < 15 || (work.mode === 'control' ? work.queries !== 0 : work.queries !== work.rays) ||
      (work.mode === 'preheated' ? work.preheat < 3800 : work.preheat !== 0)) {
    throw new Error(`Invalid probe ${name}`);
  }
  const bytes = { branch: 0, ray: 0, pick: 0, traversal: 0, instance: 0, boxes: 0, deeper: 0 };
  for (const { bytes: size, stack } of allocations.engineStacks) {
    const has = (fn, url = '') => stack.some(frame => frame.startsWith(fn + ' ') && frame.includes(url));
    if (has('profileRay', '/src/weather-map/main.js')) bytes.branch += size;
    if (has('rayFromCss', '/input/picking.js')) bytes.ray += size;
    if (has('pick', '/engine-scene.js')) bytes.pick += size;
    if (has('pickMeshes', '/mesh-picking.js')) bytes.traversal += size;
    if (has('testInstance', '/mesh-picking.js')) bytes.instance += size;
    if (has('enterBox', '/mesh-picking.js')) bytes.boxes += size;
    if (has('testInstance', '/mesh-picking.js') && !stack.at(-1).startsWith('testInstance ')) bytes.deeper += size;
  }
  rows.push({ name, backend: stats.backend, frames: report.pageFrames, work,
    jsFlags: report.chrome.flags.filter(flag => flag.startsWith('--js-flags=')),
    controlBytes: allocations.controlBytes, bytes });
}
if (!rows.length) throw new Error('Expected browser reports');
process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
