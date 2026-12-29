// The CPU side of the experiment examples/rooms-experiment, without a browser: what the frustum, the rooms and the horizon keep on the two tracks,
// whether anything with a pixel was lost (truth.ts), and what the tests cost.
// The table of the record: node bench/tracks/rooms-run.ts (docs/development/experiments/rooms-portals-terrain.md)

import { buildTrackScene, doorOpen, terrainHeight, type TrackName, type TrackScene } from './scenes.ts';
import { lookAt, createCamera, updateCamera } from '../../src/scene-contract/camera.ts';
import { chunksOf, interiorBuilding, placementBoxes, terrainOccluders, type Chunks } from '../../examples/rooms-experiment/fixtures.ts';
import { Horizon } from '../../examples/rooms-experiment/horizon.ts';
import { CellGraph } from '../../examples/rooms-experiment/portals.ts';
import { TruthRaster } from '../../examples/rooms-experiment/truth.ts';

export interface Row {
  track: TrackName;
  chunk: number;
  chunks: number;
  /** Means over the frames: chunks and triangles kept by the frustum and by the method after it. */
  frustum: number;
  kept: number;
  frustumTriangles: number;
  keptTriangles: number;
  /** Instances, for a renderer that culls them one by one (WebGL 2). */
  frustumInstances: number;
  keptInstances: number;
  /** Placements with a pixel that the method left out, at instance and at chunk level, over the checked frames. */
  lost: number;
  checked: number;
  /** Median microseconds of the method itself, over chunks and over instances. */
  chunkMicros: number;
  instanceMicros: number;
}

/** The planes' test of the flat loop (render/static-world.ts cullChunks), for boxes. */
export function frustum(boxes: Float32Array, n: number, p: Float32Array, out: Int32Array): number {
  let m = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 6;
    let inside = true;
    for (let k = 0; inside && k < 20; k += 4) {
      inside = p[k] * boxes[o + (p[k] >= 0 ? 3 : 0)] + p[k + 1] * boxes[o + (p[k + 1] >= 0 ? 4 : 1)]
        + p[k + 2] * boxes[o + (p[k + 2] >= 0 ? 5 : 2)] + p[k + 3] >= 0;
    }
    if (inside) out[m++] = i;
  }
  return m;
}

export function cameraOf(track: TrackScene, frame: number, aspect = 16 / 9) {
  const camera = createCamera(track.fovY, track.near);
  const pose = { eye: new Float64Array(3), target: new Float64Array(3) };
  track.camera(frame, pose);
  lookAt(camera, pose.eye[0], pose.eye[1], pose.eye[2], pose.target[0], pose.target[1], pose.target[2]);
  updateCamera(camera, aspect);
  return camera;
}

/** Keeps of `list` what the method admits. `boxes` are the items the list indexes. */
type Method = (frame: number, camera: ReturnType<typeof cameraOf>, boxes: Float32Array, list: Int32Array, n: number) => number;

export function methodFor(name: 'interior' | 'mountains', items: Float32Array): Method {
  if (name === 'mountains') {
    const horizon = new Horizon(terrainOccluders(terrainHeight));
    return (_frame, camera, boxes, list, n) => horizon.filter(boxes, list, n, camera.position);
  }
  const building = interiorBuilding(), graph = new CellGraph(building.cells, building.portals);
  graph.setItems(items, items.length / 6);
  return (frame, camera, boxes, list, n) => {
    building.portals[building.door].open = doorOpen(frame) > 0;
    graph.view(camera.viewProj, camera.position);
    let m = 0;
    for (let k = 0; k < n; k++) if (graph.visible(boxes, list[k])) list[m++] = list[k];
    return m;
  };
}

const median = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1];

export function measure(name: 'interior' | 'mountains', chunkSize: number, every: number, width: number, size = 1): Row {
  const track = buildTrackScene(name, size), n = track.statics.count;
  const instances = placementBoxes(track), chunks: Chunks = chunksOf(instances, chunkSize);
  const triangles = new Float64Array(chunks.count);
  for (let i = 0; i < n; i++) triangles[chunks.of[i]] += track.meshes[track.statics.mesh[i]].indices.length / 3;
  const byChunk = methodFor(name, chunks.boxes), byInstance = methodFor(name, instances);
  const list = new Int32Array(Math.max(n, chunks.count)), kept = new Uint8Array(n), keptChunk = new Uint8Array(chunks.count), seen = new Uint8Array(n);
  const raster = new TruthRaster(width, Math.round(width * 9 / 16));
  const row: Row = {
    track: name, chunk: chunkSize, chunks: chunks.count, frustum: 0, kept: 0, frustumTriangles: 0, keptTriangles: 0,
    frustumInstances: 0, keptInstances: 0, lost: 0, checked: 0, chunkMicros: 0, instanceMicros: 0,
  };
  const chunkTimes: number[] = [], instanceTimes: number[] = [], frames = track.path.frames;
  const door = track.instances, doorTrs = door === null ? null : new Float32Array(door.count * 8);
  for (let f = 0; f < frames; f++) {
    const camera = cameraOf(track, f);
    let a = frustum(chunks.boxes, chunks.count, camera.planes, list);
    row.frustum += a / frames;
    for (let k = 0; k < a; k++) row.frustumTriangles += triangles[list[k]] / frames;
    let t = performance.now();
    a = byChunk(f, camera, chunks.boxes, list, a);
    chunkTimes.push(performance.now() - t);
    keptChunk.fill(0);
    for (let k = 0; k < a; k++) { keptChunk[list[k]] = 1; row.keptTriangles += triangles[list[k]] / frames; }
    row.kept += a / frames;
    let b = frustum(instances, n, camera.planes, list);
    row.frustumInstances += b / frames;
    t = performance.now();
    b = byInstance(f, camera, instances, list, b);
    instanceTimes.push(performance.now() - t);
    row.keptInstances += b / frames;
    kept.fill(0);
    for (let k = 0; k < b; k++) kept[list[k]] = 1;
    if (f % every !== 0 && !track.path.capture.includes(f)) continue;
    row.checked++;
    raster.begin();
    for (let i = 0; i < n; i++) raster.draw(camera.viewProj, track.meshes[track.statics.mesh[i]], track.statics.trs, i * 8, i);
    if (door !== null && doorTrs !== null) {
      // The door occludes too: without it the truth would look through a shut doorway.
      track.update(f, { instanceTrs: doorTrs, jointRotations: new Float32Array(0), lightPositions: track.lightPositions });
      for (let i = 0; i < door.count; i++) raster.draw(camera.viewProj, track.meshes[door.mesh[i]], doorTrs, i * 8, n);
    }
    const flags = new Uint8Array(n + 1);
    raster.visible(flags);
    seen.set(flags.subarray(0, n));
    for (let i = 0; i < n; i++) if (seen[i] === 1 && (kept[i] === 0 || keptChunk[chunks.of[i]] === 0)) row.lost++;
  }
  row.chunkMicros = median(chunkTimes) * 1000;
  row.instanceMicros = median(instanceTimes) * 1000;
  return row;
}
