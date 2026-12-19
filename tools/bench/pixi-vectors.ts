import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { productionPlugin } from '../production.ts';
import { readWindow, summarize, vectorPlan, verifyClock } from './vector-controls.ts';

const {values:v,positionals} = parseArgs({allowPositionals:true,options:{
  mode:{type:'string',default:'images'},backend:{type:'string'},workload:{type:'string'},paints:{type:'string'},
  group:{type:'string'},summary:{type:'boolean'},out:{type:'string'},
}});
const mode = v.mode, timed = mode === 'cpu' || mode === 'gpu';
assert(timed || mode === 'images' || mode === 'smoke');
assert(positionals.length === 1,'Pass the pinned pixi.js package directory');
assert(!v.backend || v.backend === 'webgl2' || v.backend === 'webgpu');
assert(!v.workload || v.workload === 'reuse' || v.workload === 'edit');
assert(!timed || (v.backend && v.workload && v.out),'Timed runs require backend, workload and output directory');
assert(timed || (v.group === undefined && !v.summary && v.paints === undefined));
assert(!v.summary || v.group === undefined);
const group = v.group === undefined ? 0 : Number(v.group);
if (v.group !== undefined) assert(Number.isInteger(group) && group >= 1 && group <= 9);
const paints = mode === 'gpu' ? 1 : Number(v.paints ?? (mode === 'smoke' ? 8 : 32));
assert(mode === 'gpu' ? v.paints === undefined : paints === 8 || paints === 32);
const vendor = resolve(positionals[0]);
assert.equal(JSON.parse(readFileSync(join(vendor,'package.json'),'utf8')).version,'8.23.0');
const stage = mkdtempSync(join(tmpdir(),'vectors-'));
const out = v.out ? resolve(v.out) : stage;
if (!v.summary) mkdirSync(out,{recursive:true});
const esbuild = await import(pathToFileURL(resolve('bench/.vendor/node_modules/esbuild/lib/main.js')).href);
await esbuild.build({entryPoints:['bench/render2d/vector-paths/page.ts'], outdir:stage, format:'esm', target:'es2022',
  splitting:true, minify:true, bundle:true, external:['./pixi.min.mjs'], plugins:[productionPlugin([process.cwd()])]});
copyFileSync(join(vendor,'dist/pixi.min.mjs'),join(stage,'pixi.min.mjs'));
writeFileSync(join(stage,'index.html'), '<!doctype html><style>body{margin:0}</style><canvas width="448" height="224"></canvas><script type="module" src="./page.js"></script>');
const digest = (data:Buffer|string) => createHash('sha256').update(data).digest('hex');
const build = Object.fromEntries(readdirSync(stage).sort().map(f => [f,digest(readFileSync(join(stage,f)))]));
const revision = spawnSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).stdout.trim();
assert(/^[a-f0-9]{40}$/.test(revision));
const key = {revision,build,paints,mode};
const rows:Parameters<typeof summarize>[0] = [];
for (const backend of ['webgl2','webgpu'] as const) {
  if (v.backend && v.backend !== backend) continue;
  for (const workload of ['reuse','edit'] as const) {
    if (v.workload ? workload !== v.workload : mode === 'images' && workload === 'edit') continue;
    const plan = vectorPlan(backend,workload,mode === 'gpu' ? 'gpu' : 'cpu');
    const entries:typeof plan = v.summary ? plan : group ? plan.filter(e => e.launch === group)
      : mode === 'gpu' ? plan.slice(0,2) : [plan[mode === 'smoke' && workload === 'edit' ? 4 : 0]];
    for (const entry of entries) {
      const first = entry.first;
      const params = new URLSearchParams({backend,mode,workload,first,paints:String(paints)});
      const id = [backend,workload,mode,paints,v.summary || group ? entry.launch : 'trial',entry.role].join('-');
      const file = join(out,id);
      if (!v.summary) {
        writeFileSync(file+'.meta.json',JSON.stringify({key,entry}),{flag:'wx'});
        const shot = spawnSync(process.execPath,['tools/shot.ts','--root',stage,'--page','index.html','--mode','plain',
          '--isolated-clock','--size','448x224','--frames','2','--timeout','60','--url-params',params.toString(),
          '--out',file+'.png'],{encoding:'utf8',maxBuffer:16<<20});
        writeFileSync(file+'.json',shot.stdout ?? '',{flag:'wx'});
        if (shot.status !== 0) throw new Error(String(shot.error ?? shot.stderr.slice(-500))+shot.stdout.slice(0,1800));
      }
      assert.deepEqual(JSON.parse(readFileSync(file+'.meta.json','utf8')),{key,entry});
      const raw = readFileSync(file+'.json','utf8'), report = JSON.parse(raw);
      const {stats:s,clock,adapter,chrome} = report;
      const step = verifyClock(clock);
      assert(report.ok && !report.error && report.gpuErrors?.count === 0 && !report.exceptions.length);
      assert.deepEqual(report.size,{width:448,height:224});
      assert.equal(report.devicePixelRatio,1);
      if (backend === 'webgpu') assert(adapter?.vendor && adapter.fallback === false);
      assert(s.backend === backend && s.first === first && s.mode === mode && s.workload === workload);
      assert(s.pixi === '8.23.0' && s.checksDone && s.passed === 21 && s.failed === 0 && !s.errors.length);
      assert(s.renderers.length === 2 && s.renderers[0] && s.renderers[0] === s.renderers[1]);
      assert(s.differences.length === 4 && s.differences.every((d:{pixels:number;alpha:number}) => d.pixels===0 && d.alpha===0));
      for (const counts of [s.api.zorza,s.api.pixi]) assert(counts.draws > 0 && counts.bufferBytes >= 0 && counts.textureBytes >= 0);
      if (!timed) {
        assert(!s.cpu && !s.gpu);
        console.log(id,'checks',s.passed,'clock step ms',step,'RGBA exact',s.api);
        continue;
      }
      const timing = readWindow(s,entry,clock,paints);
      const identity = digest(JSON.stringify({key,adapter,version:chrome.version,flags:chrome.flags,renderer:s.renderers[0],api:s.api}));
      rows.push({...entry,...timing,identity,sha256:digest(raw)});
      console.log(id,timing);
    }
  }
}
if (v.summary) {
  const result = {key,backend:v.backend,workload:v.workload,sensitivity:paints===8,rows,...summarize(rows)};
  writeFileSync(join(out,[v.backend,v.workload,mode,paints,'summary.json'].join('-')),JSON.stringify(result,null,2),{flag:'wx'});
  console.log(result.verdict);
}
