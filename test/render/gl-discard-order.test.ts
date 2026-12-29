// GLSL ES 3.00 leaves a derivative undefined beside a discarded pixel, and with it dFdx, dFdy, fwidth and the mip level
// texture() picks: in every forward program of WebGL 2 the discards stand after the last of them. (WGSL's discard keeps
// the helper invocations.)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type MaterialDesc, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { preprocess } from './glsl-text.ts';

/** The discards of `source` that a derivative or an implicit level of detail follows, by main()'s order of calls. */
function discardedBefore(source: string): string | null {
  const text = preprocess(source).join('\n').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const functions = new Map<string, string>();
  for (const head of text.matchAll(/^[ \t]*(?:\w+[ \t]+)?\w+[ \t]+(\w+)[ \t]*\([^;{)]*\)\s*\{/gm)) {
    let at = head.index + head[0].length, depth = 1;
    const from = at;
    for (; depth > 0 && at < text.length; at++) depth += text[at] === '{' ? 1 : text[at] === '}' ? -1 : 0;
    functions.set(head[1]!, text.slice(from, at - 1));
  }
  let discarded = false;
  const walk = (name: string): string | null => {
    for (const token of functions.get(name)!.matchAll(/\bdiscard\b|\b(\w+)[ \t]*\(\s*(\w*)/g)) {
      const [, call, first] = token;
      if (call === undefined) discarded = true;
      else if (functions.has(call)) {
        const found = walk(call);
        if (found !== null) return found;
      } else if (discarded && (/^(dFdx|dFdy|fwidth|textureProj|textureOffset)$/.test(call)
        // The shadow atlas has one level: nothing picks a level of it.
        || (call === 'texture' && first !== 'shadowAtlas'))) return `${call}(${first}) in ${name}`;
    }
    return null;
  };
  return functions.has('main') ? walk('main') : null;
}

const quad = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 0, 1, 0, 1, 1, 0, 1] });
const bump = { texture: 0, factor: 0.1 };
const mask = { alphaMode: 'mask' as const, alphaCutoff: 0.5, colorTexture: 1 };
/** Each kind of text that takes a derivative or a mip level, and each that discards. */
const MATERIALS: readonly MaterialDesc[] = [
  { name: 'plain', colorTexture: 1 }, { name: 'bump', bump, colorTexture: 1 }, { name: 'mask', ...mask }, { name: 'maskBump', ...mask, bump },
  { name: 'maskCoat', ...mask, clearcoat: { strength: 1 } }, { name: 'coverage', ...mask, alphaToCoverage: true, bump },
  { name: 'hash', ...mask, alphaHash: true, bump }, { name: 'own', hook: 'tint', bump, colorTexture: 1 },
  { name: 'second', bump, secondaryUv: ['bump'], colorTexture: 1 }, { name: 'glass', glass: { transmission: 1, thickness: 0.1 }, bump },
  { name: 'blend', alphaMode: 'blend', alpha: 0.5, bump },
];

const content = (): SceneContent => ({
  textures: [
    { name: 'height', usage: 'orm', image: { width: 4, height: 4, data: new Uint8Array(64).fill(128) } },
    { name: 'color', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64).fill(200) } },
  ],
  meshes: [{ ...quad, secondaryUv: new Uint8Array(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]).buffer) }],
  materials: MATERIALS,
  statics: MATERIALS.map((_, i) => ({ mesh: 0, materials: [i], position: [i, 0, 0] as [number, number, number] })),
  lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 2, castShadows: true }],
});

const hooks: SceneOptions['hooks'] = [{ name: 'tint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }' }];

for (const cutoff of [undefined, { size: { hideBelow: 10, showAbove: 20 }, fade: true }]) {
  test(`webgl2: no discard before a derivative in any program of a scene ${cutoff ? 'with' : 'without'} a cutoff fade`, async () => {
    const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(gl.gl, 320, 180).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: (message) => assert.fail(message) });
    const scene = await engine.createScene(content(), { hooks, ...(cutoff ? { cutoff } : {}) });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 8, 0, 0, 0);
    engine.frame(scene, camera, 16);
    const sources = gl.calls.filter((c) => c[0] === 'shaderSource').map((c) => String(c[2]));
    assert.ok(sources.filter((s) => s.includes('discard')).length > 4);
    assert.deepEqual([...new Set(sources.map(discardedBefore))].filter((found) => found !== null), []);
    engine.destroy();
  });
}
