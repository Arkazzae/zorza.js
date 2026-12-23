// Texture streaming experiment: coarse mip levels first, finer ones through scene edits, against a full load.
// docs/development/experiments/texture-streaming.md has the question, the numbers and the decision.
//
// The packs come from a generator and a server of their own (nothing is downloaded from outside):
//   node test/examples/texture-streaming-generate.ts --out <dir>
//   node test/examples/texture-streaming-server.ts --dir <dir> --mbit 100
//   node tools/build.ts && node tools/shot.ts --page examples/texture-streaming-experiment/index.html --mode plain
//     --url-params "data=http://127.0.0.1:4401&mode=stream" --frames 10 --timeout 120
// test/examples/texture-streaming-measure.ts runs the whole comparison.
//
// ?mode=full|stream (BC7 variants) or images-full|images-stream (PNG images); ?scenario=load|evict|cancel|fault;
// ?backend=webgl2; ?pack=corridor (the raw pack for a full load); ?coarse=128 ?jobs=4 ?budget=4 ?cap=<MiB>
// ?want=all|screen ?capture=1 ?missing=<start>-<end> ?corrupt=<offset>.

import { meter } from './instrument.ts';
import { panelView } from './corridor.ts';
import { coarseLevel, httpRange, openCoarsePack, type CoarsePack, type LevelChecksums } from './pack-ranges.ts';
import type { ResidencyItem } from './residency.ts';
import { TextureStreamer } from './streamer.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { crc32 } from '../../src/asset/pack-codec.ts';
import { fetchPackStream, placeModel, type Pack, type PackContent, type TocTextureVariant } from '../../src/asset/pack-reader.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import type { TextureDesc } from '../../src/scene-contract/content-types.ts';
import { check, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const text = (name: string, fallback: string): string => params.get(name) ?? fallback;
const number = (name: string, fallback: number): number => Number(params.get(name) ?? fallback);

const MODE = text('mode', 'stream');
const SCENARIO = text('scenario', 'load');
const BACKEND = text('backend', 'webgpu') === 'webgl2' ? 'webgl2' : 'webgpu';
const DATA = text('data', 'http://127.0.0.1:4401');
const COARSE = number('coarse', 128);
const JOBS = number('jobs', 4);
const MIB = 1024 * 1024;
const BUDGET = number('budget', 4) * MIB;
const CAP = params.has('cap') ? number('cap', 0) * MIB : Infinity;
const WANT = text('want', 'all');
const CAPTURE = params.has('capture');
// ?editable=0 loads as a game does today; a streamed scene has to be editable.
const EDITABLE = MODE.endsWith('stream') || text('editable', '1') !== '0';
const FOV = Math.PI / 3, WIDTH = 960, HEIGHT = 540;
const STREAMS = MODE === 'stream' || MODE === 'images-stream';
const IMAGES = MODE.startsWith('images');

/** Where the camera stands: at the entrance looking in, or at the far end looking back. */
const POSES = { near: { eye: [0, 1.9, 1], at: [0, 1.6, -12] }, far: { eye: [0, 1.9, -56], at: [0, 1.6, -40] } } as const;

interface Level { readonly fine: readonly Uint8Array[] | null; readonly bitmap: ImageBitmap | null }

interface Loaded {
  readonly content: PackContent;
  /** Bytes requested before the first frame (the whole pack for a full load). */
  readonly bytes: number;
  /** The panel each content texture belongs to. */
  readonly panel: readonly number[];
  readonly items: ResidencyItem[];
  /** The content textures the scene is built with. */
  readonly textures: TextureDesc[];
  readonly load: (index: number, level: number, signal: AbortSignal) => Promise<Level>;
  /** The description that replaces texture `index` at `level`. */
  readonly desc: (index: number, level: number, data: Level) => TextureDesc;
}

function panelsOf(content: PackContent): number[] {
  const panel = content.textures.map(() => -1);
  for (const m of content.materials) if (m.colorTexture !== undefined) panel[m.colorTexture] = Number(m.name!.split('-')[1]);
  return panel;
}

const fullItem = (levelBytes: number[], coarse: number): ResidencyItem =>
  ({ levelBytes, coarse, finest: 0, wanted: 0, priority: 0, resident: coarse });

/** The present way: the whole pack over one stream, every section checked, then the scene. */
async function loadFull(): Promise<Loaded> {
  const name = IMAGES ? 'corridor-images' : text('pack', 'corridor-deflated');
  let bytes = 0;
  const pack: Pack = await fetchPackStream(`${DATA}/${name}.bin${location.search}`, { onProgress: (_at, total) => { bytes = total; } });
  const content = await pack.content(['corridor'], { compression: { bc: true } });
  return {
    content, bytes, panel: panelsOf(content), items: [], textures: content.textures,
    load: () => Promise.reject(new Error('nothing to stream')), desc: (i) => content.textures[i],
  };
}

async function loadStreamed(): Promise<Loaded> {
  const name = IMAGES ? 'corridor-images' : 'corridor';
  const fetchRange = httpRange(`${DATA}/${name}.bin${location.search}`);
  const range: typeof fetchRange = async (start, end, signal) => {
    const bytes = await fetchRange(start, end, signal);
    ranged += bytes.length;
    return bytes;
  };
  const checksums: LevelChecksums = await (await fetch(`${DATA}/checksums.json`)).json();
  const abort = new AbortController();
  const coarse: CoarsePack = await openCoarsePack(range, checksums, COARSE, 6, abort.signal);
  const content = await coarse.pack.content(['corridor'], { compression: { bc: true } });
  const toc = coarse.pack.toc;
  const tocTexture = (i: number): (typeof toc.textures)[number] => toc.textures[content.textureSources[i]];
  const panel = panelsOf(content);

  if (IMAGES) {
    // The image has no levels to fetch apart: its stand-in is one texel a side, and "coarse" is that.
    const grey = { width: 4, height: 4, data: new Uint8Array(64).fill(128) };
    const textures = content.textures.map((d): TextureDesc => ({ name: d.name, usage: d.usage, colorSpace: d.colorSpace, image: grey }));
    return {
      content, bytes: coarse.bytes, panel, textures,
      items: content.textures.map((_, i) => fullItem([Math.round(tocTexture(i).width * tocTexture(i).height * 16 / 3), 84], 1)),
      async load(index, level, signal) {
        if (level === 1) return { fine: null, bitmap: null };
        const t = tocTexture(index), s = toc.sections[t.section];
        const bytes = await range(s.offset, s.offset + s.length, signal);
        if (crc32(bytes) !== s.crc32) throw new Error(`pack: section '${s.name}' checksum mismatch`);
        const bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: t.mimeType }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        return { fine: null, bitmap };
      },
      desc: (index, _level, data) => data.bitmap === null ? textures[index]
        : { name: textures[index].name, usage: textures[index].usage, colorSpace: textures[index].colorSpace, image: data.bitmap },
    };
  }

  const variants: TocTextureVariant[] = content.textures.map((d, i) => tocTexture(i).variants!.find((v) => v.format === d.compressed!.format)!);
  const tails = content.textures.map((d, i) => d.compressed!.levels.slice(coarseLevel(variants[i], COARSE)));
  const desc = (index: number, level: number, data: Level): TextureDesc => {
    const d = content.textures[index], v = variants[index];
    return {
      name: d.name, usage: d.usage, colorSpace: d.colorSpace, mipmaps: d.mipmaps,
      compressed: { format: d.compressed!.format, width: v.width >> level, height: v.height >> level, levels: [...data.fine ?? [], ...tails[index].slice(Math.max(0, level - coarseLevel(v, COARSE)))] },
    };
  };
  return {
    content, bytes: coarse.bytes, panel, desc,
    textures: content.textures.map((_, i) => desc(i, coarseLevel(variants[i], COARSE), { fine: null, bitmap: null })),
    items: variants.map((v) => fullItem(v.levels.map((l) => l.length), coarseLevel(v, COARSE))),
    async load(index, level, signal) {
      const v = variants[index], to = coarseLevel(v, COARSE);
      return { fine: level < to ? await coarse.levels(v, level, to, signal) : [], bitmap: null };
    },
  };
}

