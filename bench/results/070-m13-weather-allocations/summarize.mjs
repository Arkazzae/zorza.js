import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const directory = process.argv[2];
if (!directory) throw new Error('Provide the directory of raw weather profile reports');
const read = async name => JSON.parse(await readFile(join(directory, name + '.json'), 'utf8'));
const profiles = [], exercise = [];
for (const backend of ['webgpu', 'webgl2']) for (const phase of ['before', 'after']) {
  const correctness = await read(`${phase}-${backend}-exercise`);
  if (!correctness.ok || !correctness.stats.exercise || !correctness.stats.pickedGlasshouse ||
      correctness.stats.backend !== backend || correctness.stats.gpuErrors || correctness.stats.lateCompiles ||
      !(correctness.stats.safeAreaErrorCss <= 0.25)) {
    throw new Error(`Invalid installed exercise: ${phase}/${backend}`);
  }
  exercise.push({ phase, backend, maximumErrorCss: correctness.stats.safeAreaErrorCss });
  for (const mode of ['steady', 'motion']) {
    const report = await read(`${phase}-${backend}-${mode}`);
    const { allocations, stats } = report, work = stats?.allocationWorkload;
    if (!report.ok || stats?.backend !== backend || stats.gpuErrors || stats.lateCompiles ||
        !(stats.safeAreaErrorCss <= 0.25) ||
        !work || work.mode !== mode || work.smokeSourceBytes !== 4096 || work.smokeWrites < 900 ||
        (phase === 'before' && work.panelStyleWrites !== work.smokeWrites) ||
        (phase === 'after' && mode === 'steady' && work.panelStyleWrites !== 1) ||
        (mode === 'motion' ? work.panelChanges < 15 || work.selections < 15 || work.labelWrites === 0
          : work.panelChanges !== 0 || work.selections !== 0) ||
        (backend === 'webgpu' ? report.adapter?.fallback !== false
          : !stats.glRenderer || /llvmpipe|swiftshader|software/i.test(stats.glRenderer)) ||
        !allocations || allocations.requestedFrames !== 600 || allocations.warmupFrames !== 300 ||
        allocations.samplingInterval !== 512 || !(allocations.controlBytes >= 128 * 1024)) throw new Error(`Invalid installed capture: ${phase}/${backend}/${mode}`);
    const totals = { app: 0, engine: 0, outside: allocations.otherBytes };
    const sampledSites = { panel: 0, fit: 0, pick: 0, smokeUpload: 0, domAnchors: 0 };
    const leaders = { app: [], engine: [] };
    for (const sample of allocations.engineStacks) {
      // Assign mixed stacks to the deepest known application or engine source.
      const owner = sample.stack.findLast(frame => frame.includes('/src/weather-map/main.js') ||
        /\/node_modules\/zorzajs\/dist\/(src|shaders)\//.test(frame));
      if (!owner) throw new Error('Expected only the installed bundle and the weather-map application in classified stacks');
      const area = owner.includes('/src/weather-map/main.js') ? 'app' : 'engine';
      totals[area] += sample.bytes;
      if (leaders[area].length < 5) leaders[area].push({ bytes: sample.bytes, frame: owner });
      if (area === 'app' && owner.startsWith('applyPanelTransform ')) sampledSites.panel += sample.bytes;
      if (area === 'app' && owner.startsWith('fit ')) sampledSites.fit += sample.bytes;
      if (area === 'engine' && sample.stack.some(frame => frame.startsWith('selectAt '))) sampledSites.pick += sample.bytes;
      if (area === 'engine' && sample.stack.some(frame => frame.startsWith('writeVolume '))) sampledSites.smokeUpload += sample.bytes;
      if (area === 'engine' && sample.stack.some(frame => frame.startsWith('applyAnchorElements '))) sampledSites.domAnchors += sample.bytes;
    }
    if (totals.app + totals.engine !== allocations.engineBytes) throw new Error('Unaccounted classified bytes');
    profiles.push({ phase, backend, mode, chrome: report.chrome.version, frames: report.pageFrames,
      controlBytes: allocations.controlBytes, totals, sampledSites, leaders, workload: work,
      maximumErrorCss: stats.safeAreaErrorCss, adapter: stats.glRenderer ?? report.adapter.architecture });
  }
}
process.stdout.write(JSON.stringify({ exercise, profiles }, null, 2) + '\n');
