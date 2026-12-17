// What a small physics game downloads from zorzajs/physics and zorzajs/physics2d: the base package with each game in
// today's form, and this tree's package with the same game in the new form. Each game is a small entry file, bundled from
// the built package's production files by the vendored esbuild (minified, browser), then Brotli at quality 9 with the
// version in the errors link zeroed (the size gate's unit). The metafile gives the minified bytes of each source file
// in the bundle, which is the split by file, and `forbid` names files a game must not contain.
//
//   node bench/api-cost/physics-size.ts --base <base package dir> --new <this tree's package dir>
//
// Build each package with `node tools/build-package.ts`; the package directory is `package` of each tree.
import { brotliCompressSync, constants as Z } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { base: { type: 'string' }, new: { type: 'string' } } });
if (!values.base || !values.new) throw new Error('usage: physics-size.ts --base <package dir> --new <package dir>');
const ROOT = resolve(import.meta.dirname, '../..');
const esbuild = await import(pathToFileURL(join(ROOT, 'bench/.vendor/node_modules/esbuild/lib/main.js')).href) as {
  build(o: Record<string, unknown>): Promise<{ metafile: { outputs: Record<string, { bytes: number; inputs: Record<string, { bytesInOutput: number }> }> } }>;
};

interface Game { today: string; next: string; forbid?: string[] }

const MESH = `const v = [-20, 0, -20, 20, 0, -20, 20, 0, 20, -20, 0, 20], ix = [0, 2, 1, 0, 3, 2];`;

// 'P' is the physics entry, 'Q' the physics2d entry.
const GAMES: Record<string, Game> = {
  '3D: ten falling balls': {
    today: `import { World, sphereShape, boxShape } from 'P';
const world = new World();
world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
const balls = []; for (let i = 0; i < 10; i++) balls.push(world.createBody({ shape: sphereShape(0.4), mass: 1, position: [i, 3, 0] }));
const p = new Float64Array(3), v = new Float64Array(3);
export function frame(dt, draw) { world.step(dt); for (const b of balls) { world.getLinearVelocity(b, v); if (v[1] < -5) world.applyImpulse(b, 0, 1, 0); world.getPosition(b, p); draw(p[0], p[1], p[2]); } }`,
    next: `import { World, sphereShape, boxShape } from 'P';
const world = new World();
world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
const balls = []; for (let i = 0; i < 10; i++) balls.push(world.createBody({ shape: sphereShape(0.4), mass: 1, position: [i, 3, 0] }));
export function frame(dt, draw) { world.step(dt); for (const b of balls) { if (b.velocity.y < -5) b.applyImpulse(0, 1, 0); draw(b.position.x, b.position.y, b.position.z); } }`,
  },
  '3D: stack from the builders': {
    today: `import { World, boxShape, stack } from 'P';
const world = new World();
world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
const boxes = stack(world, boxShape(1, 1, 1), 10, [0, 0, 0], 0.5);
const p = new Float64Array(3);
export function frame(dt, draw) { world.step(dt); for (const b of boxes) { world.getPosition(b, p); draw(p[0], p[1], p[2]); } }`,
    next: `import { World, boxShape, stack } from 'P';
const world = new World();
world.createBody({ type: 'static', shape: boxShape(20, 1, 20), position: [0, -0.5, 0] });
const boxes = stack(world, boxShape(1, 1, 1), 10, [0, 0, 0], 0.5);
export function frame(dt, draw) { world.step(dt); for (const b of boxes) draw(b.position.x, b.position.y, b.position.z); }`,
    forbid: ['physics/joints.js'],
  },
  '3D: hinge, water, mesh floor, character': {
    today: `import { World, boxShape, triangleMesh, CharacterController } from 'P';
${MESH}
const world = new World();
world.createBody({ type: 'static', shape: triangleMesh(v, ix), position: [0, 0, 0] });
const door = world.createBody({ shape: boxShape(1, 2, 0.1), position: [2, 1, 0] });
const hinge = world.createJoint({ type: 'hinge', bodyA: world.staticBody(), bodyB: door, anchor: [1.5, 1, 0], axis: [0, 1, 0] });
world.createWater({ kind: 'box', min: [-5, -2, -5], max: [5, 0.5, 5] });
const hero = new CharacterController(world, { radius: 0.3, halfHeight: 0.6, position: [0, 1, 3] });
const p = new Float64Array(3);
export function frame(dt, input, draw) { hero.move(input[0] * dt, -9.81 * dt, input[1] * dt, dt); world.step(dt); world.getPosition(door, p); draw(p[0], p[1], p[2], world.getJointValue(hinge), hero.position[0], hero.position[1], hero.position[2]); }`,
    next: `import { World, boxShape, triangleMesh, CharacterController, createJoint, createWaterVolume } from 'P';
${MESH}
const world = new World();
world.createBody({ type: 'static', shape: triangleMesh(v, ix), position: [0, 0, 0] });
const door = world.createBody({ shape: boxShape(1, 2, 0.1), position: [2, 1, 0] });
const hinge = createJoint(world, { type: 'hinge', bodyA: world.staticBody(), bodyB: door, anchor: [1.5, 1, 0], axis: [0, 1, 0] });
createWaterVolume(world, { kind: 'box', min: [-5, -2, -5], max: [5, 0.5, 5] });
const hero = new CharacterController(world, { radius: 0.3, halfHeight: 0.6, position: [0, 1, 3] });
export function frame(dt, input, draw) { hero.move(input[0] * dt, -9.81 * dt, input[1] * dt, dt); world.step(dt); draw(door.position.x, door.position.y, door.position.z, hinge.value, hero.position.x, hero.position.y, hero.position.z); }`,
  },
  '2D: ten falling discs': {
    today: `import { World2D, circleShape2D } from 'Q';
const world = new World2D({ gravity: [0, -9.81] });
const discs = []; for (let i = 0; i < 10; i++) { const b = world.createBody({ position: [i, 3] }); world.createCollider(b, { shape: circleShape2D(0.4) }); discs.push(b); }
const p = new Float64Array(3);
export function frame(dt, draw) { world.step(dt); for (const b of discs) { world.writePose(b, p); draw(p[0], p[1], p[2]); } }`,
    next: `import { World2D, circleShape2D } from 'Q';
const world = new World2D({ gravity: [0, -9.81] });
const discs = []; for (let i = 0; i < 10; i++) discs.push(world.createBody({ x: i, y: 3, shape: circleShape2D(0.4) }));
export function frame(dt, draw) { world.step(dt); for (const b of discs) draw(b.x, b.y, b.rotation); }`,
  },
};

