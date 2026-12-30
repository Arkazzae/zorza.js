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
const cases = {
  baseline() {},
  vertex() { change('draw-list-webgpu',draw,`if (enc instanceof GPURenderBundleEncoder) {
      enc.setVertexBuffer(0, r.vertexBuffers[vs]!, g.baseVertex[geo]*24);
      enc.drawIndexed(count, n, start, 0, d[o + D_FIRST_INSTANCE]);
    } else ` + draw); },
  index() { change('draw-list-webgpu',draw,`if (enc instanceof GPURenderBundleEncoder) {
      enc.setIndexBuffer(r.indexBuffers[is]!, INDEX_FORMATS[is], start * (is === 1 ? 4 : 2));
      enc.drawIndexed(count,n,0,g.baseVertex[geo],d[o+D_FIRST_INSTANCE]);
    } else ` + draw); },
  pass() { change('forward-pass', submit, `if (bundles !== null) {
      const list = world.casterLists[vis.visible[i]];
      encodeDraws(p, list, 0, list.count, world.resources);
    }`); },
  separate() { change('forward-pass',submit,'if (bundles !== null) p.executeBundles(bundles);'); },
  uint32() { change('meshes', 'const vertexBytes = [0, 0];', `meshes = meshes.map(m => m.indexFormat === 'uint16' ? {...m, indexFormat:'uint32', indices:new Uint8Array(new Uint32Array(new Uint16Array(m.indices.slice().buffer)).buffer)} : m);
  const vertexBytes = [0, 0];`); },
  instance() { change('static-world','encodeDraws(enc, list, 0, list.count, resources);',`for (let i=0; i<list.count; i++) {
      const first=list.data[i*5+3];
      const ids=order.slice(first,first+list.data[i*5+4]);
      const buf=createBufferWithData(device,mem,'diagnostic order',ids,GPUBufferUsage.STORAGE);
      const group = device.createBindGroup({layout:forward.drawLayout,entries:[records,transformBuffer,input.jointBuffer,buf].map((buffer,binding)=>({binding,resource:{buffer}}))});
      list.data[i*5+3]=0;
      encodeDraws(enc,list,i,i+1,{...resources,drawBindGroup:group});
      list.data[i*5+3]=first;
    }`); },
};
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
