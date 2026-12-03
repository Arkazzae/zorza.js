// Re-measure saved S6 PNGs without starting Chrome. Run from the repository root.
import { readFile } from 'node:fs/promises';
import { measureBloom, POST_BLOOM_RINGS, stepBlurWidth } from './post-parity.ts';
import { applyReferenceOptics } from '../shared/optical-reference.ts';
import { postEffects, postProbePixels } from '../shared/post-scene.ts';
import { decodePng } from '../../tools/bench/png.ts';

type Captures = Record<string, string | null>;

interface CapturedReport {
  engineHash: string;
  browser: string[];
  width: number;
  height: number;
  cells: {
    scene: string;
    frame: number | 'first';
    controls?: { off: Captures; bloom?: Captures; dof?: Captures };
  }[];
}

const PROFILE_RADII = [0, 2, 4, 6, 8, 12, 16, 20, 24, 28, 32, 40, 48, 56, 64, 72, 80];

const files = process.argv.slice(2);
if (files.length === 0) throw new Error('Usage: node bench/quality/profile-post.ts <look-parity.json>…');
const captures = new Map<string, CapturedReport>();
for (const file of files) captures.set(file, JSON.parse(await readFile(file, 'utf8')) as CapturedReport);

const profiles = [];
const seen = new Set<string>();
for (const [file, { browser, engineHash, width, height, cells }] of captures) {
  for (const { scene, frame, controls } of cells) {
    const [name, params] = scene.split(':');
    if (name !== 'post' || typeof frame !== 'number' || !controls?.off) continue;
    const source = postEffects(new URLSearchParams(params)).point ? '2 px impulse at 1080p' : '18 px square at 1080p';
    const { emitters, edges } = postProbePixels(frame, width, height);
    for (const [engine, offPath] of Object.entries(controls.off)) {
      const bloomPath = controls.bloom?.[engine] ?? null, dofPath = controls.dof?.[engine] ?? null;
      if (!offPath || (!bloomPath && !dofPath)) throw new Error(`${file}: missing ${engine} capture at frame ${frame}`);
      const key = JSON.stringify([offPath, bloomPath, dofPath]);
      if (seen.has(key)) continue;
      seen.add(key);
      const load = async (path: string) => {
        const picture = decodePng(await readFile(path));
        if (picture.width !== width || picture.height !== height) throw new Error(`${path}: resolution differs from ${file}`);
        return picture;
      };
      const off = await load(offPath);
      const bloom = bloomPath ? await load(bloomPath) : null;
      const dof = dofPath ? await load(dofPath) : null;
      const rings = bloom && measureBloom(bloom, off, emitters);
      profiles.push({
        file, engineHash, browser, width, height, scene, frame, engine, source,
        ...(bloom && rings ? {
          bloom: {
            frameMean: rings.total / (width * height),
            ringsByEmitter: rings.rings,
            radialGainByEmitter: measureBloom(bloom, off, emitters, PROFILE_RADII).rings,
          },
        } : {}),
        ...(dof ? {
          depthEdges: edges.map(edge => ({
            distanceMetres: edge.distance, offWidthPx: stepBlurWidth(off, edge), dofWidthPx: stepBlurWidth(dof, edge),
          })),
        } : {}),
      });
    }
  }
}
if (profiles.length === 0) throw new Error('No S6 effect controls found in the reports');

// Keep the full 1080p pixel scale in a narrow, otherwise black reference frame.
const width = 256, height = 1080, centerX = width / 2, centerY = height / 2;
const point = new Float32Array(width * height * 3);
for (let y = centerY - 1; y <= centerY; y++) for (let x = centerX - 1; x <= centerX; x++) {
  const i = (y * width + x) * 3;
  point[i] = point[i + 1] = point[i + 2] = 0.25;
}
const oracle = applyReferenceOptics(point, new Float32Array(width * height), width, height, { bloom: true, dof: false });
const referenceImpulse = {
  units: 'Linear HDR output on a horizontal axis through a 2 px emitter of unit total RGB energy.',
  radii: PROFILE_RADII,
  red: PROFILE_RADII.map(r => oracle[(centerY * width + centerX + r) * 3]),
};
process.stdout.write(JSON.stringify({
  units: 'Positive display-luma gain (0–255). Radial boundaries are pixels at 1080p.',
  gateRingBoundaries: POST_BLOOM_RINGS,
  profileRingBoundaries: PROFILE_RADII,
  referenceImpulse,
  profiles,
}, null, 2) + '\n');
