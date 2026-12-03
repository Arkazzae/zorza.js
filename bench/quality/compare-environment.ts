// Shared-source comparison for RFC 23. See bench/quality/README.md.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { EYE_Z, FOV_Y, PROBES, RADIUS } from '../../examples/environment/fixture.ts';
import { FOG_COLOR, terrainSamples, TERRAIN_CASES } from '../../examples/environment/terrain-fixture.ts';
import { build } from '../../tools/build.ts';
import { decodePng, encodePng } from '../../tools/bench/png.ts';
import { comparePictures, differenceImage, type Picture } from './metrics.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const PAGE = 'examples/environment';
const SIZE = '960x540';

type TerrainSamples = Record<string, number[]>;
interface Shot {
  path: string;
  report: { ok: boolean; adapter: { fallback: boolean }; chrome: { version: string }; stats: { linear?: TerrainSamples | null } };
}

async function checkedCapture(
  name: string, take: () => Shot, valid: (picture: Picture, shot: Shot) => boolean,
): Promise<{ shot: Shot; picture: Picture }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const shot = take();
    const picture = decodePng(await readFile(shot.path));
    if (valid(picture, shot)) return { shot, picture };
    if (attempt === 0) console.warn(`${name}: retrying an empty or invalid lighting probe`);
  }
  throw new Error(`${name}: two captures gave empty or invalid lighting probes`);
}

function meanAbsoluteChange(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) throw new Error('inconsistent terrain probe sizes');
  return a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / a.length;
}

function meanRgb(values: readonly number[]): number[] {
  const sum = [0, 0, 0];
  for (let i = 0; i < values.length; i++) sum[i % 3] += values[i];
  return sum.map(channel => channel * 3 / values.length);
}

function colourReport(three: number[], zorza: number[], previous?: { three: number[]; zorza: number[] }) {
  const base = { three: meanRgb(three), zorza: meanRgb(zorza), mad: meanAbsoluteChange(three, zorza) };
  if (previous === undefined) return base;
  const deltaThree = three.map((value, i) => value - previous.three[i]);
  const deltaZorza = zorza.map((value, i) => value - previous.zorza[i]);
  const magnitude = (values: number[]): number => values.reduce((sum, value) => sum + Math.abs(value), 0) / values.length;
  return {
    ...base,
    addedEffect: {
      three: magnitude(deltaThree),
      zorza: magnitude(deltaZorza),
      mad: meanAbsoluteChange(deltaThree, deltaZorza),
    },
  };
}

function samplesFromPicture(picture: Picture): TerrainSamples {
  return Object.fromEntries(terrainSamples(picture.width, picture.height).map(({ name, coordinates }) => [name, coordinates.flatMap(([x, y]) => {
    const offset = (y * picture.width + x) * 3;
    return [picture.rgb[offset], picture.rgb[offset + 1], picture.rgb[offset + 2]];
  })]));
}

async function stageTerrainAssets(page: string, textures: string | undefined, panorama: string | undefined): Promise<string | null> {
  const assets = join(page, 'terrain-assets');
  if (textures || panorama) await mkdir(assets);
  if (textures) {
    await Promise.all(['grass.webp', 'soil.webp'].map(file => copyFile(resolve(textures, file), join(assets, file))));
  }
  if (!panorama) return null;
  const { dir, name, ext } = parse(resolve(panorama));
  if (ext !== '.json') throw new Error('--panorama expects JSON metadata beside the matching .rgbf file');
  const [meta, raw] = await Promise.all([readFile(panorama), readFile(join(dir, `${name}.rgbf`))]);
  const { width, height, sha256 } = JSON.parse(meta.toString('utf8'));
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
    raw.length !== width * height * 12 || createHash('sha256').update(raw).digest('hex') !== sha256) {
    throw new Error('Panorama dimensions or checksum do not match its metadata');
  }
  await Promise.all([writeFile(join(assets, 'panorama.json'), meta), writeFile(join(assets, 'panorama.rgbf'), raw)]);
  return sha256;
}

