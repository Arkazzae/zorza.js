// Builds the pages whose time to the first picture bench/first-picture/run.ts measures, from the npm package of this
// tree, as an application meets it:
//   starters     the six generator templates (tools/init/templates.ts) in JavaScript and TypeScript, each a Vite
//                production build with the relative base the generator's build script uses (12 builds);
//   first-frame  the pages of the kinds in tools/check-package.ts FIRST_FRAME_KINDS, built in the same groups as the
//                package check builds them, with the files they fetch beside them (as test/tools/first-frame-loading
//                .test.ts makes them);
//   gltf-typical a packed glTF whose material has the common texture set (base colour, normal, ORM), lit by a
//                shadow-casting sun with the default light capacity and environment: the frame set and texture set
//                the engine's start compiled before 0.8.0 (FRAME_TYPICAL), the one scene that start helped.
//
//   node bench/first-picture/prepare.ts --out <dir>
//
// <dir> gets package/ (tools/build-package.ts), the tarball, vite/ (a project with the tarball, Vite and the pinned
// Rolldown installed) and site/, which run.ts serves. Writes site/workloads.json: each page, its kind and the colour
// the page shows where the canvas has not presented yet.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FIRST_FRAME_KINDS, ROLLDOWN_VERSION, VITE_VERSION, firstFrameGroups } from '../../tools/check-package.ts';
import { starterFiles, templates } from '../../tools/init/templates.ts';
import { encodePng } from '../../tools/png.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { buildPack } from '../../src/pack/build.ts';
import { foliageGlb, normalMap } from '../gen/compressed-pack.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** A page run.ts measures: its path under site/, what it is, and the page colour around and under an unpresented canvas. */
export interface Workload { name: string; group: 'starter' | 'first-frame'; page: string; background: [number, number, number] }

