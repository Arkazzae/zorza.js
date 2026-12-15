import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INSTANCE_COLOR_ATTRIBUTE, instanceBlocks, instanceColorChunks, instanceFormatDescription, meshRanges, playCanvasInstances, useInstanceColor,
  writeInstanceColors, writeInstanceMatrices,
} from '../../bench/adapters/playcanvas-instances.ts';
import { trsToMat4, trsToMat4Columns } from '../../bench/shared/math.ts';
import { buildInstances100k, frameArrays } from '../../bench/shared/scenes.ts';

const STOCK_GLSL = 'uniform vec3 material_diffuse;\nvoid getAlbedo() {\n\tdAlbedo = material_diffuse.rgb;\n}\n';
const STOCK_WGSL = 'uniform material_diffuse: vec3f;\nfn getAlbedo() {\n\tdAlbedo = uniform.material_diffuse.rgb;\n}\n';

test('the instances option selects per-instance colour by default and the grouped path on request', () => {
  assert.equal(playCanvasInstances(new URLSearchParams('')), 'color');
  assert.equal(playCanvasInstances(new URLSearchParams('instances=color')), 'color');
  assert.equal(playCanvasInstances(new URLSearchParams('instances=grouped&punctual=stock')), 'grouped');
  assert.throws(() => playCanvasInstances(new URLSearchParams('instances=palette')), /instances=palette/);
});

test('instances100k draws one range per mesh, covering every instance once', () => {
  const inst = buildInstances100k().instances!;
  const ranges = meshRanges(inst);
  assert.deepEqual(ranges.map(r => r.mesh), [1, 2, 3, 4]);
  let next = 0;
  for (const r of ranges) {
    assert.equal(r.first, next);
    for (let i = r.first; i < r.first + r.count; i++) assert.equal(inst.mesh[i], r.mesh);
    next += r.count;
  }
  assert.equal(next, inst.count);
});

test('column writer uses the shared TRS arithmetic', () => {
  const trs = Float32Array.from([1.5, -2, 3.25, 0.75, 0.1, -0.3, 0.2, Math.sqrt(1 - 0.01 - 0.09 - 0.04)]);
  const mat = new Float32Array(16), columns = new Float32Array(40);
  trsToMat4(trs, 0, mat, 0);
  trsToMat4Columns(trs, 0, columns, 2, 9);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) assert.equal(columns[2 + c * 9 + r], mat[c * 4 + r], `column ${c} row ${r}`);
});

test('the public instancing format maps the four matrix columns before the color stream', () => {
  const format = instanceFormatDescription({
    SEMANTIC_ATTR10: 'ATTR10', SEMANTIC_ATTR11: 'ATTR11', SEMANTIC_ATTR12: 'ATTR12',
    SEMANTIC_ATTR14: 'ATTR14', SEMANTIC_ATTR15: 'ATTR15', TYPE_FLOAT32: 6,
  });
  assert.deepEqual(format, ['ATTR11', 'ATTR12', 'ATTR14', 'ATTR15', 'ATTR10'].map(semantic => ({
    semantic, components: 4, type: 6,
  })));
});

test('instance blocks hold the grouped path matrices and colours, matrices first', () => {
  const scene = buildInstances100k(), inst = scene.instances!, arrays = frameArrays(scene);
  scene.update(180, arrays);
  const mat = new Float32Array(16);
  for (const range of meshRanges(inst)) {
    const blocks = instanceBlocks(range.count);
    assert.equal(blocks.matrixBytes, range.count * 64);
    assert.equal(blocks.colorFloats, range.count * 16);
    assert.equal(blocks.floats, range.count * 20);
    const data = new Float32Array(blocks.floats);
    writeInstanceColors(inst, range, data);
    writeInstanceMatrices(arrays.instanceTrs, range, data);
    const base = scene.materials[inst.materialOfMesh[range.mesh]].color;
    for (let i = 0; i < range.count; i += 997) {
      const k = range.first + i, palette = inst.palette[inst.paletteIndex[k]];
      // Base colour times this instance's colour is the colour the grouped path bakes into its material
      // (both reach the GPU as 32-bit floats).
      for (let c = 0; c < 3; c++) assert.equal(Math.fround(base[c] * data[blocks.colorFloats + i * 4 + c]), Math.fround(base[c] * palette[c]));
      trsToMat4(arrays.instanceTrs, k * 8, mat, 0);
      for (let column = 0; column < 4; column++) {
        for (let row = 0; row < 4; row++) assert.equal(data[column * blocks.columnFloats + i * 4 + row], mat[column * 4 + row]);
      }
    }
  }
});