/** Bytes asked for by range over the whole run. */
let ranged = 0;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function run(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH; canvas.height = HEIGHT;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier: 'high', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.directOutput = false;
  engine.post.dither = 0;
  const camera = engine.createCamera(FOV);
  let pose: keyof typeof POSES = 'near';
  const aim = (to: keyof typeof POSES): void => {
    pose = to;
    const { eye, at } = POSES[to];
    lookAt(camera, eye[0], eye[1], eye[2], at[0], at[1], at[2]);
  };
  aim('near');

  const figures: Record<string, unknown> = { mode: MODE, scenario: SCENARIO, backend: BACKEND };
  harness.stats.figures = figures;
  const failures: string[] = [];
  let scene: Awaited<ReturnType<Engine['createScene']>> | null = null;
  let streamer: TextureStreamer<Level> | null = null;
  let firstFrameMs = 0, last = 0, drawn = 0;
  let maxGapBefore = 0, maxGapAfter = 0, maxUpload = 0, total = 0, longestSlice = 0, slices = 0, editBytes = 0;
  const longTasks: { at: number; ms: number }[] = [];
  new PerformanceObserver((list) => { for (const e of list.getEntries()) longTasks.push({ at: e.startTime, ms: e.duration }); }).observe({ type: 'longtask' });
  const shots: { ms: number; pixels: Uint8ClampedArray }[] = [];
  let lastShot = 0, running = true;

  const t0 = performance.now();
  const frame = (now: number): void => {
    if (!running) return;
    harness.frame++;
    if (last !== 0) {
      if (firstFrameMs === 0) maxGapBefore = Math.max(maxGapBefore, now - last);
      else maxGapAfter = Math.max(maxGapAfter, now - last);
    }
    last = now;
    // What was uploaded since the last frame, outside the frame callback: a scene build's or an edit's.
    if (firstFrameMs !== 0) maxUpload = Math.max(maxUpload, meter.uploaded);
    total += meter.uploaded;
    meter.uploaded = 0;
    if (scene !== null) {
      if (drawn > 0 && firstFrameMs === 0) {
        firstFrameMs = performance.now() - t0;
        figures.uploadedBeforeFirstFrame = total;
        figures.pipelinesAtFirstFrame = engine.stats.pipelines;
      }
      engine.frame(scene, camera, now);
      drawn++;
      streamer?.tick();
      if (CAPTURE && firstFrameMs !== 0 && now - lastShot > 250 && shots.length < 40) {
        lastShot = now;
        shots.push({ ms: performance.now() - t0, pixels: readCanvas(canvas) });
      }
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  const until = async (done: () => boolean): Promise<void> => { while (!done()) await sleep(4); };
  const afterFrames = async (n: number): Promise<void> => { const from = drawn; await until(() => drawn >= from + n); };

  const loaded = await (STREAMS ? loadStreamed() : loadFull());
  figures.loadMs = performance.now() - t0;
  figures.bytesBeforeFirstFrame = loaded.bytes;
  const content: SceneContent = {
    meshes: loaded.content.meshes, materials: loaded.content.materials, textures: loaded.textures,
    statics: placeModel(loaded.content, 'corridor', [0, 0, 0]),
    lights: [{ kind: 'directional', direction: [-0.1, -0.5, -1], color: [1, 1, 1], intensity: 2.5 }],
  };
  const built = await engine.createScene(content, { editable: EDITABLE });
  scene = built;

  const look = (): void => {
    const { eye, at } = POSES[pose];
    const length = Math.hypot(at[0] - eye[0], at[1] - eye[1], at[2] - eye[2]);
    const forward = [0, 1, 2].map((k) => (at[k] - eye[k]) / length);
    loaded.items.forEach((item, i) => {
      const view = panelView(loaded.panel[i], eye, forward, HEIGHT, FOV, 1024);
      item.priority = view.priority;
      item.wanted = WANT === 'screen' ? Math.min(item.coarse, view.wanted) : 0;
    });
  };
  if (STREAMS) {
    look();
    streamer = new TextureStreamer<Level>({
      items: loaded.items, cap: CAP, budget: BUDGET, jobs: JOBS,
      discard: (data) => data.bitmap?.close(),
      load: loaded.load,
      onFailure: (index, error) => { failures.push(`panel-${loaded.panel[index]}: ${(error as Error).message}`); console.warn(`[stream] panel-${loaded.panel[index]} stays coarse: ${(error as Error).message}`); },
      scene: {
        async replace(changes) {
          const edit = built.edit();
          for (const c of changes) edit.replaceTexture(c.index, loaded.desc(c.index, c.level, c.data));
          try {
            const report = await edit.commit();
            longestSlice = Math.max(longestSlice, report.longestSliceMs);
            slices += report.slices;
            editBytes += report.uploadBytes;
          } catch (error) {
            edit.abort();
            throw error;
          } finally {
            for (const c of changes) c.data.bitmap?.close();
          }
        },
      },
    });
  }
  await until(() => firstFrameMs !== 0);
  figures.firstFrameMs = firstFrameMs;
  const settle = async (): Promise<void> => {
    if (streamer !== null) await until(() => streamer!.settled);
    await afterFrames(3);
  };
  const picture = async (): Promise<Uint8ClampedArray> => {
    await afterFrames(1);
    return new Promise((done) => requestAnimationFrame((now) => { engine.frame(built, camera, now); done(readCanvas(canvas)); }));
  };
  const move = async (to: keyof typeof POSES): Promise<void> => {
    aim(to);
    if (streamer === null) return;
    look();
    streamer.replan();
    await settle();
  };

  if (SCENARIO === 'cancel') {
    await until(() => streamer!.edits >= 2);
    // With loads in flight and, as likely as not, an edit being prepared.
    const published = streamer!.replaced;
    streamer!.destroy();
    scene = null;
    built.destroy();
    const stillUploaded = meter.uploaded;
    await sleep(1500);
    check('cancelled before every texture was raised', published < loaded.items.length, { published, of: loaded.items.length });
    check('a destroyed scene leaves no panel texture', meter.held === 0, { held: meter.held });
    check('nothing is uploaded after the scene is gone', meter.uploaded === stillUploaded, { after: meter.uploaded - stillUploaded });
    check('cancellation is not a failure', failures.length === 0, { failures: failures.join('; ') });
  } else {
    await settle();
    figures.fullMs = performance.now() - t0;
    figures.maxGapAfterFirstFrameMs = maxGapAfter;
    figures.maxUploadInOneFrameAfterFirst = maxUpload;
    figures.uploadedTotal = total + meter.uploaded;
    const final = await picture();
    figures.pictureCrc = crc32(new Uint8Array(final.buffer));
    if (streamer !== null) {
      const targets = streamer.targets;
      check('every texture holds its target level', loaded.items.every((item, i) => item.resident === targets[i]), { edits: streamer.edits, replaced: streamer.replaced });
      figures.residentLevels = loaded.items.map((item) => item.resident).join('');
    }
    if (SCENARIO === 'fault') {
      const stuck = loaded.items.filter((item) => item.resident === item.coarse && item.finest === item.coarse).length;
      check('each damaged texture stays coarse and is reported once', stuck === number('faults', 2) && failures.length === stuck,
        { stuck, reports: failures.length });
      figures.failures = failures;
    } else check('no load failed', failures.length === 0, { failures: failures.join('; ') });
    if (SCENARIO === 'evict') {
      const near = loaded.items.map((item) => item.resident);
      const heldNear = meter.held;
      await move('far');
      const far = loaded.items.map((item) => item.resident);
      const lowered = near.filter((level, i) => far[i] > level).length, raised = near.filter((level, i) => far[i] < level).length;
      check('moving away lowers textures and raises others', lowered > 0 && raised > 0, { lowered, raised, heldNear, heldFar: meter.held });
      await move('near');
      const back = diffImages(final, await picture(), WIDTH);
      check('the picture returns with the camera', back.pixels === 0, { pixels: back.pixels, max: back.maxDiff });
      check('the textures stayed under the cap', meter.peak <= CAP, { peak: meter.peak, cap: CAP });
    }
    if (CAPTURE) {
      figures.overTime = shots.map((s) => {
        let sum = 0, over = 0;
        for (let i = 0; i < final.length; i += 4) {
          const d = Math.max(Math.abs(s.pixels[i] - final[i]), Math.abs(s.pixels[i + 1] - final[i + 1]), Math.abs(s.pixels[i + 2] - final[i + 2]));
          sum += d;
          if (d > 8) over++;
        }
        return [Math.round(s.ms), +(sum / (WIDTH * HEIGHT)).toFixed(3), +(over / (WIDTH * HEIGHT)).toFixed(4)];
      });
    }
    check('no shader compiled late', engine.stats.lateCompiles === 0, { lateCompiles: engine.stats.lateCompiles });
    // Pipelines the engine finishes after the first frame count here too, in both arms: compare this across arms.
    figures.pipelinesAtEnd = engine.stats.pipelines;
  }

  figures.maxGapBeforeFirstFrameMs = maxGapBefore;
  figures.bytesDownloaded = STREAMS ? ranged : loaded.bytes;
  figures.longTasks = longTasks.length;
  figures.longestTaskMs = longTasks.reduce((n, t) => Math.max(n, t.ms), 0);
  figures.longestTaskAfterFirstFrameMs = longTasks.reduce((n, t) => t.at > t0 + firstFrameMs ? Math.max(n, t.ms) : n, 0);
  figures.peakPanelBytes = meter.peak;
  figures.heldPanelBytes = meter.held;
  figures.engineTextureBytes = engine.stats.textureBytes;
  figures.edits = streamer?.edits ?? 0;
  figures.editUploadBytes = editBytes;
  figures.editSlices = slices;
  figures.longestEditSliceMs = longestSlice;
  console.log(`[figures] ${JSON.stringify(figures)}`);
  finishChecks();
}

run().catch((e: unknown) => fail((e as Error).stack ?? String(e)));