/** The starters' body colour (#101927); a canvas that has not presented is transparent over it. */
export const STARTER_BACKGROUND: [number, number, number] = [16, 25, 39];
/** The first-frame pages have no style: white. */
export const PAGE_BACKGROUND: [number, number, number] = [255, 255, 255];

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (exit ${r.status}):\n${r.stderr || r.stdout || r.error?.message}`);
  return r.stdout;
}

function main(): void {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  if (!values.out) throw new Error('usage: node bench/first-picture/prepare.ts --out <dir>');
  const out = resolve(values.out);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const started = performance.now();

  run(process.execPath, [join(ROOT, 'tools/build-package.ts'), '--out', join(out, 'package')], ROOT);
  const version = (JSON.parse(readFileSync(join(out, 'package', 'package.json'), 'utf8')) as { version: string }).version;
  run('npm', ['pack', join(out, 'package'), '--pack-destination', out, '--loglevel=error'], out);
  const tarball = join(out, readdirSync(out).find(f => f.endsWith('.tgz'))!);
  const project = join(out, 'vite');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'first-picture', version: '0.0.0', private: true, type: 'module' }));
  run('npm', ['install', tarball, `vite@${VITE_VERSION}`, `rolldown@${ROLLDOWN_VERSION}`, '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--loglevel=error'], project);

  const site = join(out, 'site');
  const builds: { root: string; config: string; outDir: string }[] = [];
  const workloads: Workload[] = [];
  for (const template of templates) {
    for (const lang of ['js', 'ts'] as const) {
      const name = `${template}-${lang}`, root = join(project, 'starters', name);
      mkdirSync(root, { recursive: true });
      for (const [file, text] of Object.entries(starterFiles('demo', template, lang, version))) {
        if (file === 'index.html' || file === `main.${lang}`) writeFileSync(join(root, file), text);
      }
      // The generator's build script: `vite build --base ./`.
      writeFileSync(join(root, 'vite.config.js'), `export default { base: './' };\n`);
      builds.push({ root, config: join(root, 'vite.config.js'), outDir: join(site, 'starters', name) });
      workloads.push({ name: `starter ${name}`, group: 'starter', page: `starters/${name}/index.html`, background: STARTER_BACKGROUND });
    }
  }
  const data = firstFrameData();
  const groups = Object.entries(firstFrameGroups(FIRST_FRAME_KINDS));
  for (const [group, kinds] of groups) {
    const root = join(project, 'first-frame', group);
    mkdirSync(root, { recursive: true });
    for (const kind of kinds) {
      writeFileSync(join(root, `${kind}.html`), `<!doctype html>\n<html><head><meta charset="utf-8"><title>check</title></head>\n<body><canvas></canvas><script type="module" src="./${kind}.js"></script></body></html>\n`);
      writeFileSync(join(root, `${kind}.js`), FIRST_FRAME_KINDS[kind]!.main);
      workloads.push({ name: kind, group: 'first-frame', page: `first-frame/${group}/${kind}.html`, background: PAGE_BACKGROUND });
    }
    const input = Object.fromEntries(kinds.map(kind => [kind, join(root, `${kind}.html`)]));
    writeFileSync(join(root, 'vite.config.js'), `export default { base: './', build: { rolldownOptions: { input: ${JSON.stringify(input)} } } };\n`);
    builds.push({ root, config: join(root, 'vite.config.js'), outDir: join(site, 'first-frame', group) });
  }
  {
    const root = join(project, 'bench');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'gltf-typical.html'), `<!doctype html>\n<html><head><meta charset="utf-8"><title>check</title></head>\n<body><canvas></canvas><script type="module" src="./gltf-typical.js"></script></body></html>\n`);
    writeFileSync(join(root, 'gltf-typical.js'), TYPICAL_PAGE);
    writeFileSync(join(root, 'vite.config.js'), `export default { base: './', build: { rolldownOptions: { input: ${JSON.stringify({ 'gltf-typical': join(root, 'gltf-typical.html') })} } } };\n`);
    builds.push({ root, config: join(root, 'vite.config.js'), outDir: join(site, 'bench') });
    workloads.push({ name: 'gltf-typical', group: 'first-frame', page: 'bench/gltf-typical.html', background: PAGE_BACKGROUND });
  }
  const list = join(project, 'builds.json');
  writeFileSync(list, JSON.stringify({ vite: join(project, 'node_modules', 'vite', 'bin', 'vite.js'), cwd: project, builds }));
  const done = JSON.parse(run(process.execPath, [join(ROOT, 'tools/first-frame-build.ts'), list], project, { ...process.env, NODE_ENV: 'production' })) as { outDir: string; status: number; output: string }[];
  const failed = done.filter(b => b.status !== 0);
  if (failed.length > 0) throw new Error(failed.map(b => `${b.outDir}:\n${b.output}`).join('\n'));
  for (const [group] of groups) for (const [file, bytes] of Object.entries(data)) writeFileSync(join(site, 'first-frame', group, file), bytes);
  writeFileSync(join(site, 'bench', 'typical.bin'), buildPack([{ file: 'typical.glb', bytes: typicalGlb() }], { codecs: nodeCodecs }).bytes);
  writeFileSync(join(site, 'workloads.json'), `${JSON.stringify({ version, workloads }, null, 2)}\n`);
  console.log(`first-picture: ${workloads.length} pages from ${builds.length} Vite builds of zorzajs ${version} in ${((performance.now() - started) / 1000).toFixed(1)} s, in ${site}`);
}

/** The gltf-typical page: the pack's first model, a shadow-casting sun, the engine's defaults otherwise. */
const TYPICAL_PAGE = `import { createEngine, fetchPackStream, lookAt, placeModel } from 'zorzajs';
async function main() {
  const canvas = document.querySelector('canvas');
  const engine = await createEngine(canvas);
  const pack = await fetchPackStream(new URL('typical.bin', document.baseURI).href);
  const content = await pack.content(undefined, { compression: engine.caps });
  const statics = placeModel(content, pack.toc.models[0].name, [0, 0, 0]);
  const lights = [{ kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 3, castShadows: true }];
  const scene = await engine.createScene({ meshes: content.meshes, textures: content.textures, materials: content.materials, statics, lights });
  pack.release();
  const camera = engine.createCamera();
  lookAt(camera, 0, 1.5, 3, 0, 0, 0);
  engine.frame(scene, camera, performance.now());
}
main();
`;

/** A GLB of one ground quad facing up whose opaque material has a base colour, a normal and an ORM texture (64²). */
function typicalGlb(size = 64): Uint8Array {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const bufferViews: object[] = [], accessors: object[] = [];
  const view = (bytes: Uint8Array): number => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); offset += pad; }
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    chunks.push(bytes); offset += bytes.length;
    return bufferViews.length - 1;
  };
  const accessor = (values: number[], type: string, components: number, min?: number[], max?: number[]): number => {
    const indices = type === 'SCALAR';
    const array = indices ? new Uint16Array(values) : new Float32Array(values);
    accessors.push({ bufferView: view(new Uint8Array(array.buffer)), componentType: indices ? 5123 : 5126, count: values.length / components, type, ...(min ? { min, max } : {}) });
    return accessors.length - 1;
  };
  const rgb = (f: (x: number, y: number) => [number, number, number]): Uint8Array => {
    const out = new Uint8Array(size * size * 3);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) out.set(f(x, y), (y * size + x) * 3);
    return new Uint8Array(encodePng({ width: size, height: size, rgb: out }));
  };
  const normals = normalMap(size), normalRgb = (x: number, y: number): [number, number, number] => {
    const o = (y * size + x) * 4;
    return [normals[o], normals[o + 1], normals[o + 2]];
  };
  const images = [
    { name: 'tiles_color', mimeType: 'image/png', bufferView: view(rgb((x, y) => (((x >> 3) + (y >> 3)) & 1 ? [180, 120, 80] : [90, 110, 140]))) },
    { name: 'tiles_normal', mimeType: 'image/png', bufferView: view(rgb(normalRgb)) },
    // R occlusion, G roughness, B metalness.
    { name: 'tiles_orm', mimeType: 'image/png', bufferView: view(rgb((x, y) => [255, ((x >> 3) + (y >> 3)) & 1 ? 200 : 90, 0])) },
  ];
  const material = {
    name: 'tiles', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 2 } },
    normalTexture: { index: 1 }, occlusionTexture: { index: 2 },
  };
  const attributes = {
    POSITION: accessor([-1, 0, 1, 1, 0, 1, 1, 0, -1, -1, 0, -1], 'VEC3', 3, [-1, 0, -1], [1, 0, 1]),
    NORMAL: accessor([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 'VEC3', 3),
    TANGENT: accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4', 4),
    TEXCOORD_0: accessor([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2', 2),
  };
  const json = {
    asset: { version: '2.0', generator: 'Zorza.js bench/first-picture/prepare.ts' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'ground', mesh: 0 }],
    meshes: [{ name: 'ground', primitives: [{ attributes, indices: accessor([0, 1, 2, 0, 2, 3], 'SCALAR', 1), material: 0 }] }],
    materials: [material], textures: images.map((_, i) => ({ source: i, sampler: 0 })), images,
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    accessors, bufferViews, buffers: [{ byteLength: 0 }],
  };
  const binLength = offset + ((4 - (offset % 4)) % 4);
  json.buffers[0].byteLength = binLength;
  const text = new TextEncoder().encode(JSON.stringify(json)), jsonLength = text.length + ((4 - (text.length % 4)) % 4);
  const out = new Uint8Array(12 + 8 + jsonLength + 8 + binLength), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, jsonLength, true); dv.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonLength); out.set(text, 20);
  let o = 20 + jsonLength;
  dv.setUint32(o, binLength, true); dv.setUint32(o + 4, 0x004e4942, true);
  o += 8;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** The files the first-frame pages fetch, as test/tools/first-frame-loading.test.ts writes them. */
function firstFrameData(): Record<string, Uint8Array> {
  const png = encodePng({ width: 4, height: 4, rgba: new Uint8Array(64).fill(200) });
  const foliage = [{ file: 'foliage.glb', bytes: foliageGlb() }];
  return {
    'albedo.png': png,
    'sprite.png': png,
    // One 4 × 4 block of each family the blocks page may pick.
    'bark-bc.bin': new Uint8Array(16),
    'bark-astc.bin': new Uint8Array(16),
    'bark-etc2.bin': new Uint8Array(16),
    'level.bin': buildPack(foliage, { codecs: nodeCodecs }).bytes,
    'level-bc.bin': buildPack(foliage, { compress: ['bc'], codecs: nodeCodecs }).bytes,
    'irradiance.bin': new Uint8Array(new Float32Array(2 * 2 * 2 * 6 * 3).fill(0.36).buffer),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
