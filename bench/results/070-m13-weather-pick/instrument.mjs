import { readFile, writeFile } from 'node:fs/promises';

const file = process.argv[2];
if (!file) throw new Error('Provide the staged installed weather-map main.js');
let source = await readFile(file, 'utf8');
function replace(needle, replacement) {
  if (source.indexOf(needle) < 0 || source.indexOf(needle) !== source.lastIndexOf(needle)) {
    throw new Error('Weather-map probe hook is missing or ambiguous');
  }
  source = source.replace(needle, replacement);
}
replace("  const ray = new Float32Array(6), hit = createMeshHit();", `
  const ray = new Float32Array(6), hit = createMeshHit();
  const pickProbe = params.get('pickProbe');
  if (pickProbe !== 'control' && pickProbe !== 'sparse' && pickProbe !== 'preheated') throw new Error('Invalid pickProbe');
  const pickWork = {mode:pickProbe,rays:0,queries:0,preheat:0,checksum:0};
  harness.stats.pickWork = pickWork;
  function profileRay(x, y, preheat) {
    rayFromCss(ray, x, y, cssWidth, cssHeight, camera.invViewProj);
    if (!preheat) pickWork.rays++;
    if (pickProbe === 'control') return;
    if (!scene.pick(ray, hit) || !(hit.t > 0) || !Number.isFinite(hit.t)) fail('expected a finite glasshouse hit');
    if (preheat) pickWork.preheat++;
    else { pickWork.queries++; pickWork.checksum += hit.t; }
  }`);
replace(`      if (motion && engine.stats.frame % 60 === 12) {
        if (!selectAt(out[pickOffset], out[pickOffset + 1])) fail('weather allocation profile missed the glasshouse');
        else workload.selections++;
      }`, `      if (motion && engine.stats.frame % 60 === 12) {
        profileRay(out[pickOffset], out[pickOffset + 1], false);
      }
      if (pickProbe === 'preheated' && engine.stats.frame < 120) {
        for (let i = 0; i < 32; i++) profileRay(out[pickOffset], out[pickOffset + 1], true);
      }`);
await writeFile(file, source);