async function compareTerrain(shot: (file: string, engine: string, params: URLSearchParams) => Shot, out: string, version: string,
  customTextures: boolean, panoramaSha256: string | null, hdr: string, fogSpace: string) {
  const pictures = new Map<string, { three: TerrainSamples; zorza: TerrainSamples; linearThree?: TerrainSamples; linearZorza?: TerrainSamples }>();
  const summary: Record<string, unknown> = {};
  for (const stage of TERRAIN_CASES) {
    const params = new URLSearchParams({ source: 'terrain', case: stage, hdr, fogSpace });
    if (customTextures) params.set('textures', '1');
    if (panoramaSha256) params.set('panorama', '1');
    const fog = stage === 'fog' || stage === 'full-fog';
    const valid = (picture: Picture, capture: Shot): boolean => {
      const shown = samplesFromPicture(picture);
      const measured = fog ? shown : capture.report.stats.linear;
      return Object.keys(shown).every(name => {
        const sample = measured?.[name];
        return sample?.length === shown[name].length && sample.every(Number.isFinite)
          && sample.some(value => value > 0) && shown[name].some(value => value > 0);
      });
    };
    const reference = await checkedCapture(`${stage} three-webgl`, () => shot('reference.html', `${stage}-three-webgl`, params), valid);
    const candidate = await checkedCapture(`${stage} zorza`, () => shot('index.html', `${stage}-zorza`, params), valid);
    const a = reference.picture, b = candidate.picture;
    const sa = samplesFromPicture(a), sb = samplesFromPicture(b);
    const la = reference.shot.report.stats.linear ?? undefined, lb = candidate.shot.report.stats.linear ?? undefined;
    const parent = stage === 'hemisphere' ? 'hdr' : stage === 'normal' || stage === 'height' ? 'hemisphere' : stage === 'fog' ? 'height' : undefined;
    const previous = parent && pictures.get(parent);
    const probes = Object.fromEntries(Object.keys(sa).map(name => {
      const sample = la?.[name], candidateSample = lb?.[name];
      const priorLa = previous?.linearThree?.[name], priorLb = previous?.linearZorza?.[name];
      if (stage === 'full-fog') {
        const color = [meanRgb(sa[name]), meanRgb(sb[name])];
        if (color.flatMap(rgb => rgb.map((value, c) => Math.abs(value - FOG_COLOR[c] * 255))).some(error => error > 2)) {
          throw new Error(`full-fog: ${name} does not match the shared display endpoint`);
        }
      }
      return [name, {
        linear: sample && candidateSample ? colourReport(sample, candidateSample, priorLa && priorLb ? { three: priorLa, zorza: priorLb } : undefined) : null,
        display: colourReport(sa[name], sb[name], previous ? { three: previous.three[name], zorza: previous.zorza[name] } : undefined),
      }];
    }));
    const { coveredMad, worstTile } = comparePictures(a, b);
    summary[stage] = { parent: parent ?? null, chrome: candidate.shot.report.chrome.version, coveredMad, worstTile, probes };
    pictures.set(stage, { three: sa, zorza: sb, linearThree: la, linearZorza: lb });
    await writeFile(join(out, `${stage}-difference.png`), encodePng(differenceImage(a, b)));
  }
  const result = {
    three: version, size: SIZE, terrain: customTextures ? 'images' : 'procedural',
    hdr: panoramaSha256 ? 'capture' : hdr, panoramaSha256, fogSpace, cases: summary,
  };
  await writeFile(join(out, 'comparison.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
}

/** Probe only the interior: background and antialiasing at the edge do not hide shading differences. */
function readProbe(a: Picture, b: Picture, x: number) {
  const scale = a.height / (2 * EYE_Z * Math.tan(FOV_Y / 2));
  const cx = a.width / 2 + x * scale, cy = a.height / 2;
  const radius = 0.6 * RADIUS * scale;
  const three = [0, 0, 0], zorza = [0, 0, 0];
  let count = 0, error = 0;
  for (let py = Math.ceil(cy - radius); py < cy + radius; py++) {
    for (let px = Math.ceil(cx - radius); px < cx + radius; px++) {
      if ((px - cx) ** 2 + (py - cy) ** 2 >= radius ** 2) continue;
      const offset = (py * a.width + px) * 3;
      for (let c = 0; c < 3; c++) {
        three[c] += a.rgb[offset + c];
        zorza[c] += b.rgb[offset + c];
        error += Math.abs(a.rgb[offset + c] - b.rgb[offset + c]);
      }
      count++;
    }
  }
  return { three: three.map(n => n / count), zorza: zorza.map(n => n / count), mad: error / (count * 3) };
}

const { values } = parseArgs({ options: {
  three: { type: 'string', default: join(ROOT, 'bench/.vendor/node_modules/three') },
  out: { type: 'string' },
  source: { type: 'string', default: 'panorama' },
  rotation: { type: 'string', default: '0' },
  intensity: { type: 'string', default: '1' },
  terrain: { type: 'boolean', default: false },
  'fog-space': { type: 'string' },
  'terrain-textures': { type: 'string' },
  panorama: { type: 'string' },
} });

const three = resolve(values.three);
const fogSpace = values['fog-space'] ?? 'hdr';
if (fogSpace !== 'hdr' && fogSpace !== 'srgb') throw new Error('--fog-space must be hdr or srgb');
const out = resolve(values.out ?? join(ROOT, 'bench/.shots', values.terrain ? (fogSpace === 'srgb' ? 'terrain-srgb' : 'terrain') : 'environment'));
const output = new URLSearchParams({ source: values.source, rotation: values.rotation, intensity: values.intensity });
if (!values.terrain && (values['terrain-textures'] || values.panorama || values['fog-space'])) {
  throw new Error('--terrain-textures, --panorama and --fog-space apply to --terrain');
}
if (!['panorama', 'constant'].includes(values.source)) throw new Error('source must be panorama or constant');
if (values.panorama && values.source === 'constant') throw new Error('--panorama and --source constant cannot be combined');
const rotation = Number(values.rotation), intensity = Number(values.intensity);
if (!Number.isFinite(rotation) || !Number.isFinite(intensity) || intensity < 0) throw new Error('expected finite rotation and non-negative finite intensity');
const version = JSON.parse(await readFile(join(three, 'package.json'), 'utf8').catch(error => {
  if (error.code === 'ENOENT') throw new Error('three.js is missing: run sh bench/fetch-vendors.sh or pass --three /path/to/three');
  throw error;
})).version;
if (version !== '0.187.0') throw new Error(`expected three 0.187.0, found ${version}`);

const staged = await mkdtemp(join(tmpdir(), 'zorza-environment-'));
try {
  await build({ root: ROOT, outDir: staged });
  const page = join(staged, PAGE);
  await mkdir(join(page, 'vendor'));
  await mkdir(out, { recursive: true });
  await Promise.all(['three.module.js', 'three.core.js'].map(file => copyFile(join(three, 'build', file), join(page, 'vendor', file))));
  await copyFile(join(import.meta.dirname, values.terrain ? 'terrain-reference.mjs' : 'environment-reference.mjs'), join(page, 'reference.js'));
  const html = await readFile(join(page, 'index.html'), 'utf8');
  await writeFile(join(page, 'reference.html'), html.replace('src="./main.js"', 'src="./reference.js"'));

  const shot = (file: string, engine: string, params = output): Shot => {
    const path = join(out, `${engine}.png`);
    const report = JSON.parse(execFileSync(process.execPath, [join(ROOT, 'tools/shot.ts'), '--root', staged, '--size', SIZE,
      '--page', `${PAGE}/${file}`, '--frames', '15', '--out', path, '--url-params', params.toString()], { encoding: 'utf8' }));
    if (!report.ok || report.adapter?.fallback !== false) throw new Error(`${engine}: expected a successful run on a hardware GPU`);
    return { path, report };
  };
  if (values.terrain) {
    const panoramaSha256 = await stageTerrainAssets(page, values['terrain-textures'], values.panorama);
    await compareTerrain(shot, out, version, values['terrain-textures'] !== undefined, panoramaSha256, values.source, fogSpace);
  } else {
    const valid = (picture: Picture): boolean => intensity < 0.1
      || PROBES.every(probe => readProbe(picture, picture, probe.x).three.some(channel => channel > 0));
    const reference = await checkedCapture('three-webgl', () => shot('reference.html', 'three-webgl'), valid);
    const candidate = await checkedCapture('zorza', () => shot('index.html', 'zorza'), valid);
    const a = reference.picture, b = candidate.picture;
    const probes = Object.fromEntries(PROBES.map(probe => [probe.name, readProbe(a, b, probe.x)]));
    const { mad, coveredMad, worstTile } = comparePictures(a, b);
    const summary = {
      source: values.source, rotation, intensity, size: SIZE,
      chrome: candidate.shot.report.chrome.version, adapter: candidate.shot.report.adapter,
      three: version, mad, coveredMad, worstTile,
      probes,
    };
    await writeFile(join(out, 'difference.png'), encodePng(differenceImage(a, b)));
    await writeFile(join(out, 'comparison.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log(JSON.stringify(summary, null, 2));
  }
} finally {
  await rm(staged, { recursive: true, force: true });
}
