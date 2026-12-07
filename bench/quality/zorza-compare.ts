// Zorza.js against Zorza.js on captured images (plan-0.6.0 release checks: milestone 1's dev against v0.5.2, and
// WebGL 2 against forced WebGPU). One row stands in for both references (three.js and Babylon.js) of the look-parity
// judges, so a frame is held to the release's display-RGB limits (6.17 mean, 18.46 local), and where the run captured
// their controls to the shadow-mask check (98% agreement, the RGB limits outside shadow-edge tiles) and to the post
// checks (bloom within 5% overall and 10% in the worst ring around the emissive probes; depth-of-field edges within
// 1 px). Written from the milestone 1 scripts (bench/results/060-m1-baseline-h3.md).
//
//   node bench/quality/zorza-compare.ts images <runs dir> <out.json> [--prefix gl-look-] [--candidate zorza-webgl2] [--baseline zorza]
//     Every look-parity run under <runs dir> whose name starts with the prefix (tools/bench.ts --look-parity
//     --look-engine <candidate>,<baseline> --out <prefix><scene>): per scene and frame, the candidate row against the
//     baseline row.
//   node bench/quality/zorza-compare.ts viewer <dir> <out.json> [--candidate webgl2] [--baseline webgpu] [--scenes a,b]
//     Viewer shots named <scene>-<build>-shadows<0|1>.png (examples/viewer at 1280×720, frame 120 held): the
//     candidate build against the baseline build, each build's shadows=0 frame as its control.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { decodePng } from '../../tools/bench/png.ts';
import { LOOK_PARITY_TOLERANCE, judgeRenderFrame } from './look-parity.ts';
import { comparePictures, type Picture } from './metrics.ts';
import { judgePostFrame, postControlScenes } from './post-parity.ts';
import { judgeShadowFrame } from './shadows.ts';
import { distanceOf, within } from './verdict.ts';

const VIEWER_SCENES = ['fog', 'morph', 'particles', 'placement', 'shadows', 'specular', 'stretch', 'swap', 'unlit', 'uvanim'];