test('instance colour chunks wrap the stock albedo in both shading languages', () => {
  const chunks = instanceColorChunks(STOCK_GLSL, STOCK_WGSL);
  assert.match(chunks.glsl.diffusePS, /void getStockAlbedo\(\)/);
  assert.match(chunks.glsl.diffusePS, /void getAlbedo\(\) \{\s*getStockAlbedo\(\);\s*dAlbedo \*= vInstanceColor;/);
  assert.match(chunks.wgsl.diffusePS, /fn getStockAlbedo\(\)/);
  assert.match(chunks.wgsl.diffusePS, /dAlbedo = dAlbedo \* vInstanceColor;/);
  assert.match(chunks.glsl.litUserDeclarationVS, new RegExp(`attribute vec4 ${INSTANCE_COLOR_ATTRIBUTE};`));
  assert.match(chunks.wgsl.litUserMainEndVS, new RegExp(`output\\.vInstanceColor = ${INSTANCE_COLOR_ATTRIBUTE}\\.rgb;`));
  assert.throws(() => instanceColorChunks(STOCK_GLSL.replace('getAlbedo', 'getBaseColor'), STOCK_WGSL), /diffusePS/);
  assert.throws(() => instanceColorChunks(STOCK_GLSL, STOCK_WGSL.replace('fn getAlbedo()', 'fn getAlbedo(x: f32)')), /diffusePS/);
});

test('useInstanceColor sets both languages on the material only, with the colour attribute', () => {
  const engine = { glsl: new Map([['diffusePS', STOCK_GLSL]]), wgsl: new Map([['diffusePS', STOCK_WGSL]]) };
  const pc = {
    SHADERLANGUAGE_GLSL: 'glsl', SHADERLANGUAGE_WGSL: 'wgsl', CHUNKAPI_2_8: '2.8', SEMANTIC_ATTR10: 'ATTR10',
    ShaderChunks: { get: (_device: unknown, language: 'glsl' | 'wgsl') => engine[language] },
  };
  const own = { glsl: new Map<string, string>(), wgsl: new Map<string, string>() };
  const attributes = new Map<string, string>();
  let updates = 0;
  const material = {
    shaderChunksVersion: '',
    getShaderChunks: (language: 'glsl' | 'wgsl') => own[language],
    setAttribute: (name: string, semantic: string) => { attributes.set(name, semantic); },
    update: () => { updates++; },
  };
  useInstanceColor(pc, {}, material);
  assert.equal(material.shaderChunksVersion, '2.8');
  assert.deepEqual([...own.glsl.keys()].sort(), [...own.wgsl.keys()].sort());
  assert.ok(own.wgsl.size >= 4, 'WGSL chunks present, so PlayCanvas keeps WGSL on WebGPU');
  assert.equal(engine.glsl.get('diffusePS'), STOCK_GLSL, 'device chunks untouched');
  assert.equal(engine.wgsl.get('diffusePS'), STOCK_WGSL, 'device chunks untouched');
  assert.equal(own.glsl.has('transformInstancingVS'), false, 'stock matrix chunk keeps the default attribute mapping');
  assert.deepEqual([...attributes], [[INSTANCE_COLOR_ATTRIBUTE, 'ATTR10']]);
  assert.equal(updates, 1);
});
