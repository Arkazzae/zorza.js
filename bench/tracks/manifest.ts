// The serialised form of a track (manifests/*.json): every frame's pose, time, jitter, active rectangle, exposure and
// cut, with the scene's name and seed. A run replays the manifest, not the generator, so the committed files freeze
// what is measured. Regenerate with `node bench/tracks/run.ts --write-manifests` after a deliberate change.

import { taaJitter } from '../../src/render/taa-math.ts';
import { poseAt, type TrackEvent } from './paths.ts';
import { buildTrackScene, TRACKS, type TrackName } from './scenes.ts';

export const MANIFEST_FORMAT = 'zorza-track';
export const FPS = 60;
export const WIDTH = 960, HEIGHT = 540;

export interface TrackFrame {
  /** Seconds since the first frame. */
  readonly t: number;
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  /** Sub-pixel projection offset in raster pixels, +X right, +Y down: Halton (2, 3), restarting at each cut. */
  readonly jitter: readonly [number, number];
  /** Active raster rectangle x, y, width, height in output pixels from the top left. */
  readonly rect: readonly [number, number, number, number];
  readonly exposure: number;
  /** Set on the first frame of a new shot: temporal history must not cross it. */
  readonly cut?: true;
}

export interface TrackManifest {
  readonly format: typeof MANIFEST_FORMAT;
  readonly version: 1;
  readonly scene: TrackName;
  readonly seed: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly fovY: number;
  readonly near: number;
  readonly events: readonly TrackEvent[];
  readonly capture: readonly number[];
  readonly frames: readonly TrackFrame[];
}

const round = (v: number): number => Math.round(v * 1e6) / 1e6 + 0;

export function createManifest(name: TrackName): TrackManifest {
  // The path does not depend on the size knob; the smallest scene is the quickest to build.
  const scene = buildTrackScene(name, 0.001), path = scene.path;
  const cuts = new Set(path.events.filter(e => e.name.startsWith('cut:')).map(e => e.from));
  const jitter = new Float64Array(2);
  const frames: TrackFrame[] = [];
  for (let f = 0, since = 0; f < path.frames; f++, since++) {
    const cut = cuts.has(f);
    if (cut) since = 0;
    const p = poseAt(path.keys, f);
    taaJitter(since, jitter);
    frames.push({
      t: round(f / FPS), eye: [round(p.eye[0]), round(p.eye[1]), round(p.eye[2])],
      target: [round(p.target[0]), round(p.target[1]), round(p.target[2])],
      jitter: [round(jitter[0]), round(jitter[1])], rect: [0, 0, WIDTH, HEIGHT], exposure: 1, ...(cut ? { cut } : {}),
    });
  }
  return {
    format: MANIFEST_FORMAT, version: 1, scene: name, seed: scene.seed, fps: FPS, width: WIDTH, height: HEIGHT,
    fovY: round(scene.fovY), near: scene.near, events: path.events, capture: path.capture, frames,
  };
}

/** One frame per line, so that a change of the track reads in a diff. */
export function serializeManifest(m: TrackManifest): string {
  const { frames, ...head } = m;
  const fields = Object.entries(head).map(([k, v]) => `"${k}":${JSON.stringify(v)}`);
  return `{${fields.join(',\n')},\n"frames":[\n${frames.map(f => JSON.stringify(f)).join(',\n')}\n]}\n`;
}

const finite = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(x => Number.isFinite(x));

export function parseManifest(text: string): TrackManifest {
  const m = JSON.parse(text) as TrackManifest;
  const bad = (what: string): never => { throw new Error(`track manifest ${String(m?.scene)}: ${what}`); };
  if (m?.format !== MANIFEST_FORMAT || m.version !== 1) bad(`not a ${MANIFEST_FORMAT} version 1`);
  if (!TRACKS.includes(m.scene)) bad('unknown scene');
  if (!Array.isArray(m.frames) || m.frames.length === 0) bad('no frames');
  if (!(m.width >= 1 && m.height >= 1 && m.fovY > 0 && m.near > 0 && m.fps > 0)) bad('size, lens or rate');
  m.frames.forEach((f, i) => {
    if (!finite(f.eye, 3) || !finite(f.target, 3) || !finite(f.jitter, 2) || !finite(f.rect, 4)
      || !Number.isFinite(f.t) || !(f.exposure > 0)) bad(`frame ${i} is incomplete`);
  });
  const inside = (f: number): boolean => Number.isInteger(f) && f >= 0 && f < m.frames.length;
  if (!m.capture.every(inside)) bad('a capture frame is outside the track');
  for (const e of m.events) {
    if (!inside(e.from) || !inside(e.to) || e.to < e.from) bad(`event ${e.name} is outside the track`);
    if (e.name.startsWith('cut:') && m.frames[e.from].cut !== true) bad(`event ${e.name} has no cut frame`);
  }
  return m;
}