const tmp = join(process.env.TMPDIR ?? '/tmp', 'physics-size'); mkdirSync(tmp, { recursive: true });
/** Brotli quality 9 with the version in the errors link zeroed. */
const brotli9 = (b: Buffer): number => {
  const z = Buffer.from(b.toString('utf8').replace(/\/blob\/v[0-9][^/'"`]*\//g, '/blob/v0.0.0/'));
  return brotliCompressSync(z, { params: { [Z.BROTLI_PARAM_QUALITY]: 9, [Z.BROTLI_PARAM_SIZE_HINT]: z.length } }).length;
};

async function measure(pkg: string, code: string, tag: string): Promise<{ minified: number; q9: number; files: Record<string, number> }> {
  const dist = resolve(pkg, 'dist/src');
  const entry = join(tmp, `${tag}.mjs`), out = join(tmp, `${tag}.out.mjs`);
  writeFileSync(entry, code.replaceAll(`'P'`, JSON.stringify(join(dist, 'physics/index.js'))).replaceAll(`'Q'`, JSON.stringify(join(dist, 'physics2d/index.js'))));
  const r = await esbuild.build({ entryPoints: [entry], bundle: true, minify: true, format: 'esm', target: 'es2022', platform: 'browser', outfile: out, metafile: true, logLevel: 'warning', define: { 'process.env.NODE_ENV': '"production"' } });
  const b = readFileSync(out);
  const files: Record<string, number> = {};
  for (const [p, v] of Object.entries(Object.values(r.metafile.outputs)[0].inputs)) files[p.replace(/.*dist\/src\//, '')] = v.bytesInOutput;
  return { minified: b.length, q9: brotli9(b), files };
}

let bad = 0;
const rows: string[] = ['| Game | Today | New | Change |', '| --- | ---: | ---: | ---: |'];
for (const [name, g] of Object.entries(GAMES)) {
  const tag = name.replace(/\W+/g, '-');
  const a = await measure(values.base, g.today, `${tag}-base`), b = await measure(values.new, g.next, `${tag}-new`);
  const split: Record<string, string> = {};
  for (const f of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) {
    const x = a.files[f] ?? 0, y = b.files[f] ?? 0;
    if (x !== y) split[f] = `${x} -> ${y} (${y - x >= 0 ? '+' : ''}${y - x})`;
  }
  const found = (g.forbid ?? []).filter(f => f in b.files);
  if (found.length) { bad = 1; console.log(`${name}: FORBIDDEN FILES IN THE BUNDLE: ${found.join(', ')}`); }
  console.log(name, JSON.stringify({ 'minified bytes by file that changed': split, 'files (new)': b.files }, null, 1));
  rows.push(`| ${name} | ${a.minified} / ${a.q9} | ${b.minified} / ${b.q9} | ${b.minified - a.minified} / ${b.q9 - a.q9} |`);
}
console.log('\nminified / brotli q9 bytes\n' + rows.join('\n'));
process.exit(bad);
