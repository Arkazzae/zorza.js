import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const path = name => 'src/render/'+name+'.ts';
const originals = new Map(['draw-list-webgpu','forward-pass','meshes','static-world'].map(name=>[name,readFileSync(path(name),'utf8')]));
const change = (name,before,after) => {
  const text = originals.get(name);
  if (!text.includes(before)) throw new Error(before);
  writeFileSync(path(name),text.replace(before,after));
};
const reset = () => { for(const [name,text] of originals) writeFileSync(path(name),text); };
const draw = 'enc.drawIndexed(count, n, start, g.baseVertex[geo], d[o + D_FIRST_INSTANCE]);';
const submit = 'if (bundles !== null) pending[n++] = bundles[0];';
const cases = {};
for (const limit of [0,1,32768,65536,131072]) {
  cases['threshold-'+limit] = ()=>change('draw-list-webgpu',draw,`if (enc instanceof GPURenderBundleEncoder && g.baseVertex[geo] >= ${limit}) {
      enc.setVertexBuffer(0, r.vertexBuffers[vs]!, g.baseVertex[geo]*24);
      enc.drawIndexed(count, n, start, 0, d[o + D_FIRST_INSTANCE]);
      vertexSlot=-1;
    } else ` + draw);
}
const dir = process.env.RUNNER_TEMP+'/tracks';
mkdirSync(dir,{recursive:true});
for (const [name,apply] of Object.entries(cases)) {
  try {
    apply();
    const res = spawnSync(process.execPath,['bench/tracks/run.ts','--backend','webgpu','--size','1','--timeout','150','--track','mountains','--mode','occlusion','--width','960','--height','540','--msaa','1','--burst','15'],{encoding:'utf8',timeout:200000});
    writeFileSync(dir+'/'+name+'.json',res.stdout);
    const row = res.stdout ? JSON.parse(res.stdout) : {};
    const c=row.compare;
    console.log('DIAG', name, res.status, c ? [c.samplesCompared,c.samplesNearer,c.samplesFarther,c.referenceHolesOff,c.referenceHolesOn,c.missing,c.frameHoles.length] : [row.error,res.stderr.slice(-500)]);
    if (!row.passed || !c) process.exitCode = 1;
  } finally { reset(); }
}