const load = (path: string): Picture => {
  const r = decodePng(readFileSync(path));
  return { width: r.width, height: r.height, rgb: r.rgb };
};
const f2 = (n: number): number => +n.toFixed(2);
const rgbOf = (a: Picture, b: Picture): { mean: number; local: number; rgb: 'within' | 'outside' } => {
  const d = distanceOf(comparePictures(a, b));
  return { mean: f2(d.mean), local: f2(d.local), rgb: within(d, LOOK_PARITY_TOLERANCE) ? 'within' : 'outside' };
};
/** A shot folder's name (render-suite.ts names them so). */
const folder = (scene: string): string => scene.replace(/[^a-zA-Z0-9._-]+/g, '_');
const file = (row: string): string => row.replace(/[^a-zA-Z0-9._-]+/g, '_');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function images(root: string, out: string, prefix: string, candidate: string, baseline: string): void {
  // scene folder → `${row}-${frame}` → path
  const shots = new Map<string, Map<string, string>>();
  for (const run of readdirSync(root).filter((n) => n.startsWith(prefix))) {
    for (const path of walk(join(root, run)).filter((p) => p.endsWith('.png') && p.includes('/shots/') && !p.endsWith('-replay.png'))) {
      const scene = basename(join(path, '..'));
      if (!shots.has(scene)) shots.set(scene, new Map());
      shots.get(scene)!.set(basename(path, '.png'), path);
    }
  }
  const c = file(candidate), b = file(baseline);
  const pair = (scene: string, frame: string): [Picture, Picture] | null => {
    const files = shots.get(scene);
    const cp = files?.get(`${c}-${frame}`), bp = files?.get(`${b}-${frame}`);
    return cp && bp ? [load(cp), load(bp)] : null;
  };
  // Post variants (post-parity.ts postControlScenes): the combined scene's folder names its controls'.
  const postOf = new Map<string, { off: string; bloom: string | null; dof: string | null }>();
  for (const scene of ['post', 'post:bloom=1&dof=0', 'post:bloom=0&dof=1']) {
    const controls = postControlScenes(scene);
    if (controls) postOf.set(folder(scene), { off: folder(controls.off), bloom: controls.bloom && folder(controls.bloom), dof: controls.dof && folder(controls.dof) });
  }
  const rows: Record<string, unknown>[] = [];
  for (const [scene, files] of [...shots].sort(([a], [z]) => a.localeCompare(z))) {
    if (/_shadows_0$/.test(scene)) continue;
    const frames = [...files.keys()].filter((k) => k.startsWith(`${c}-`)).map((k) => k.slice(c.length + 1));
    for (const frame of frames) {
      const shot = pair(scene, frame);
      if (shot === null) { rows.push({ scene, frame, missing: true }); continue; }
      const [cand, base] = shot;
      const row: Record<string, unknown> = { scene, frame, ...rgbOf(cand, base) };
      const off = pair(`${scene}_shadows_0`, frame);
      if (off !== null) {
        row.control = rgbOf(off[0], off[1]);
        const j = judgeShadowFrame([cand, base, base], [off[0], off[1], off[1]]);
        const s = j.shadow?.three;
        row.shadow = s
          ? { verdict: j.verdict, agreement: f2(s.agreement * 100), outsideEdges: { mean: f2(s.outsideEdges.mean), local: f2(s.outsideEdges.local) } }
          : { verdict: j.verdict, note: j.note };
      }
      const post = postOf.get(scene);
      if (post !== undefined && frame !== 'first') {
        const offShot = pair(post.off, frame), bloom = post.bloom ? pair(post.bloom, frame) : null, dof = post.dof ? pair(post.dof, frame) : null;
        if (offShot !== null && (post.bloom === null || bloom !== null) && (post.dof === null || dof !== null)) {
          const three = (p: [Picture, Picture]): [Picture, Picture, Picture] => [p[0], p[1], p[1]];
          const j = judgePostFrame(three(shot), three(offShot), bloom && three(bloom), dof && three(dof), Number(frame));
          row.post = { verdict: j.verdict, note: j.note, ...(j.post ?? {}) };
        } else {
          row.post = { missing: 'a post control was not captured for both rows' };
        }
      }
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  }
  writeFileSync(out, JSON.stringify(rows, null, 1));
}

function viewer(dir: string, out: string, candidate: string, baseline: string, scenes: readonly string[]): void {
  const rows: Record<string, unknown>[] = [];
  for (const id of scenes) {
    const p = (build: string, shadows: number): string => join(dir, `${id}-${build}-shadows${shadows}.png`);
    if (![p(candidate, 1), p(baseline, 1)].every(existsSync)) { rows.push({ id, missing: true }); console.log(id, 'missing'); continue; }
    const cand = load(p(candidate, 1)), base = load(p(baseline, 1));
    const row: Record<string, unknown> = { id, ...rgbOf(cand, base) };
    if ([p(candidate, 0), p(baseline, 0)].every(existsSync)) {
      const candOff = load(p(candidate, 0)), baseOff = load(p(baseline, 0));
      row.control = rgbOf(candOff, baseOff);
      const j = judgeShadowFrame([cand, base, base], [candOff, baseOff, baseOff]);
      const s = j.shadow?.three;
      row.shadow = s
        ? { verdict: j.verdict, agreement: f2(s.agreement * 100), outsideEdges: { mean: f2(s.outsideEdges.mean), local: f2(s.outsideEdges.local) }, shadowed: s.shadowed }
        : { verdict: j.verdict, note: j.note };
    } else {
      row.verdict = judgeRenderFrame(cand, base, base).verdict;
    }
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  writeFileSync(out, JSON.stringify(rows, null, 1));
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    prefix: { type: 'string', default: 'gl-look-' }, candidate: { type: 'string' }, baseline: { type: 'string' }, scenes: { type: 'string' },
  },
});
const [mode, where, out] = positionals;
if (mode === 'images' && where && out) {
  images(where, out, values.prefix!, values.candidate ?? 'zorza-webgl2', values.baseline ?? 'zorza');
} else if (mode === 'viewer' && where && out) {
  viewer(where, out, values.candidate ?? 'webgl2', values.baseline ?? 'webgpu', values.scenes ? values.scenes.split(',') : VIEWER_SCENES);
} else {
  console.error('usage: node bench/quality/zorza-compare.ts images <runs dir> <out.json> [--prefix p] [--candidate row] [--baseline row]\n'
    + '       node bench/quality/zorza-compare.ts viewer <dir> <out.json> [--candidate build] [--baseline build] [--scenes a,b]');
  process.exit(2);
}
